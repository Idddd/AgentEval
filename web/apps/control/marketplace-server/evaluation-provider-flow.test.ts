import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { upstreamFailure } from "./diagnostics";
import { mockConfig, mockDataset, mockRows, scoreMock } from "./builtin-evaluation";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { serveScan } from "./evaluation-candidate";
import { createF5Client } from "./f5-client";
import { NmgrService, type NmgrActor, type NmgrDocument, type NmgrPersistence, type NmgrRemote } from "./nmgr";
import { assertOpenApiSchema } from "./test-utils/openapi";

const user: NmgrActor = { id: "author", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "engineer", name: "Tech", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "reviewer", name: "Reviewer", role: "User Admin", unit: "ISS" };
const draft = { id: "shared-rule", kind: "Guardrail", name: "Secret marker", description: "Block confidential text",
  location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
const selection = { target: mockConfig.id, revision: mockConfig.revision, dataset_id: "mock-both", dataset_version: 1 };
const cleanup: Array<() => void> = [];
afterEach(() => { for (const stop of cleanup.splice(0)) stop(); });

// Both port-zero fixtures run entirely on loopback without persisted state.
async function start(script: string, env: Record<string, string>) {
  const file = fileURLToPath(new URL("../../../../" + script, import.meta.url));
  const proc = spawn(process.execPath, [file, "0"], { env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  cleanup.push(() => proc.kill());
  const [line] = await once(proc.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const base = /http:\/\/127\.0\.0\.1:\d+\/\S+/.exec(String(line))?.[0];
  if (!base) throw new Error("Missing mock API address");
  proc.stdout.resume();
  return base;
}

async function fixture(scannerType: "keyword" | "regex" = "keyword", uat = false, content = "SECRET") {
  const storage = new Map<string, unknown>();
  let queue = Promise.resolve();
  const db: NmgrPersistence = {
    exclusive(fn) {
      const result = queue.then(fn);
      queue = result.then(() => {}, () => {});
      return result;
    },
    readDocument: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
    writeDocument: async (key, value) => { storage.set(key, structuredClone(value)); },
  };
  const f5Token = randomUUID();
  const f5 = createF5Client({ base: await start("scripts/mock-f5.mjs", { MOCK_F5_PORT: "0", MOCK_F5_TOKEN: f5Token }),
    token: f5Token, sourceId: "mock-f5", adminIds: [] });
  const callbacks: Array<{ session: string; code: number }> = [];
  const token = randomUUID();
  const nemo = await start("scripts/mock-nemo-evaluation.mjs", {});
  const real = { MARKETPLACE_EVALUATION_URL: "https://evaluation.invalid", MARKETPLACE_EVALUATION_SCAN_TOKEN: token,
    MARKETPLACE_NEMO_DRAFT_SCAN_PATH: "/draft-scans" };
  const env: NodeJS.ProcessEnv = { MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "true" };
  function setMode(mock: boolean) {
    if (mock) {
      delete env.MARKETPLACE_EVALUATION_SCAN_TOKEN;
      delete env.MARKETPLACE_EVALUATION_URL;
      delete env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH;
      env.MARKETPLACE_EVALUATION_MODE = "mock";
    } else {
      delete env.MARKETPLACE_EVALUATION_MODE;
      Object.assign(env, real);
    }
  }
  setMode(uat);
  const nemoCalls: string[] = [];
  const remote: NmgrRemote = { sourceId: "mock-nemo", async request(path, method = "GET", body) {
    nemoCalls.push(method + " " + path);
    const response = await fetch(nemo + path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
    if (!response.ok) throw await upstreamFailure("nemo", "nemo_http_" + response.status, "NeMo request failed.", response);
    return response.status === 204 ? null : response.json();
  } };
  // Only the Real adapter should cross the HTTP boundary. Exercise its callback
  // protocol in-process without running a second Evaluation server in tests.
  const responses = new Map<string, unknown>();
  const external: string[] = [];
  const service = new NmgrService(db, "test", f5, undefined, { env, fetcher: async (url, init) => {
    const path = new URL(String(url)).pathname;
    external.push(path);
    if (env.MARKETPLACE_EVALUATION_MODE === "mock") throw new Error("External Evaluation request in built-in mode");
    if (path.endsWith("/config")) return Response.json(mockConfig);
    if (path.includes("/datasets/")) return Response.json({ versions: [{ version: 1, publishedAt: "2026-01-01", rows: mockRows(selection) }] });
    if (path.endsWith("/runs")) {
      const { evaluation_session_id: session } = JSON.parse(String(init?.body));
      const id = "eval-" + randomUUID(), experimentId = "exp-" + randomUUID();
      const decisions = new Map<string, string>();
      for (const row of mockRows(selection)) {
        const req = new Request("https://workspace.invalid/api/nmgr/evaluation/v1/scans", { method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ evaluation_session_id: session, case_id: row.caseid, input: row.input,
            scanDirection: row.phase === "input" ? "request" : "response" }) });
        const reply = await serveScan(req, env, db, "test", remote, f5).catch(() => new Response(null, { status: 500 }));
        callbacks.push({ session, code: reply.status });
        if (reply.ok) decisions.set(row.caseid, (await reply.json()).result.outcome);
      }
      const run = { id, experiment_id: experimentId, target_id: selection.target, config_revision: selection.revision,
        status: decisions.size === 4 ? "COMPLETED" : "FAILED", completed: decisions.size, sample_count: 4,
        execution_mode: "guardrail", created_at: new Date().toISOString(), snapshot: { target: mockConfig },
        evaluation_session_id: session, guardrail_bindings: [mockDataset(selection)] };
      responses.set(id, run);
      if (decisions.size === 4) responses.set(experimentId, scoreMock(selection, experimentId, decisions));
      return Response.json(run, { status: 202 });
    }
    return Response.json(responses.get(path.split("/").at(-1)!));
  } }, remote);
  const command = async (actor: NmgrActor, input: object) => {
    const result = await service.command(actor, {
      requestId: randomUUID(), expectedRevision: (await service.snapshot(actor)).revision, ...input,
    }, remote);
    assertOpenApiSchema("Workspace", result);
    return result;
  };
  const evaluate = async (id: string) => {
    const response = await command(tech, { type: "evaluate", id, evaluation: selection, dataset: "SECRET" });
    expect(response.evaluationJobs?.[response.acceptedEvaluation!]?.status).toBe("pending");
    const pending = Object.values(response.evaluationJobs ?? {}).filter(job => job.resourceId === id);
    expect(pending.length).toBeGreaterThan(0);
    await Promise.all(pending.map(async job => {
      for (let i = 0; i < 100; i++) {
        if (!await service.advanceCandidate(tech, id, job.id, remote)) return;
        await pause(5);
      }
      throw new Error("Provider did not reach a terminal state");
    }));
    const state = await service.snapshot(user);
    assertOpenApiSchema("Workspace", state);
    return state;
  };
  const publish = async (id: string, choice?: { provider: string; reviewRunId: string }) => {
    await command(user, { type: "action", action: "request", id, ...choice });
    await command(approver, { type: "action", action: "approve", id });
    let state = await command(tech, { type: "action", action: "deploy", id });
    for (let i = 0; i < 15 && state.jobs[id]?.status === "pending"; i++)
      state = await command(tech, { type: "advance", id });
    expect(state.jobs[id]).toMatchObject({ status: "done" });
    expect(state.state.entities.find(item => item.id === id)?.status).toBe("DEPLOYED");
    return state;
  };
  await command(user, { type: "create", draft });
  await command(tech, { type: "action", id: draft.id, action: "implement", config: {
    scannerType, direction: "both", content, versionName: "v1", versionDescription: "review",
  } });
  return { command, evaluate, publish, callbacks, f5, env, nemoCalls, remote, db, service, setMode, external };
}


it.each(["F5", "NeMo"] as const)("pins unchanged %s references across Profile revisions until an explicit upgrade", async provider => {
  const f = await fixture("keyword", true);
  const publishRule = async () => {
    const gr = (await f.evaluate(draft.id)).state.entities.find(e => e.id === draft.id)!;
    const choice = gr.providerCandidates!.find(option => option.provider === provider)!;
    return f.publish(gr.id, { provider, reviewRunId: choice.runId });
  };
  const release = await publishRule();
  const baseline = release.bindings[draft.id + "@1"]!.publishedVersion;
  const profile = { ...draft, id: "versioned-profile", kind: "Profile", name: "Protected Profile", refs: [draft.id] };
  const update = async (type: "create" | "revise", upgradeRefs: string[] = []) => {
    const id = profile.id;
    await f.command(user, { type, draft: { ...profile, upgradeRefs } });
    await f.command(user, { type: "action", id, action: "request-evaluation" });
    await f.evaluate(id);
    const deployed = await f.publish(id);
    const revision = deployed.state.entities.find(e => e.id === id)!.version;
    return deployed.bindings[id + "@" + revision]!.publishedRefs![draft.id]!;
  };
  const before = await update("create");
  expect(before.policyVersion).toBe(baseline);
  await f.command(user, { type: "revise", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", config: {
    scannerType: "keyword", direction: "both", content: "SECOND", versionName: "v2", versionDescription: "second" } });
  const second = (await publishRule()).bindings[draft.id + "@2"]!;
  await expect(f.command(user, { type: "revise", draft: { ...profile, upgradeRefs: ["outside"] } })).rejects.toMatchObject({status:422});
  const retained = await update("revise");
  expect(retained).toEqual(before);
  const upgraded = await update("revise", [draft.id]);
  expect(upgraded).not.toEqual(before);
  expect(upgraded.policyVersion).toBe(second.publishedVersion);
  expect(upgraded.policyId).toBe(second.f5?.scannerId ?? second.policyId);
}, 30000);

it.each(["during", "after"])("preserves the other report arriving %s F5 publication and cleans up only its draft", async timing => {
  const f = await fixture("keyword", true);
  const id = draft.id;
  const submitted = await f.command(tech, { type: "evaluate", id, evaluation: selection, dataset: "SECRET" });
  const finish = async (provider: string) => {
    const job = Object.values(submitted.evaluationJobs!).find(j => "provider" in j && j.provider === provider)!;
    for (let i = 0; i < 50; i++) {
      if (!await f.service.advanceCandidate(tech, id, job.id, f.remote)) return;
    }
    throw new Error("Candidate did not finish");
  };
  await finish("F5");
  const choice = (await f.service.snapshot(user)).state.entities.find(e => e.id === id)!.providerCandidates![0]!;
  if (timing === "during") {
    const request = f.f5.request.bind(f.f5);
    vi.spyOn(f.f5, "request").mockImplementation(async (path, method, body) => {
      const response = await request(path, method, body);
      if (method === "PATCH" && path.includes("/versions/")) await finish("NeMo");
      return response;
    });
  }
  const deployed = await f.publish(id, { provider: "F5", reviewRunId: choice.runId });
  if (timing === "after") await finish("NeMo");
  const updated = await f.service.snapshot(user);
  expect(updated.bindings[id + "@1"]).toEqual(deployed.bindings[id + "@1"]);
  expect(updated.state.entities.find(e => e.id === id)?.runs).toHaveLength(2);
  expect(f.nemoCalls.filter(path => path.startsWith("DELETE "))).toHaveLength(1);
}, 20000);

it("does not delete an independently published F5 candidate or its evaluation project", async () => {
  const f = await fixture("keyword", true);
  const evaluated = await f.evaluate(draft.id);
  const choice = evaluated.state.entities.find(e => e.id === draft.id)!.providerCandidates!.find(o => o.provider === "NeMo")!;
  const saved = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const sandbox = saved.providerReviews![draft.id + "@1"]!.candidates!.find(c => c.provider === "F5")!.binding.f5!;
  const path = "/scanners/" + sandbox.scannerId;
  await f.f5.request(path + "/versions/" + sandbox.versionId, "PATCH", { published: true });
  const result = await f.publish(draft.id, { provider: "NeMo", reviewRunId: choice.runId });
  expect(result.state.audit.some(entry => entry.action.includes("cleanup incomplete"))).toBe(true);
  expect((await f.f5.request(path)).scanner.versionMeta.published).toBe(true);
  expect((await f.f5.request("/projects/" + sandbox.evaluationProjectId)).project.id).toBe(sandbox.evaluationProjectId);
}, 20000);

it("restores a dual-provider evaluation as an unassigned draft and can evaluate both again", async () => {
  const f = await fixture("keyword", true);
  const id = draft.id;
  await f.evaluate(id);
  await f.command(user, { type: "action", action: "cancel", id });
  const restored = await f.command(user, { type: "restore", id });
  expect(restored.state.entities.find(e => e.id === id)).toMatchObject({ sourcePending: true, status: "DRAFT", version: 2 });
  await f.command(tech, { type: "action", action: "implement", id, config: {
    scannerType: "keyword", direction: "both", content: "REVISED", versionName: "v2", versionDescription: "edit",
  } });
  const rule = (await f.evaluate(id)).state.entities.find(e => e.id === id)!;
  expect(rule.providerCandidates?.map(c => c.provider).sort()).toEqual(["F5", "NeMo"]);
  expect(rule.runs.filter(r => r.version === 2)).toHaveLength(2);
}, 20000);

it("retains a changed NeMo candidate without failing or replaying the selected F5 deployment", async () => {
  const f = await fixture("keyword", true);
  const evaluated = await f.evaluate(draft.id);
  const choice = evaluated.state.entities.find(e => e.id === draft.id)!.providerCandidates!.find(o => o.provider === "F5")!;
  const saved = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const other = saved.providerReviews![draft.id + "@1"]!.candidates!.find(c => c.provider === "NeMo")!;
  const path = "/policies/" + other.binding.policyId + "/definition";
  const original = await f.remote.request(path);
  await f.remote.request(path,"PUT",{ expectedRevision: original.revision, definition: original.definition });
  const result = await f.publish(draft.id, {provider:"F5", reviewRunId:choice.runId});
  expect(result.state.audit.some(entry => entry.action.includes("cleanup incomplete"))).toBe(true);
  expect(f.nemoCalls.some(path => path.startsWith("DELETE "))).toBe(false);
  expect((await f.remote.request(path)).revision).toBe(original.revision + 1);
}, 20000);

it("requires a dedicated scan token before the service can prepare either provider", async () => {
  const f = await fixture();
  const calls = f.nemoCalls.length;
  for (const token of [undefined, "    " + "a".repeat(23), randomUUID()]) {
    f.env.MARKETPLACE_EVALUATION_SCAN_TOKEN = token;
    f.env.MARKETPLACE_EVALUATION_TOKEN = token?.length === 36 ? token : undefined;
    await expect(f.evaluate(draft.id)).rejects.toMatchObject({ code: "evaluation_scan_token_missing" });
  }
  expect(f.nemoCalls).toHaveLength(calls);
  expect(f.callbacks).toHaveLength(0);
});

it.each(["keyword", "regex"] as const)("simulates UAT %s with provider drafts and reserves native checks for NeMo deployment", async scannerType => {
  const f = await fixture(scannerType, true, scannerType === "regex" ? String.raw`\bSECRET\b` : "DIFFERENT");
  const requests = vi.spyOn(f.f5, "request");
  const state = await f.evaluate(draft.id);
  const gr = state.state.entities.find(e => e.id === draft.id)!;
  expect(requests.mock.calls.some(([path, verb]) => path === "/projects" && verb === "POST")).toBe(true);
  expect(requests.mock.calls.some(([path]) => path === "/scans")).toBe(false);
  expect(f.nemoCalls.some(path => path.startsWith("PUT /policies/"))).toBe(true);
  expect(f.nemoCalls.some(path => path.includes("/test-runs") || path.includes("/draft-scans"))).toBe(false);
  expect(gr.providerCandidates?.map(c => c.provider).sort(), JSON.stringify(state.evaluationJobs)).toEqual(["F5", "NeMo"]);
  expect(gr.runs.every(r => r.passed && r.cases === 4 && r.dataset.startsWith("Mock"))).toBe(true);
  const choice = gr.providerCandidates!.find(c => c.provider === "NeMo")!;
  const approval = { provider: "NeMo", reviewRunId: choice.runId };
  f.setMode(false);
  await expect(f.command(user, { type: "action", action: "request", id: gr.id, ...approval })).rejects.toMatchObject({ status: 409 });
  f.setMode(true);
  const saved = await f.db.readDocument<NmgrDocument>("nmgr:test");
  const alternative = saved!.providerReviews![gr.id + "@1"]!.candidates!.find(c => c.provider === "F5")!.binding.f5!;
  await f.publish(gr.id, approval);
  await expect(f.f5.request("/projects/" + alternative.projectId)).rejects.toMatchObject({ code: "f5_http_404" });
  await expect(f.f5.request("/scanners/" + alternative.scannerId)).rejects.toMatchObject({ code: "f5_http_404" });
  const id = "nemo-native-profile";
  await f.command(user, { type: "create", draft: { ...draft, id, name: "Native profile", kind: "Profile", refs: [gr.id] } });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  const profile = await f.evaluate(id);
  expect(profile.state.entities.find(e => e.id === id), JSON.stringify(profile.evaluationJobs))
    .toMatchObject({ status: "TEST PASSED", runs: [{ passed: true, cases: 4 }] });
  await f.publish(id);
  expect(f.callbacks).toHaveLength(0);
  expect(f.external).toHaveLength(0);
  for (const run of gr.runs) expect(run.snapshot).toMatchObject({ evaluationMode: "mock", overall: { TP: 2, TN: 2, FP: 0, FN: 0 } });
  expect(f.nemoCalls.some(p => p.includes("draft-scans"))).toBe(false);
  expect(f.nemoCalls.filter(p => p.startsWith("POST ") && p.endsWith("/test-runs"))).toEqual([
    expect.stringMatching(/\/policies\/.+\/definition\/test-runs$/),
  ]);
  expect(f.nemoCalls.some(p => p.includes("/cases/"))).toBe(false);
}, 20000);

it("retains mismatches through Profile review, independent approval and deployment", async () => {
  const f = await fixture("keyword", false, "DIFFERENT");
  const state = await f.evaluate(draft.id);
  const gr = state.state.entities.find(e => e.id === draft.id)!;
  expect(gr.status).toBe("TEST PASSED"); // A completed Guardrail report can be reviewed.
  expect(gr.runs.map(r => r.passed)).toEqual([false, false]);
  const choice = gr.providerCandidates!.find(c => c.provider === "F5")!;
  await f.publish(gr.id, { provider: "F5", reviewRunId: choice.runId });
  const id = "f5-mismatch-profile";
  await f.command(user, { type: "create", draft: { ...draft, id, name: "Mismatch profile", kind: "Profile", refs: [gr.id] } });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  const profile = await f.evaluate(id);
  const reviewed = profile.state.entities.find(e => e.id === id)!;
  expect(reviewed).toMatchObject({ status: "TEST PASSED", runs: [{ passed: false, cases: 4, snapshot: { errors: 0 } }] });
  expect(reviewed.runs[0]?.snapshot?.mismatches).toBeGreaterThan(0);
  const deployed = await f.publish(id);
  expect(deployed.state.entities.find(e => e.id === id)?.runs[0]).toMatchObject({
    id: reviewed.runs[0]!.id, passed: false, snapshot: reviewed.runs[0]!.snapshot,
  });
}, 20000);

it.each([true, false])("keeps simulated reports independent from rule content and a configured scan adapter (%s)", async available => {
  const f = await fixture("regex", true, String.raw`\bUNRELATED\b`);
  f.env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH = available ? "/draft-scans" : "/unavailable/draft-scans";
  const state = await f.evaluate(draft.id);
  const gr = state.state.entities[0]!;
  expect(gr.providerCandidates?.map(c => c.provider).sort()).toEqual(["F5", "NeMo"]);
  expect(f.nemoCalls.filter(p => p.endsWith("/draft-scans"))).toHaveLength(0);
  expect(f.callbacks).toEqual([]);
  expect(f.external).toEqual([]);
  expect(gr.runs.every(r => r.passed && r.snapshot?.evaluationMode === "mock")).toBe(true);
}, 20000);

it.each(["keyword", "regex"] as const)("runs independent NeMo and F5 %s samples, releases the chosen Scanner and promotes only the evaluated Profile", async scannerType => {
  const f = scannerType === "regex" ? await fixture("regex", true, String.raw`\bSECRET\b`) : await fixture();
  const evaluated = await f.evaluate(draft.id);
  const gr = evaluated.state.entities.find(e => e.id === draft.id)!;
  expect(Object.values(evaluated.evaluationJobs ?? {}).map(job => job.status)).toEqual(["done", "done"]);
  expect(gr.providerCandidates?.map(c => c.provider).sort()).toEqual(["F5", "NeMo"]);
  expect(gr.runs).toHaveLength(2);
  for (const run of gr.runs) expect(run).toMatchObject({ passed: true, cases: 4, snapshot: { evaluator: "Evaluate" } });
  const internal = scannerType === "regex";
  expect(new Set(f.callbacks.map(c => c.session)).size).toBe(internal ? 0 : 2);
  expect(f.callbacks.map(c => c.code)).toEqual(Array(internal ? 0 : 8).fill(200));
  const choice = gr.providerCandidates!.find(c => c.provider === "F5")!;
  const released = await f.publish(gr.id, { provider: "F5", reviewRunId: choice.runId });
  expect(f.nemoCalls.some(path => path.startsWith("DELETE /policies/"))).toBe(true);
  expect((await f.remote.request("/policies")).items).toHaveLength(0);
  expect(released.state.entities.find(item => item.id === gr.id)?.runs).toHaveLength(2);
  const scanner = released.bindings[gr.id + "@1"]!.f5!;
  expect((await f.f5.request("/scanners/" + scanner.scannerId)).scanner.versionMeta).toMatchObject({ id: scanner.versionId, published: true });
  const id = "f5-profile";
  const profile = { ...draft, id, name: "Filtered profile", kind: "Profile", refs: [gr.id] };
  await f.command(user, { type: "create", draft: profile });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  const candidate = await f.evaluate(id);
  expect(candidate.state.entities.find(e => e.id === id)).toMatchObject({ status: "TEST PASSED", runs: [{ passed: true, cases: 4 }] });
  const projectId = candidate.bindings[id + "@1"]!.f5!.evaluationProjectId!;
  expect(projectId).not.toBe(scanner.evaluationProjectId);
  expect((await f.f5.request("/projects/" + projectId)).project.deploymentStatus).toBe("draft");
  const deployed = await f.publish(id);
  expect(deployed.bindings[id + "@1"]!.f5).toMatchObject({ projectId, projectPurpose: "DEPLOYMENT" });
  const initial = (await f.f5.request("/projects/" + projectId)).project;
  expect(initial.deploymentStatus).toBe("live");
  expect((await f.f5.request("/projects/" + scanner.evaluationProjectId)).project.deploymentStatus).toBe("draft");
  expect(f.callbacks).toHaveLength(internal ? 0 : 12);

  await f.command(user, { type: "revise", draft: { ...profile, description: "Updated control intent" } });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  const second = await f.evaluate(id);
  expect(second.state.entities.find(e => e.id === id)).toMatchObject({ version: 2, deployed: 1, status: "TEST PASSED" });
  expect(second.bindings[id + "@1"]).toEqual(deployed.bindings[id + "@1"]);
  const sandbox = second.bindings[id + "@2"]!.f5!;
  expect(sandbox.projectPurpose).toBe("EVALUATION");
  expect(sandbox.projectId).not.toBe(projectId);
  expect((await f.f5.request("/projects/" + sandbox.projectId)).project.deploymentStatus).toBe("draft");
  expect((await f.f5.request("/projects/" + projectId)).project).toEqual(initial);
  const updated = await f.publish(id);
  expect(updated.bindings[id + "@2"]!.f5).toMatchObject({ projectId: sandbox.projectId, projectPurpose: "DEPLOYMENT" });
  expect((await f.f5.request("/projects/" + sandbox.projectId)).project.deploymentStatus).toBe("live");
  expect((await f.f5.request("/projects/" + projectId)).project).toEqual(initial);
  expect(f.callbacks).toHaveLength(internal ? 0 : 16);
}, 20000);

it("shows pending evaluation for both rule and Profile after the evaluator changes, keeping signed history and releases", async () => {
  const f = await fixture("keyword", true);
  const rule = (await f.evaluate(draft.id)).state.entities[0]!;
  expect(rule.availableActions).toEqual(["request"]);
  const otherAuthor = { ...user, id: "another-author" };
  expect((await f.service.snapshot(otherAuthor)).state.entities[0]).toMatchObject({
    evaluationCurrent: true, canReviewProviders: false, availableActions: [],
  });
  const choice = rule.providerCandidates!.find(c => c.provider === "F5")!;
  await expect(f.command(otherAuthor, { type: "action", action: "request", id: draft.id, provider: "F5", reviewRunId: choice.runId }))
    .rejects.toMatchObject({ status: 403 });
  f.setMode(false);
  const pending = (await f.service.snapshot(user)).state.entities[0]!;
  expect(pending).toMatchObject({ status: "TEST PASSED", effectiveStatus: "TEST READY", evaluationCurrent: false, providerCandidates: [], availableActions: [] });
  expect(pending.runs).toHaveLength(2);
  await expect(f.command(user, { type: "action", action: "request", id: draft.id, provider: "F5", reviewRunId: choice.runId }))
    .rejects.toMatchObject({ status: 409 });
  f.setMode(true);
  await f.publish(draft.id, { provider: "F5", reviewRunId: choice.runId });
  const id = "strict-profile";
  await f.command(user, { type: "create", draft: { ...draft, id, kind: "Profile", name: "Mode change", refs: [draft.id] } });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  await f.evaluate(id);
  f.setMode(false);
  const items = (await f.service.snapshot(tech)).state.entities;
  expect(items.find(e => e.id === draft.id)).toMatchObject({ effectiveStatus: "DEPLOYED", availableActions: [] });
  expect(items.find(e => e.id === id)).toMatchObject({ effectiveStatus: "TEST READY", evaluationCurrent: false, availableActions: ["evaluate"] });
  await expect(f.command(user, { type: "action", id, action: "request" })).rejects.toMatchObject({ status: 409 });
  const current = (await f.evaluate(id)).state.entities.find(e => e.id === id)!;
  expect(current).toMatchObject({ effectiveStatus: "TEST PASSED", evaluationCurrent: true, availableActions: ["request"] });
  expect(current.runs[0]!.snapshot?.evaluationMode).toBe("real");
}, 20000);

it("requires a new evaluation and sign-off after switching from Mock to a connected evaluator", async () => {
  const f = await fixture("keyword", true);
  const id = draft.id;
  const choice = (await f.evaluate(id)).state.entities[0]!.providerCandidates!.find(c => c.provider === "F5")!;
  await f.command(user, { type: "action", action: "request", id, provider: "F5", reviewRunId: choice.runId });
  const actions = async (actor: NmgrActor, writable = true) => (await f.service.snapshot(actor, writable)).state.entities[0]!.availableActions;
  expect(await actions(approver)).toEqual(["approve", "reject"]);
  expect(await actions({ ...approver, id: user.id })).toEqual(["reject"]);
  expect(await actions(approver, false)).toEqual([]);
  f.setMode(false);
  expect(await actions(approver)).toEqual(["reject"]);
  f.setMode(true);
  const approved = await f.command(approver, { type: "action", action: "approve", id });
  expect(await actions(tech)).toEqual(["deploy"]);
  expect(await actions(user)).toEqual([]);
  expect(approved.state.entities[0]).toMatchObject({ status: "SIGNED OFF", evaluationCurrent: true });
  await expect(f.command(user, { type: "action", action: "deploy", id })).rejects.toMatchObject({ status: 403 });
  f.setMode(false);
  expect(await actions(tech)).toEqual(["evaluate"]);
  expect((await f.service.snapshot(tech)).state.entities[0]).toMatchObject({ status: "SIGNED OFF", evaluationCurrent: false });
  await expect(f.command(tech, { type: "action", action: "deploy", id })).rejects.toMatchObject({ status: 409 });
  const current = (await f.evaluate(id)).state.entities[0]!;
  expect(current).toMatchObject({ status: "TEST PASSED", evaluationCurrent: true });
  expect(current.signedBy).toBeUndefined();
  expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))!.requestors[id]).toBeUndefined();
  await expect(f.command(tech, { type: "action", action: "deploy", id })).rejects.toMatchObject({ status: 403 });
  const next = current.providerCandidates!.find(c => c.provider === "F5")!;
  expect(next.runId).not.toBe(choice.runId);
  await f.publish(id, { provider: "F5", reviewRunId: next.runId });
}, 20000);

it("retains both manifests on re-test and rejects old selections and changed connections during deployment", async () => {
  const f = await fixture();
  const item = (await f.evaluate(draft.id)).state.entities.find(e => e.id === draft.id)!;
  const previous = item.providerCandidates!.find(c => c.provider === "F5")!;
  const edited = (await f.evaluate(draft.id)).state.entities.find(e => e.id === draft.id)!;
  const current = edited.providerCandidates!.find(c => c.provider === "F5")!;
  expect(current.runId).not.toBe(previous.runId);
  expect(edited.runs).toHaveLength(4);
  const manifests = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!.providerReviews![draft.id + "@1"]!.manifests!;
  expect(Object.keys(manifests)).toHaveLength(4);
  for (const run of edited.runs) expect(manifests[run.snapshot!.candidateId!]?.selection).toEqual(selection);
  const request = { type: "action", action: "request", id: draft.id, provider: "F5" };
  await expect(f.command(user, { ...request, reviewRunId: previous.runId })).rejects.toMatchObject({ status: 409 });
  await f.command(user, { ...request, reviewRunId: current.runId });
  await f.command(approver, { type: "action", action: "approve", id: draft.id });
  await f.command(tech, { type: "action", action: "deploy", id: draft.id });
  f.env.MARKETPLACE_EVALUATION_PROJECT_ID = "changed";
  await expect(f.command(tech, { type: "advance", id: draft.id })).rejects.toMatchObject({ status: 409 });
  delete f.env.MARKETPLACE_EVALUATION_PROJECT_ID;
  expect((await f.command(tech, { type: "advance", id: draft.id })).jobs[draft.id]?.status).toBe("pending");
}, 20000);

it.each(["not configured", "unreachable"])("allows F5 selection when the NeMo draft adapter is %s", async mode => {
  const f = await fixture();
  if (mode === "not configured") delete f.env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH;
  else f.env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH = "/unavailable/draft-scans";
  const evaluated = await f.evaluate(draft.id);
  const gr = evaluated.state.entities.find(e => e.id === draft.id)!;
  expect(Object.values(evaluated.evaluationJobs ?? {}).map(job => job.status).sort()).toEqual(["done", "failed"]);
  expect(gr.providerCandidates).toMatchObject([{ provider: "F5" }]);
  expect(f.callbacks.filter(c => c.code === 200)).toHaveLength(4);
  expect(f.nemoCalls.filter(call => call === "POST /unavailable/draft-scans"))
    .toHaveLength(mode === "not configured" ? 0 : 4);
  await f.publish(gr.id, { provider: "F5", reviewRunId: gr.providerCandidates![0]!.runId });
}, 20000);

it.each(["keyword", "regex"] as const)("keeps NeMo %s publication checks separate from Evaluation and pins the published Policy in a Profile", async scannerType => {
  const f = await fixture(scannerType);
  const evaluated = await f.evaluate(draft.id);
  const gr = evaluated.state.entities.find(e => e.id === draft.id)!;
  const choice = gr.providerCandidates!.find(c => c.provider === "NeMo")!;
  expect(choice).toBeDefined();
  expect(f.nemoCalls.filter(path => path.includes("/test-runs"))).toEqual([]);
  const released = await f.publish(gr.id, { provider: "NeMo", reviewRunId: choice.runId });
  const { policyId, revision, publishedVersion } = released.bindings[gr.id + "@1"]!;
  const definition = "/policies/" + policyId + "/definition";
  expect(f.nemoCalls.filter(path => path.includes("/test-runs"))).toEqual([
    "GET " + definition + "/test-runs/latest",
    "POST " + definition + "/test-runs",
    expect.stringContaining("GET " + definition + "/test-runs/policy-report-"),
  ]);
  expect(await f.remote.request(definition + "/test-runs/latest")).toMatchObject({ policyId, revision, total: 2, status: "passed" });
  expect(released.state.entities.find(e => e.id === gr.id)?.runs)
    .toEqual(gr.runs.map(r => r.id === choice.runId ? { ...r, selectedProvider: "NeMo" } : r));
  const id = "nemo-profile";
  await f.command(user, { type: "create", draft: { ...draft, id, name: "Filtered profile", kind: "Profile", refs: [gr.id] } });
  await f.command(user, { type: "action", id, action: "request-evaluation" });
  const profile = await f.evaluate(id);
  expect(profile.state.entities.find(e => e.id === id)).toMatchObject({ status: "TEST PASSED", runs: [{ passed: true, cases: 4 }] });
  expect(profile.bindings[id + "@1"]!.evaluatedRefs?.[gr.id]).toMatchObject({ policyId, policyVersion: publishedVersion });
  const deployed = await f.publish(id);
  expect(deployed.bindings[id + "@1"]!.released).toBe(true);
  expect(f.nemoCalls.filter(path => path.includes("/guardrails/") && path.includes("test-runs"))).toEqual([]);
  expect(f.callbacks).toHaveLength(12);
}, 20000);
