import { assertOpenApiSchema } from "./test-utils/openapi";
import { describe, expect, it } from "vitest";
import { NmgrService, type NmgrDocument, type NmgrPersistence, type NmgrActor } from "./nmgr";
import type { F5Remote } from "./f5-client";
const user: NmgrActor = { id: "user", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "tech", name: "Engineer", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "approver", name: "Reviewer", role: "User Admin", unit: "ISS" };
const draft = { id: "f5-control", kind: "Guardrail", name: "F5 Control", description: "Block secrets", location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
const config = { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "review" };
function fixture() {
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
      if (method === "PATCH" && action === "access") s.availability = body;
      return { scanner: structuredClone(s) };
    }
    if (resource === "projects") {
      if (action === "scanner-packages") {
        projects.get(id!).config.packages.push({ id: path.split("/").pop(), enabled: true });
        return {};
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
  const nemo = { request: async (): Promise<any> => { throw new Error("F5 must not call NeMo resources"); } };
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
  it("releases an F5 Guardrail whose acceptance came from Evaluate without a prior F5 Scanner", async () => {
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
    expect(f.calls.some(call => call.path === "/projects")).toBe(false);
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
    await f.cmd(user, { type: "action", id: "f5-profile", action: "request" });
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
    expect(project.friendlyId).toBe("mp-f5-profile-v1");
    expect([...f.projects.values()].filter(item => item.friendlyId === "mp-f5-profile-v1")).toHaveLength(1);
    expect([...f.projects.values()].some(p => p.name === "F5 Control (Marketplace check)" && /^mp-f5-control-v1-[a-z0-9]+$/.test(p.friendlyId))).toBe(true);
    expect(scanner.availability.global).toBe(false);
    expect(scanner.availability.projectIds).toContain(project.id);
    expect(f.calls.some(c => c.method === "DELETE")).toBe(false);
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
  expect(f.scanners.size).toBe(2);
  expect(final.state.entities[0]?.runs.map(run => run.dataset)).toEqual(["second secret", "first secret"]);
  expect(final.evaluationJobs?.[second.acceptedEvaluation!]?.runId).toBe(final.state.entities[0]?.runs[0]?.id);
  expect(final.evaluationJobs?.[first.acceptedEvaluation!]?.runId).toBe(final.state.entities[0]?.runs[1]?.id);
});

it.each(["exact", "extra", "missing"])("checks enabled defaults across isolated projects (%s)", async scenario => {
  const f = fixture();
  f.f5.localPackageMock = true;
  const packageId = crypto.randomUUID();
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  ids.forEach((id, i) => f.scanners.set(id, { id, packageId, name: "Default " + i, direction: "request",
    availability: { global: true, projectIds: [] }, versionMeta: { id: crypto.randomUUID(), name: "v2", published: true } }));
  const request = f.f5.request;
  f.f5.request = async (path, method, body) => {
    if (path.startsWith("/scanners?project=")) {
      const params = new URL(path, "http://localhost").searchParams;
      expect(params.get("projectScope")).toBe("enabled");
      const project = f.projects.get(params.get("project")!);
      const items = project.config.scanners;
      if (project.deploymentStatus === "deployed") {
        if (scenario === "extra") return { items: [...items, { id: ids[3] }] };
        if (scenario === "missing") return { items: items.slice(1) };
      }
      return { items };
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
    await f.cmd(tech, { type: "action", id, action: "deploy" });
    const final = await f.advance(id);
    const status = final.state.entities.find(e => e.id === id)?.status;
    if (scenario !== "exact") {
      expect(status).toBe("SIGNED OFF");
      expect(final.jobs[id]?.status).not.toBe("done");
      return;
    }
    expect(status).toBe("DEPLOYED");
  }
  const deployed = [...f.projects.values()].filter(project => project.deploymentStatus === "deployed");
  for (const project of deployed) expect(project.config.packages).toEqual([{ id: packageId, enabled: true }]);
  expect(deployed.map(project => project.config.scanners.map((m: any) => m.id)))
    .toEqual([ids.slice(0, 2), ids.slice(2, 3)]);
  const [a, b] = deployed;
  const before = structuredClone(b);
  const id = "profile-a";
  const refs = [ids[0], ids[2]].map(remote => catalog.state.entities.find(e => e.imported?.remoteId === remote)!.id);
  await f.cmd(user, { type: "revise", draft: { ...draft, id, name: id, kind: "Profile", refs } });
  await f.cmd(user, { type: "action", id, action: "request-evaluation" });
  await f.cmd(tech, { type: "evaluate", id, dataset: "revision", cases: [
    { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
  expect((await f.advance(id)).jobs[id]?.status).toBe("done");
  expect(a.config.scanners.map((r: any) => r.id)).toEqual(ids.slice(0, 2));
  await f.cmd(user, { type: "action", id, action: "request" });
  await f.cmd(approver, { type: "action", id, action: "approve" });
  await f.cmd(tech, { type: "action", id, action: "deploy" });
  expect((await f.advance(id)).jobs[id]?.status).toBe("done");
  expect(a.config.scanners.map((r: any) => r.id)).toEqual([ids[0], ids[2]]);
  expect(b).toEqual(before);
  expect(f.calls.filter(call => call.method === "PATCH" && call.path === "/projects/" + a.id).at(-1)?.body.config)
    .toEqual({ scanners: [{ id: ids[1], enabled: false, version: "v2" }, { id: ids[2], enabled: true, version: "v2" }] });
});
