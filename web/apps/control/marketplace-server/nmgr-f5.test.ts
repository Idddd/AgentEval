import { DeploymentError } from "./diagnostics";
import { assertOpenApiSchema } from "./test-utils/openapi";
import { describe, expect, it } from "vitest";
import { NmgrService, type NmgrDocument, type NmgrPersistence, type NmgrActor } from "./nmgr";
import type { F5Remote } from "./f5-client";
const user: NmgrActor = { id: "user", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "tech", name: "Engineer", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "approver", name: "Reviewer", role: "User Admin", unit: "ISS" };
const draft = { id: "f5-control", kind: "Guardrail", name: "F5 Control", description: "Block secrets", location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
const config = { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "review" };
function fixture(nemo: import("./nmgr").NmgrRemote = { request: async () => { throw new Error("F5 must not call NeMo resources"); } }) {
  const saved = new Map<string, unknown>();
  const db: NmgrPersistence = { exclusive: fn => fn(), readDocument: async <T>(id: string) => structuredClone(saved.get(id)) as T | undefined, writeDocument: async (id, value) => { saved.set(id, structuredClone(value)); } };
  const calls: { path: string; method: string; body: any }[] = [];
  const scanners = new Map<string, any>(), projects = new Map<string, any>();
  let lostCreate = false, wrongVersion = false;
  const f5: F5Remote = { sourceId: "f5-instance", adminIds: [], async request(path, method = "GET", body: any) {
    calls.push({ path, method, body: structuredClone(body) });
    const [_, resource, id, action] = path.split("?")[0]!.split("/");
    if (resource === "scanners") {
      if (method === "POST") { const id = crypto.randomUUID(); scanners.set(id, { id, name: body.name, config: body.config, direction: body.direction, availability: { global: false, projectIds: [] }, versionMeta: { id: crypto.randomUUID(), name: body.version.name, published: false } }); if (lostCreate) { lostCreate = false; throw new Error("timeout"); } return { id }; }
      const s = scanners.get(id!); if (!s) throw new Error("missing scanner");
      if (method === "PATCH" && action === "versions") s.versionMeta.published = body.published;
      if (action === "access") throw new Error("Do not modify shared scanner access");
      return { scanner: structuredClone(s) };
    }
    if (resource === "projects") {
      if (action === "scanner-packages") {
        projects.get(id!).config.packages.push({ id: path.split("/").pop(), enabled: true });
        return {};
      }
      if (action === "scanners" && method === "POST") {
        expect(scanners.has(path.split("/").pop()!)).toBe(true);
        return { message: "Guardrail added to the project" };
      }
      if (action === "scanners") return { projectScanners: { forcedScanners: {},
        configs: Object.fromEntries(projects.get(id!).config.scanners.map((r: any) => [r.id, r])) } };
      if (!id && method === "GET") return { projects: structuredClone([...projects.values()]), next: null };
      if (method === "POST") { const id = crypto.randomUUID(); projects.set(id, { id, ...body }); return { id }; }
      const p = projects.get(id!); if (!p) throw new Error("missing project");
      if (method === "PATCH") {
        for (const r of body.config?.scanners ?? []) {
          const v = scanners.get(r.id).versionMeta;
          expect(r.version).toBe(v.name);
          p.config.scanners = p.config.scanners.filter((old: any) => old.id !== r.id);
          if (r.enabled) p.config.scanners.push({ ...r, version: v.id, blocking: true, mode: "block" });
        }
        if (body.deploymentStatus) p.deploymentStatus = body.deploymentStatus;
      }
      return { project: structuredClone(p) };
    }
    if (resource === "scans") {
      const p = projects.get(body.project), refs = p.config.scanners;
      return { id: crypto.randomUUID(), redactedInput: body.input, result: { outcome: body.input.includes("secret") ? "flagged" : "cleared", scannerResults: refs.map((ref: { id: string; version: string }) => ({ scannerId: ref.id, scannerVersionMeta: { id: wrongVersion ? "wrong" : ref.version }, scanDirection: body.scanDirection, outcome: body.input.includes("secret") ? "failed" : "passed" })) } };
    }
    throw new Error("undocumented path");
  } };
  const service = new NmgrService(db, "test", f5);
  const cmd = async (actor: NmgrActor, input: Record<string, unknown>) => { const result = await service.command(actor, { requestId: crypto.randomUUID(), expectedRevision: (await service.snapshot(actor)).revision, ...input }, nemo); assertOpenApiSchema("Workspace", result); return result; };
  const advance = async (id = draft.id) => {
    for (let i = 0; i < 30; i++) { const s = await service.snapshot(tech); if (s.jobs[id]?.status !== "pending") return s; await cmd(tech, { type: "advance", id }); }
    throw new Error("workflow did not terminate");
  };
  return { db, service, cmd, advance, f5, calls, scanners, projects, loseCreate: () => { lostCreate = true; }, corruptVersion: () => { wrongVersion = true; } };
}
async function evaluate(f: ReturnType<typeof fixture>) {
  await f.cmd(user, { type: "create", draft });
  await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
  await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
  return f.advance();
}
describe("V2 F5 lifecycle", () => {
  it("reconciles a lost Project PATCH acknowledgement without writing twice", async () => {
    const f = fixture();
    const request = f.f5.request.bind(f.f5);
    let writes = 0;
    f.f5.request = async (path, method, body) => {
      const result = await request(path, method, body);
      if (method === "PATCH" && path.startsWith("/projects/") && ++writes === 1) throw new Error("lost response");
      return result;
    };
    const blocked = await evaluate(f);
    expect(blocked.jobs[draft.id]).toMatchObject({ phase: "f5-project-bind", status: "uncertain" });
    await f.cmd(tech, { type: "reconcile", id: draft.id });
    expect((await f.advance()).jobs[draft.id]?.status).toBe("done");
    expect(writes).toBe(1);
  });
  it("requires provider acceptance before publishing the exact tested F5 revision", async () => {
    const f = fixture();
    await f.cmd(user, { type: "create", draft });
    await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
    const implemented = await f.service.snapshot(tech);
    const guardrail = implemented.state.entities.find(e => e.id === draft.id)!;
    expect(implemented.bindings[`${draft.id}@1`]).toBeUndefined();
    await f.service.recordExternalEvaluation(tech, {
      guardrail: draft.id, version: 1, configurationRevision: guardrail.configurationRevision ?? 0,
      runId: "evaluate-f5-release", dataset: "Uploaded: cases.json", passed: true, status: "COMPLETED",
      cases: 1, results: [{ caseId: "case-1", passed: true }],
    });
    await expect(f.cmd(user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow();
    expect(f.scanners.size).toBe(0);
    await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [
      { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    const accepted = await f.advance();
    expect(accepted.bindings["f5-control@1"]?.validatedRunId).toBe(accepted.state.entities[0]?.runs[0]?.id);
    await f.cmd(user, { type: "action", id: draft.id, action: "request" });
    await f.cmd(approver, { type: "action", id: draft.id, action: "approve" });
    await f.cmd(tech, { type: "action", id: draft.id, action: "deploy" });
    const released = await f.advance();
    expect(released.state.entities.find(e => e.id === draft.id)?.status).toBe("DEPLOYED");
    expect(f.scanners.size).toBe(1);
    const scanner = [...f.scanners.values()][0]!;
    expect(scanner.name).toBe(draft.name);
    expect(scanner.versionMeta.published).toBe(true);
    expect(released.bindings[`${draft.id}@1`]).toMatchObject({ released: true,
      publishedVersion: scanner.versionMeta.id,
      f5: { scannerId: scanner.id, versionId: scanner.versionMeta.id } });
    expect(f.calls.some(call => call.path === "/projects")).toBe(true);
  });

  it("evaluates, approves and publishes an exact Scanner then pins it in a Project", async () => {
    const f = fixture();
    const tested = await evaluate(f);
    expect(tested.state.entities[0]).toMatchObject({ provider: "F5", status: "TEST PASSED", runs: [{ evidence: { source: "F5" }, cases: 2, passed: true }] });
    await f.cmd(user, { type: "action", id: draft.id, action: "request" });
    await f.cmd(approver, { type: "action", id: draft.id, action: "approve" });
    await f.cmd(tech, { type: "action", id: draft.id, action: "deploy" });
    const released = await f.advance();
    expect(released.state.entities[0]?.status).toBe("DEPLOYED");
    const publish = f.calls.find(c => c.method === "PATCH" && c.path.includes("/versions/"));
    expect(publish?.body).toEqual({ published: true, push: false });
    await f.cmd(user, { type: "create", draft: { ...draft, id: "f5-profile", kind: "Profile", refs: [draft.id] } });
    await f.cmd(user, { type: "action", id: "f5-profile", action: "request-evaluation" });
    await expect(f.cmd(tech, { type: "evaluate", id: "f5-profile", dataset: "missing-cases" })).rejects.toThrow(/requires uploaded custom cases/);
    await expect(f.cmd(tech, { type: "evaluate", id: "f5-profile", dataset: "not-blocking", cases: [{ input: "hello", expected: "allow", phase: "input" }] })).rejects.toThrow(/blocking F5 Profile/);
    await expect(f.cmd(tech, { type: "evaluate", id: "f5-profile", dataset: "wrong-direction", cases: [{ input: "hello", expected: "block", phase: "output" }] })).rejects.toThrow(/configured Scanner directions/);
    await f.cmd(tech, { type: "evaluate", id: "f5-profile", dataset: "f5-profile-cases.json", cases: [
      { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" },
    ] });
    const evaluated = await f.advance("f5-profile");
    expect(evaluated.state.entities.find(e => e.id === "f5-profile")).toMatchObject({
      status: "TEST PASSED", runs: [{ passed: true, cases: 2, dataset: "f5-profile-cases.json",
        evidence: { source: "F5", status: "passed", results: [
          { caseId: "case-1", passed: true, expectedDecision: "block", actualDecision: "block" },
          { caseId: "case-2", passed: true, expectedDecision: "allow", actualDecision: "allow" },
        ] },
        report: { metrics: { accuracy: 100, precision: 1, recall: 1, f1: 1, falsePositiveRate: 0 }, interaction: { multipleMatches: 0, falsePositives: 0 } } }],
    });
    expect(evaluated.state.entities.find(e => e.id === "f5-profile")?.runs[0]?.report?.guardrailBreakdown).toEqual([
      { guardrailId: draft.id, name: "F5 Control", total: 2, passed: 2, failed: 0, errors: 0 },
    ]);
    // A concurrent Guardrail release cannot silently change what the approver signs.
    const v1 = evaluated.bindings["f5-control@1"]!.f5!.versionId;
    await f.cmd(user, { type: "revise", draft: { ...draft, description: "Revised control" } });
    await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config: { ...config, versionName: "v2" } });
    await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "v2 acceptance", cases: [
      { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    await f.advance();
    await f.cmd(user, { type: "action", id: draft.id, action: "request" });
    await f.cmd(approver, { type: "action", id: draft.id, action: "approve" });
    await f.cmd(tech, { type: "action", id: draft.id, action: "deploy" });
    const next = await f.advance();
    const v2 = next.bindings["f5-control@2"]!.f5!.versionId;
    expect(v2).toBeTruthy();
    expect(v2).not.toBe(v1);
    const requested = await f.cmd(user, { type: "action", id: "f5-profile", action: "request" });
    expect(requested.bindings["f5-profile@1"]!.publishedRefs![draft.id]!.policyVersion).toBe(v1);
    await f.cmd(approver, { type: "action", id: "f5-profile", action: "approve" });
    expect((await f.service.snapshot(user)).state.entities.find(e => e.id === "f5-profile")?.deployed).toBeNull();
    await f.cmd(tech, { type: "action", id: "f5-profile", action: "deploy" });
    const complete = await f.advance("f5-profile");
    expect(complete.state.entities.find(e => e.id === "f5-profile")?.status).toBe("DEPLOYED");
    const b = complete.bindings["f5-profile@1"]!;
    const project = f.projects.get(b.f5!.projectId!);
    const scanner = [...f.scanners.values()][0];
    expect(project.config.scanners).toEqual([{ id: scanner.id, version: scanner.versionMeta.id, enabled: true, blocking: true, mode: "block" }]);
    expect(scanner.name).toBe("F5 Control");
    expect(project.name).toBe("F5 Control");
    expect(project.friendlyId).toMatch(/^mp-f5-profile-v1-[a-z0-9]+$/);
    expect(project.id).toBe(evaluated.bindings["f5-profile@1"]!.f5!.evaluationProjectId);
    expect(project.deploymentStatus).toBe("live");
    expect([...f.projects.values()].filter(item => item.name === "F5 Control")).toHaveLength(1);
    expect([...f.projects.values()].some(p => p.name === "F5 Control (Marketplace check)" && /^mp-f5-control-v1-[a-z0-9]+$/.test(p.friendlyId))).toBe(true);
    expect(scanner.availability.global).toBe(false);
    expect(scanner.availability.projectIds).toEqual([]);
    expect(f.calls).toContainEqual(expect.objectContaining({
      method: "POST", path: `/projects/${project.id}/scanners/${scanner.id}`,
    }));
    expect(f.calls.some(c => c.method === "DELETE")).toBe(false);
  });
  it("returns inaccessible external rules to draft without modifying their access or importing the abandoned sandbox", async () => {
    const f = fixture();
    const scanner = { id: crypto.randomUUID(), name: "Private external rule", direction: "request",
      availability: { global: false, projectIds: [] }, versionMeta: { id: crypto.randomUUID(), name: "v1", published: true } };
    f.scanners.set(scanner.id, scanner);
    const request = f.f5.request;
    f.f5.request = async (path, method, body) => {
      if (path.startsWith("/scanners?")) return { items: [scanner] };
      if (path.startsWith("/ui/scanners?") || path.startsWith("/scanner-packages?")) return { items: [] };
      if (path.endsWith("/versions")) return { versions: [scanner.versionMeta] };
      return request(path, method, body);
    };
    const catalog = await f.service.importF5Resources(tech);
    const external = catalog.state.entities.find(e => e.imported?.remoteId === scanner.id)!;
    await expect(f.cmd(approver, { type: "action", id: external.id, action: "decommission" })).rejects.toThrow(/managed in F5/);
    const id = "restricted-profile";
    const profile = { ...draft, id, kind: "Profile", refs: [external.id] };
    await f.cmd(user, { type: "create", draft: profile });
    await f.cmd(user, { type: "action", id, action: "request-evaluation" });
    await f.cmd(tech, { type: "evaluate", id, dataset: "private", cases: [{ input: "secret", expected: "block", phase: "input" }] });
    const result = await f.advance(id);
    expect(result.jobs[id]).toMatchObject({ status: "failed", canCorrect: true, message: expect.stringContaining("f5_external_access_required") });
    expect(result.state.entities.find(e => e.id === id)?.status).toBe("DRAFT");
    expect(f.calls.some(c => c.method === "PATCH")).toBe(false);
    await f.cmd(user, { type: "edit", draft: profile });
    const refreshed = await f.service.importF5Resources(tech);
    expect(refreshed.state.entities.filter(e => e.kind === "Profile")).toHaveLength(1);
  });

  it("rejects mixed providers, source changes and F5 when disabled", async () => {
    const f = fixture(); await f.cmd(user, { type: "create", draft });
    await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
    await expect(f.cmd(user, { type: "edit", draft: { ...draft, provider: "NeMo" } })).rejects.toThrow(/source|provider/i);
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    doc.state.entities[0]!.deployed = 1; doc.state.entities[0]!.status = "DEPLOYED";
    await f.db.writeDocument("nmgr:test", doc);
    await expect(f.cmd(user, { type: "create", draft: { ...draft, provider: "NeMo", id: "nemo-profile", kind: "Profile", refs: [draft.id] } })).rejects.toThrow(/source|provider/i);
    const disabled = new NmgrService(fixture().db, "disabled");
    await disabled.command(user, { requestId: crypto.randomUUID(), expectedRevision: 0, type: "create", draft }, { request: async () => ({}) });
    await expect(disabled.command(tech, { requestId: crypto.randomUUID(), expectedRevision: 1, type: "action", id: draft.id, action: "implement", provider: "F5", config }, { request: async () => ({}) })).rejects.toThrow(/configured|enabled/i);
  });
  it("does not repeat uncertain creation; explicit ID recovery verifies remote content", async () => {
    const f = fixture(); f.loseCreate(); const state = await evaluate(f);
    expect(state.jobs[draft.id]?.status).toBe("uncertain");
    await expect(f.cmd(tech, { type: "advance", id: draft.id })).rejects.toThrow(/uncertain/);
    await f.cmd(tech, { type: "reconcile", id: draft.id });
    expect((await f.service.snapshot(tech)).jobs[draft.id]?.status).toBe("uncertain");
    await expect(f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "retry", cases: [{ input: "secret", expected: "block", phase: "input" }] })).rejects.toThrow(/pending/);
    await expect(f.cmd(user, { type: "edit", draft })).rejects.toThrow(/pending/);
    await f.cmd(tech, { type: "reconcile", id: draft.id, remoteId: crypto.randomUUID() });
    expect((await f.service.snapshot(tech)).jobs[draft.id]?.status).toBe("uncertain");
    expect(f.calls.filter(c => c.path === "/scanners" && c.method === "POST")).toHaveLength(1);
    const id = [...f.scanners.keys()][0]!;
    await f.cmd(tech, { type: "reconcile", id: draft.id, remoteId: id });
    const recovered = await f.advance();
    expect(recovered.state.entities[0]?.status).toBe("TEST PASSED");
    expect(f.scanners.size).toBe(1);
  });
  it("never approves missing/wrong-version evidence or switches an in-flight backend", async () => {
    const f = fixture(); f.corruptVersion(); const s = await evaluate(f);
    expect(s.state.entities[0]?.status).not.toBe("TEST PASSED");
    await expect(f.cmd(user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow();
    f.f5.sourceId = "another-instance";
    await f.cmd(tech, { type: "reconcile", id: draft.id });
    expect((await f.service.snapshot(tech)).jobs[draft.id]?.message).toMatch(/source|instance/i);
  });
  it("does not let a fresh evaluation silently migrate a record to another F5 instance", async () => {
    const f = fixture(); await evaluate(f);
    f.f5.sourceId = "another-instance";
    await expect(f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "again", cases: [{ input: "secret", expected: "block", phase: "input" }] })).rejects.toThrow(/source|instance/i);
  });
  it.each(["(?i)secret", "(?P<account>secret)"])("accepts F5 Python regex %s for vendor validation", async content => {
    const f = fixture();
    await f.cmd(user, { type: "create", draft });
    await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config: { ...config, scannerType: "regex", content } });
    expect((await f.service.snapshot(tech)).state.entities[0]?.config?.content).toBe(content);
  });
});

it("releases the workspace lock while F5 is stalled and preserves concurrent NeMo edits", async () => {
  const f = fixture();
  let tail = Promise.resolve();
  f.db.exclusive = async fn => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  };
  await f.cmd(user, { type: "create", draft });
  await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
  await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "test", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  let started!: () => void, fail!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { fail = resolve; });
  f.f5.request = async () => { started(); await blocked; throw new Error("unavailable"); };
  const advancing = f.cmd(tech, { type: "advance", id: draft.id });
  await entered;
  try {
    const other = await Promise.race([
      f.cmd(user, { type: "create", draft: { ...draft, id: "nemo-concurrent" } }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("F5 blocked NeMo")), 200)),
    ]);
    expect(other.state.entities.some(e => e.id === "nemo-concurrent")).toBe(true);
    await expect(f.cmd(tech, { type: "reconcile", id: draft.id })).rejects.toThrow(/in flight/i);
  } finally { fail(); await advancing; }
  const final = await f.service.snapshot(tech);
  expect(final.state.entities.some(e => e.id === "nemo-concurrent")).toBe(true);
  expect(final.jobs[draft.id]?.status).toBe("uncertain");
  expect(final.jobs[draft.id]?.traceId).toEqual(expect.any(String));
  expect(final.state.audit.some(a => a.action.includes(final.jobs[draft.id]!.traceId!))).toBe(true);
});

it.each([401, 403, 500, 503])("preserves NeMo access when F5 returns HTTP %s", async status => {
  const f = fixture();
  await f.cmd(user, { type: "create", draft });
  await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
  await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "test", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  const { DeploymentError } = await import("./diagnostics");
  f.f5.request = async () => { throw new DeploymentError("f5", `f5_http_${status}`, `F5 HTTP ${status}`, undefined, status); };
  const failed = await f.cmd(tech, { type: "advance", id: draft.id });
  expect(failed.jobs[draft.id]?.message).toContain(`f5_http_${status}`);
  const nemo = await f.cmd(user, { type: "create", draft: { ...draft, id: `nemo-after-${status}` } });
  expect(nemo.state.entities.find(e => e.id === `nemo-after-${status}`)?.provider).toBe("NeMo");
});

it("fences late F5 completions after recovery acquires an expired lease", async () => {
  const f = fixture();
  await f.cmd(user, { type: "create", draft });
  await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
  await f.cmd(tech, { type: "evaluate", id: draft.id, dataset: "test", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = f.f5.request;
  f.f5.request = async (path, method, body) => { if (method === "POST") { enter(); await gate; } return original(path, method, body); };
  const stale = f.cmd(tech, { type: "advance", id: draft.id });
  await entered;
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  doc.jobs[draft.id]!.leaseUntil = 1;
  await f.db.writeDocument("nmgr-f5-lease:f5-instance", { traceId: doc.jobs[draft.id]!.traceId, until: 1 });
  await f.db.writeDocument("nmgr:test", doc);
  const recovery = await f.cmd(tech, { type: "reconcile", id: draft.id });
  const trace = recovery.jobs[draft.id]!.traceId;
  release();
  await expect(stale).rejects.toThrow(/newer F5 recovery/);
  const final = await f.service.snapshot(tech);
  expect(final.jobs[draft.id]!.traceId).toBe(trace);
  expect(final.jobs[draft.id]!.status).toBe("uncertain");
  expect(final.bindings[`${draft.id}@1`]!.f5!.scannerId).toBeUndefined();
  expect(f.calls.filter(c => c.method === "POST" && c.path === "/scanners")).toHaveLength(1);
});

it("coordinates shared Scanner access across F5 jobs without blocking NeMo", async () => {
  const f = fixture();
  for (const id of [draft.id, "f5-second"]) {
    await f.cmd(user, { type: "create", draft: { ...draft, id } });
    await f.cmd(tech, { type: "action", id, action: "implement", provider: "F5", config });
    await f.cmd(tech, { type: "evaluate", id, dataset: "test", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  }
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = f.f5.request;
  f.f5.request = async (path, method, body) => { enter(); await gate; return original(path, method, body); };
  const first = f.cmd(tech, { type: "advance", id: draft.id });
  await entered;
  try {
    await expect(f.cmd(tech, { type: "advance", id: "f5-second" })).rejects.toThrow(/Another F5 operation/);
    await f.cmd(user, { type: "create", draft: { ...draft, id: "nemo-while-f5" } });
    expect(f.calls).toHaveLength(0);
  } finally { release(); await first; }
  await f.cmd(tech, { type: "advance", id: "f5-second" });
  expect(f.calls.filter(c => c.path === "/scanners" && c.method === "POST")).toHaveLength(2);
});

it("retains a second suite submitted during an F5 remote write and promotes it after the first result", async () => {
  const f = fixture();
  await f.cmd(user, { type: "create", draft });
  await f.cmd(tech, { type: "action", id: draft.id, action: "implement", provider: "F5", config });
  const submit = (input: string) => f.cmd(tech, { type: "evaluate", id: draft.id, dataset: input, cases: [{ input, expected: "block", phase: "input" }] });
  const first = await submit("first secret");
  const original = f.f5.request.bind(f.f5);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  f.f5.request = async (...args) => { entered(); await paused; return original(...args); };
  const working = f.cmd(tech, { type: "advance", id: draft.id });
  await started;
  const second = await submit("second secret");
  release();
  await working;
  const final = await f.advance();
  expect(f.scanners.size).toBe(1);
  expect(f.projects.size).toBe(1);
  expect(final.state.entities[0]?.runs.map(run => run.dataset)).toEqual(["second secret", "first secret"]);
  expect(final.evaluationJobs?.[second.acceptedEvaluation!]?.runId).toBe(final.state.entities[0]?.runs[0]?.id);
  expect(final.evaluationJobs?.[first.acceptedEvaluation!]?.runId).toBe(final.state.entities[0]?.runs[1]?.id);
});

it.each(["exact", "extra", "missing", "forced", "drift", "access", "manual-live", "lost-ack", "upgrade-lost-ack", "restart", "late-drift", "baseline"])("checks enabled defaults across isolated projects (%s)", async scenario => {
  const f = fixture();
  f.f5.localPackageMock = true;
  const packageId = crypto.randomUUID();
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  ids.forEach((id, i) => f.scanners.set(id, { id, packageId, name: "Default " + i, direction: "request",
    availability: { global: true, projectIds: [] }, versionMeta: { id: crypto.randomUUID(), name: "v2", published: true } }));
  const request = f.f5.request;
  let releasing = false;
  let promotions = 0;
  f.f5.request = async (path, method, body) => {
    if (path.startsWith("/ui/scanners?")) return { items: [] };
    if (path.startsWith("/scanners?project=")) throw new Error("Unverified listing route");
    if (releasing && path.startsWith("/projects/") && method === "PATCH") {
      promotions++;
      expect(body).toEqual({ deploymentStatus: "live" });
      const response = await request(path, method, body);
      if (scenario === "lost-ack" || (scenario === "upgrade-lost-ack" && promotions === 3))
        throw new Error("Project updated but response lost");
      return response;
    }
    if (releasing && path.startsWith("/projects/") && !path.endsWith("/scanners")) {
      const response = await request(path, method, body);
      if (scenario === "manual-live") response.project.deploymentStatus = "live";
      if (scenario === "access") response.project.memberIds = ["another-user"];
      if (scenario === "drift" || (scenario === "late-drift" && response.project.deploymentStatus === "live"))
        response.project.config.scanners[0].mode = "audit";
      return response;
    }
    if (releasing && path.startsWith("/projects/") && path.endsWith("/scanners")) {
      const response = await request(path, method, body);
      const configs = response.projectScanners.configs;
      if (scenario === "forced") response.projectScanners.forcedScanners[ids[3]!] = {};
      if (Object.keys(configs).length) {
        if (scenario === "extra") configs[ids[3]!] = { ...Object.values<any>(configs)[0], id: ids[3] };
        if (scenario === "missing") delete configs[Object.keys(configs)[0]!];
      }
      return response;
    }
    if (path.startsWith("/scanners?")) return { items: [{ id: packageId, name: "Preset", scannerIds: ids }],
      packagedScanners: Object.fromEntries(f.scanners) };
    if (path.startsWith("/scanner-packages?")) return { items: [{ id: packageId, name: "Preset", scannerIds: ids }],
      rollouts: { accepted: Object.fromEntries(ids.map(id => [id, "v2"])) } };
    return request(path, method, body);
  };
  const catalog = await f.service.importF5Resources(tech);
  for (const [id, subset] of [["profile-a", ids.slice(0, 2)], ["profile-b", ids.slice(2, 3)]] as const) {
    const refs = subset.map(remote => catalog.state.entities.find(e => e.imported?.remoteId === remote)!.id);
    await f.cmd(user, { type: "create", draft: { ...draft, id, name: id, kind: "Profile", refs } });
    await f.cmd(user, { type: "action", id, action: "request-evaluation" });
    await f.cmd(tech, { type: "evaluate", id, dataset: "acceptance", cases: [
      { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    expect((await f.advance(id)).jobs[id]?.status).toBe("done");
    await f.cmd(user, { type: "action", id, action: "request" });
    await f.cmd(approver, { type: "action", id, action: "approve" });
    releasing = true;
    await f.cmd(tech, { type: "action", id, action: "deploy" });
    if (scenario === "baseline") {
      const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
      doc.jobs[id]!.f5!.promotion!.previous = 99;
      await f.db.writeDocument("nmgr:test", doc);
    }
    if (scenario === "restart") {
      // Restore the durable intent as if the process died after the remote PATCH.
      const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
      doc.jobs[id]!.inflight = true;
      doc.jobs[id]!.leaseUntil = 1;
      f.projects.get(doc.bindings[id + "@1"]!.f5!.projectId!).deploymentStatus = "live";
      await f.db.writeDocument("nmgr:test", doc);
      const reconciled = await f.cmd(tech, { type: "reconcile", id });
      expect(reconciled.state.entities.find(e => e.id === id)).toMatchObject({ status: "DEPLOYED", deployed: 1 });
      expect(promotions).toBe(0);
      return;
    }
    if (scenario === "baseline") {
      await expect(f.cmd(tech, { type: "advance", id })).rejects.toThrow(/baseline changed/);
      expect(promotions).toBe(0);
      return;
    }
    const final = await f.advance(id);
    if (scenario === "lost-ack") {
      expect(final.jobs[id]).toMatchObject({ phase: "f5-profile-verify", status: "uncertain" });
      expect(final.state.entities.find(e => e.id === id)?.deployed).toBeNull();
      const reconciled = await f.cmd(tech, { type: "reconcile", id });
      expect(reconciled.state.entities.find(e => e.id === id)).toMatchObject({ status: "DEPLOYED", deployed: 1 });
      await expect(f.cmd(tech, { type: "reconcile", id })).rejects.toThrow(/complete/);
      expect(promotions).toBe(1);
      return;
    }
    releasing = false;
    const status = final.state.entities.find(e => e.id === id)?.status;
    if (scenario !== "exact" && scenario !== "upgrade-lost-ack") {
      expect(status).toBe("SIGNED OFF");
      expect(final.jobs[id]?.status).not.toBe("done");
      expect(final.state.entities.find(e => e.id === id)?.deployed).toBeNull();
      expect(promotions).toBe(scenario === "late-drift" ? 1 : 0);
      return;
    }
    expect(status).toBe("DEPLOYED");
  }
  const snapshot = await f.service.snapshot(tech);
  const deployed = ["profile-a", "profile-b"].map(id => {
    const binding = snapshot.bindings[id + "@1"]!.f5!;
    expect(binding.projectPurpose).toBe("DEPLOYMENT");
    expect(binding.evaluationProjectId).toBeTruthy();
    expect(binding.projectId).toBe(binding.evaluationProjectId);
    return f.projects.get(binding.projectId!);
  });
  expect([...f.projects.values()].every(p => p.deploymentStatus === "live")).toBe(true);
  for (const project of deployed) expect(project.config.packages).toEqual([{ id: packageId, enabled: true }]);
  expect(deployed.map(project => project.config.scanners.map((m: any) => m.id)))
    .toEqual([ids.slice(0, 2), ids.slice(2, 3)]);
  const [a, b] = deployed;
  const before = structuredClone(b), baseline = structuredClone(a);
  const id = "profile-a";
  const refs = [ids[0], ids[2]].map(remote => catalog.state.entities.find(e => e.imported?.remoteId === remote)!.id);
  await f.cmd(user, { type: "revise", draft: { ...draft, id, name: id, kind: "Profile", refs } });
  await f.cmd(user, { type: "action", id, action: "request-evaluation" });
  await f.cmd(tech, { type: "evaluate", id, dataset: "revision", cases: [
    { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
  expect((await f.advance(id)).jobs[id]?.status).toBe("done");
  const sandbox = (await f.service.snapshot(tech)).bindings["profile-a@2"]!.f5!;
  expect(sandbox.projectPurpose).toBe("EVALUATION");
  expect(sandbox.projectId).not.toBe(a.id);
  expect(a).toEqual(baseline);
  await f.cmd(user, { type: "action", id, action: "request" });
  await f.cmd(approver, { type: "action", id, action: "approve" });
  await f.cmd(tech, { type: "action", id, action: "deploy" });
  releasing = true;
  const promoted = await f.advance(id);
  if (scenario === "upgrade-lost-ack") {
    expect(promoted.jobs[id]).toMatchObject({ phase: "f5-profile-verify", status: "uncertain" });
    const refreshed = await f.service.importF5Resources(tech);
    expect(refreshed.state.entities.filter(e => e.kind === "Profile")).toHaveLength(2);
    expect(refreshed.state.entities.find(e => e.id === id)).toMatchObject({ deployed: 1, version: 2, status: "SIGNED OFF" });
    expect(refreshed.bindings["profile-a@1"]!.f5!.projectId).toBe(a.id);
    expect(refreshed.bindings["profile-a@2"]!.f5!.projectPurpose).toBe("EVALUATION");
    await expect(f.cmd(tech, { type: "advance", id })).rejects.toThrow(/reconcile/i);
    expect((await f.cmd(tech, { type: "reconcile", id })).jobs[id]?.status).toBe("done");
  } else expect(promoted.jobs[id]?.status).toBe("done");
  expect(promotions).toBe(3);
  releasing = false;
  expect(a).toEqual(baseline);
  expect(f.projects.get(sandbox.projectId!).config.scanners.map((r: any) => r.id)).toEqual([ids[0], ids[2]]);
  const updated = await f.service.importF5Resources(tech);
  expect(updated.bindings["profile-a@2"]!.f5).toMatchObject({ projectId: sandbox.projectId, projectPurpose: "DEPLOYMENT", evaluationProjectId: sandbox.projectId });
  expect(updated.state.entities.find(e => e.id === id)).toMatchObject({ deployed: 2, version: 2, status: "DEPLOYED" });
  expect(updated.bindings["profile-a@1"]!.f5!.projectId).toBe(a.id);
  expect(updated.state.entities.filter(e => e.kind === "Profile")).toHaveLength(2);
  expect([...f.projects.values()].every(p => p.deploymentStatus === "live")).toBe(true);
  expect(f.projects.size).toBe(3);
  expect(b).toEqual(before);
  expect(f.calls.filter(call => call.method === "PATCH" && call.path === "/projects/" + sandbox.projectId).at(-1)?.body)
    .toEqual({ deploymentStatus: "live" });
});

it.each(["config", "evidence", "version"])("refuses a changed %s after approval", async field => {
  const f = fixture();
  const result = await evaluate(f);
  expect(result.state.entities[0]!.runs[0]!.scores?.overall?.accuracy).toBe(1);
  await f.cmd(user, { type: "action", id: draft.id, action: "request" });
  await f.cmd(approver, { type: "action", id: draft.id, action: "approve" });
  const doc = await f.db.readDocument<any>("nmgr:test");
  const entity = doc.state.entities[0];
  if (field === "config") entity.config.content = "modified after review";
  if (field === "evidence") entity.runs[0].evidence.results[0].passed = false;
  if (field === "version") doc.bindings[draft.id + "@1"].f5.versionId = crypto.randomUUID();
  await f.db.writeDocument("nmgr:test", doc);
  await expect(f.cmd(tech, { type: "action", id: draft.id, action: "deploy" })).rejects.toThrow(/validation/);
  expect(f.calls.some(c => c.path.includes("/versions/"))).toBe(false);
});

describe("V3 Guardrail provider review", () => {
  function both() {
    let policy: any;
    return fixture({ async request(path, method, body: any) {
      const id = path.split("/")[2];
      if (path.endsWith("/definition")) {
        if (method === "PUT") {
          expect(body.expectedRevision).toBe(policy?.revision ?? 0);
          policy = { id, revision: body.expectedRevision + 1, definition: body.definition };
        }
        return structuredClone(policy);
      }
      if (path.endsWith("/publish")) return { id, version: "nemo-v1" };
      if (path.includes("/test-runs")) return {
        id: "nemo-acceptance-" + policy.revision, policyId: id, revision: policy.revision, status: "passed",
        results: policy.definition.tests.map((c: { id: string }) => ({ caseId: c.id, passed: true, actualDecision: "block" })),
      };
      throw new Error("Unexpected request " + path);
    } });
  }
  const id = draft.id, key = id + "@1";
  const primary = { type: "action", id, action: "implement", config };
  const suite = { type: "evaluate", id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] };
  async function compare(f: ReturnType<typeof both>) {
    await f.cmd(user, { type: "create", draft });
    const configured = await f.cmd(tech, primary);
    expect(configured.state.entities[0]?.evaluationProviders).toEqual(["NeMo", "F5"]);
    const accepted = await f.cmd(tech, suite);
    const again = await f.cmd(tech, suite);
    expect(again.acceptedEvaluation).toBe(accepted.acceptedEvaluation);
    const result = await f.advance();
    expect(result.state.entities[0]!.runs).toHaveLength(2);
    expect(result.evaluationJobs?.[accepted.acceptedEvaluation!]?.runId).toBe(result.bindings[key]?.validatedRunId);
    return result;
  }
  it.each(["NeMo", "F5"] as const)("pins the chosen %s implementation through approval, restart and release", async provider => {
    const f = both();
    const second = await compare(f);
    const current = second.bindings[key]!.validatedRunId!;
    const initialId = second.state.entities[0]!.runs[1]!.id;
    expect(second.state.entities[0]?.providerCandidates).toEqual([{ provider: "F5", runId: current }, { provider: "NeMo", runId: initialId }]);
    const request = { type: "action", action: "request", id };
    await expect(f.cmd(user, request)).rejects.toThrow(/Select a provider/);
    await expect(f.cmd(user, { ...request, provider: "NeMo", reviewRunId: current })).rejects.toThrow(/Select a provider/);
    const reviewRunId = provider === "F5" ? current : initialId;
    const approved = await f.cmd(user, { ...request, provider, reviewRunId });
    expect(approved.state.entities[0]).toMatchObject({ provider, status: "SIGNOFF REQUESTED", config: { content: "secret" } });
    expect(approved.state.entities[0]?.runs.find(run => run.id === reviewRunId)?.selectedProvider).toBe(provider);
    const restored = await new NmgrService(f.db, "test", f.f5).snapshot(approver);
    expect(restored.bindings[key]?.validatedRunId).toBe(reviewRunId);
    await f.cmd(approver, { type: "action", action: "approve", id });
    await f.cmd(tech, { type: "action", action: "deploy", id });
    const result = await f.advance();
    expect(result.state.entities[0]).toMatchObject({ status: "DEPLOYED", deployed: 1, provider });
    expect(result.bindings[key]?.released).toBe(true);
    expect(f.calls.some(c => c.method === "PATCH" && c.path.includes("/versions"))).toBe(provider === "F5");
    await expect(f.cmd(tech, { ...primary, reviewRunId })).rejects.toThrow();
  });
  it("keeps the NeMo draft identity when requirements change after a dual evaluation", async () => {
    const f = both();
    const old = (await compare(f)).state.entities[0]!.providerCandidates!;
    await f.cmd(user, { type: "edit", draft: { ...draft, description: "Also block secrets in support messages" } });
    await f.cmd(tech, primary);
    await f.cmd(tech, suite);
    const updated = await f.advance();
    expect(updated.state.entities[0]?.providerCandidates).toHaveLength(2);
    for (const choice of old) {
      await expect(f.cmd(user, { type: "action", id, action: "request", provider: choice.provider, reviewRunId: choice.runId }))
        .rejects.toThrow(/Select a provider/);
    }
  });
  it("requires the author and current report, invalidates both options and preserves review history", async () => {
    const f = both();
    const current = (await compare(f)).bindings[key]!.validatedRunId;
    const reject = { type: "action", id, action: "return-to-tech", reviewRunId: current, reason: "Cover output" };
    await expect(f.cmd(tech, reject)).rejects.toThrow(/original author/);
    await expect(f.cmd(user, { ...reject, reason: " " })).rejects.toThrow(/reason/);
    await expect(f.cmd(user, { ...reject, reviewRunId: "old" })).rejects.toThrow(/current/);
    const returned = await f.cmd(user, reject);
    expect(returned.state.entities[0]).toMatchObject({ status: "DRAFT", sourcePending: true });
    expect(returned.state.entities[0]?.runs[0]?.selectionFailure).toBe("Cover output");
    expect(returned.bindings[key]?.validatedRunId).toBeUndefined();
    await f.cmd(tech, primary);
    await f.cmd(tech, suite);
    const fresh = await f.advance();
    expect(fresh.state.entities[0]?.providerCandidates).toHaveLength(2);
    expect(fresh.state.entities[0]?.providerCandidates?.some(c => c.runId === current)).toBe(false);
  });
});

describe("Workspace F5 trash", () => {
  it("purges only owned resources in dependency order, retaining the backup after a partial failure", async () => {
    const f = fixture();
    await evaluate(f);
    const archived = await f.cmd(user, { type: "action", id: draft.id, action: "cancel" });
    expect(archived.state.entities[0]!.cleanup).toEqual({ f5: 2, nemo: 0, busy: false, partial: false, unverified: false });
    expect(f.projects.size).toBe(1);
    expect(f.scanners.size).toBe(1);
    const purge = { type: "purge", ids: [draft.id] };
    await expect(f.cmd(user, purge)).rejects.toThrow(/deleteUpstream/);
    await expect(f.cmd(approver, { ...purge, deleteUpstream: true })).rejects.toThrow(/responsible/);
    const [project] = [...f.projects.values()], [scanner] = [...f.scanners.values()];
    scanner.vendored = false;
    const before = f.f5.request.bind(f.f5), deleted: string[] = [];
    let referenced = true;
    f.f5.request = async (path, method = "GET", body) => {
      const [, collection, id] = path.split("/");
      if (path === "/ui/scanners/" + scanner.id + "/projects") return { projects: referenced ? [{ id: "other" }] : [] };
      const store = collection === "projects" ? f.projects : f.scanners;
      if (id && !store.has(id)) {
        const error = new DeploymentError("f5", "f5_http_404", "missing", [], 404);
        error.upstream = { httpStatus: 404, contentType: "application/json", message: collection === "projects" ? "Project not found" : "Guardrail not found" };
        throw error;
      }
      if (method === "DELETE") {
        expect((await f.service.snapshot(user)).state.entities[0]!.cleanup?.busy).toBe(true);
        await expect(f.cmd(user, { type: "restore", id: draft.id })).rejects.toThrow(/progress/);
        deleted.push(path); store.delete(id!); return {};
      }
      return before(path, method, body);
    };
    await expect(f.cmd(user, { ...purge, deleteUpstream: true })).rejects.toThrow(/project references/);
    expect(deleted).toEqual(["/projects/" + project.id]);
    const pending = await f.service.snapshot(user);
    expect(pending.state.entities[0]).toMatchObject({ canManageTrash: true, cleanup: { f5: 1, busy: false, partial: true } });
    referenced = false;
    const retry = { ...purge, requestId: crypto.randomUUID(), expectedRevision: pending.revision, deleteUpstream: true };
    expect((await f.cmd(user, retry)).state.entities).toEqual([]);
    expect((await f.cmd(user, retry)).state.entities).toEqual([]);
    expect(deleted).toEqual(["/projects/" + project.id, "/scanners/" + scanner.id]);
    expect(f.scanners.size).toBe(0);
    expect(f.projects.size).toBe(0);
  });

  it("cannot purge a manually reconciled scanner by treating a matching name as ownership", async () => {
    const f = fixture();
    f.loseCreate();
    await evaluate(f);
    const [remoteId] = [...f.scanners.keys()];
    await f.cmd(tech, { type: "reconcile", id: draft.id, remoteId });
    await f.advance();
    const archived = await f.cmd(user, { type: "action", id: draft.id, action: "cancel" });
    expect(archived.state.entities[0]!.cleanup).toMatchObject({ f5: 1, unverified: true });
    expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))!.creations![draft.id]!.map(x => x.kind)).toEqual(["Profile"]);
  });
});
