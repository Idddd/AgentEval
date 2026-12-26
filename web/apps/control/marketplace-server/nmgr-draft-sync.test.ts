import { assertOpenApiSchema } from "./test-utils/openapi";
import { expect, it, vi } from "vitest";
import { resumeEvaluations } from "./nmgr-evaluation-worker";
import { NmgrService, type NmgrDocument, type NmgrActor } from "./nmgr";
import { StoreError } from "./marketplace-db";
const user: NmgrActor = { id: "author", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "approver", name: "Approver", role: "User Admin", unit: "ISS" };
const draft = { id: "sync-control", kind: "Guardrail", name: "Control", description: "Block secrets", location: "ALL", mandatory: false, refs: [] as string[], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
const config = { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" };
function fixture() {
  let saved: NmgrDocument | undefined;
  const policies = new Map<string, any>(), profiles = new Map<string, any>(), calls: { path: string; method: string; body: any }[] = [];
  let loseWrite = false;
  const profileRuns = new Map<string, any>();
  const db = { exclusive: <T>(fn: () => Promise<T>) => fn(), readDocument: async <T>(_id: string) => structuredClone(saved) as T | undefined, writeDocument: async (_id: string, value: unknown) => { saved = structuredClone(value as NmgrDocument); } };
  const remote = { async request(path: string, method = "GET", body?: any): Promise<any> {
    calls.push({ path, method, body: structuredClone(body) });
    const parts = path.split("/"), id = parts[2]!;
    if (parts[1] === "policies" && parts.length === 4) {
      if (method === "PUT") {
        expect(saved?.jobs[draft.id]?.inflight).toBe(true);
        const old = policies.get(id); if ((old?.revision ?? 0) !== body.expectedRevision || body.create && old) throw new StoreError(409, "revision conflict");
        policies.set(id, { id, definition: body.definition, revision: (old?.revision ?? 0) + 1 });
        if (loseWrite) { loseWrite = false; throw new Error("lost response"); }
      }
      if (!policies.has(id)) throw new StoreError(404, "missing");
      return structuredClone(policies.get(id));
    }
    if (parts[1] === "policies" && path.endsWith("/publish")) return { id, version: "published-1" };
    if (parts[1] === "policies") { const p = policies.get(id); return { id: "run-1", policyId: id, revision: p.revision, status: "passed", results: p.definition.tests.map((c: any) => ({ caseId: c.id, passed: true })) }; }
    if (path === "/guardrails" && method === "POST") { const id = crypto.randomUUID(); profiles.set(id, { id, ...body, draftRevision: 1 }); if (loseWrite) { loseWrite = false; throw new Error("lost response"); } return structuredClone(profiles.get(id)); }
    if (parts[1] === "guardrails" && parts.length === 3) { const p = profiles.get(id); if (!p) throw new StoreError(404, "missing"); if (method === "PATCH") { if (p.draftRevision !== body.expectedDraftRevision) throw new StoreError(409, "revision conflict"); Object.assign(p, body, { draftRevision: p.draftRevision + 1 }); } return structuredClone(p); }
    if (parts[1] === "guardrails" && path.endsWith("/test-runs") && method === "POST") {
      const run = { id: crypto.randomUUID(), guardrailId: id, sourceDraftRevision: profiles.get(id).draftRevision,
        subject: parts[3] === "versions" ? "version" : "draft", guardrailVersion: parts[4],
        testModelRules: true, status: "passed", results: [{ caseId: "test-block", expectedDecision: "block", actualDecision: "block", passed: true }] };
      profileRuns.set(run.id, run);
      return structuredClone(run);
    }
    if (parts[1] === "test-runs" && parts.length === 3 && profileRuns.has(id)) return structuredClone(profileRuns.get(id));
    if (parts[1] === "guardrails" && path.endsWith("/publish")) return { guardrailId: id, version: "frozen-1" };
    if (parts[1] === "guardrails" && path.endsWith("/versions/frozen-1/release")) return { status: "ready", version: "frozen-1" };
    throw new Error(`Unexpected ${method} ${path}`);
  } };
  const service = new NmgrService(db, "test");
  const command = async (actor: NmgrActor, input: Record<string, unknown>) => { const result = await service.command(actor, { requestId: crypto.randomUUID(), expectedRevision: (await service.snapshot(actor)).revision, ...input }, remote); assertOpenApiSchema("Workspace", result); return result; };
  async function finish(id = draft.id) { for (let i = 0; i < 15; i++) { const s = await service.snapshot(tech); if (s.jobs[id]?.status !== "pending") return s; await command(tech, { type: "advance", id }); } throw new Error("not done"); }
  return { service, db, command, finish, remote, policies, profiles, calls, lose: () => { loseWrite = true; } };
}
it("creates a NeMo unpublished draft after Tech selection and reuses it for evaluation", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  expect(f.policies.size).toBe(0);
  const created = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  expect(f.policies.size).toBe(1);
  expect(created.jobs[draft.id]).toMatchObject({ purpose: "draft-sync", status: "done" });
  expect(created.state.entities[0]?.status).toBe("TEST READY");
  const binding = created.bindings[`${draft.id}@1`]!;
  expect(f.policies.get(binding.policyId!).definition.rules).toHaveLength(1);
  expect(f.policies.get(binding.policyId!).definition.metadata.tags).toEqual([{ namespace: "protection", value: "content_filters", label: "Content filters", source: "declared" }]);
  expect(f.policies.get(binding.policyId!).definition.rules).toHaveLength(1);
  await f.command(tech, { type: "evaluate", id: draft.id, dataset: "cases", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  const tested = await f.finish();
  expect(tested.state.entities[0]?.status).toBe("TEST PASSED");
  expect(tested.bindings[`${draft.id}@1`]?.policyId).toBe(binding.policyId);
  expect(f.policies.size).toBe(1);
});
it("upgrades only matching historical NeMo results and persists the upgrade on the next write", async () => {
  const f = fixture();
  await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  await f.command(tech, { type: "evaluate", id: draft.id, dataset: "cases", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  await f.finish();
  const original = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const key = draft.id + "@1";
  delete original.bindings[key]!.validatedRunId;
  delete original.schemaVersion;
  for (const mismatch of ["revision", "case", "job", "receipt"]) {
    const altered = structuredClone(original);
    if (mismatch === "revision") altered.bindings[key]!.revision = 20;
    if (mismatch === "case") altered.jobs[draft.id]!.definition.tests[0].id = "unrelated";
    if (mismatch === "job") altered.jobs[draft.id]!.runId = "another-run";
    if (mismatch === "receipt") altered.schemaVersion = 1;
    await f.db.writeDocument("nmgr:test", altered);
    expect((await f.service.snapshot(user)).state.entities[0]?.effectiveStatus).toBe("TEST READY");
    await expect(f.command(user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow(/provider validation/);
  }
  await f.db.writeDocument("nmgr:test", { ...original, schemaVersion: 2 });
  await expect(f.service.snapshot(user)).rejects.toThrow(/newer Marketplace version/);
  await expect(f.command(user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow(/newer Marketplace version/);
  expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))?.schemaVersion).toBe(2);
  await f.db.writeDocument("nmgr:test", original);
  const snapshot = await f.service.snapshot(user);
  expect(snapshot.state.entities[0]?.effectiveStatus).toBe("TEST PASSED");
  expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))!.schemaVersion).toBeUndefined();
  await f.command(user, { type: "action", id: draft.id, action: "request" });
  const saved = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  expect(saved.schemaVersion).toBe(1);
  expect(saved.bindings[key]?.validatedRunId).toBe(original.jobs[draft.id]!.runId);
});

it("allows only Tech to rebuild an unverified signed Guardrail with no executable configuration", async () => {
  const f = fixture();
  const id = draft.id;
  await f.command(user, { type: "create", draft });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const guard = doc.state.entities[0]!;
  guard.status = "SIGNED OFF";
  guard.signedBy = approver.name;
  doc.requestors[id] = user.id;
  await f.db.writeDocument("nmgr:test", doc);
  const configure = { type: "action", id, action: "implement", config };
  await expect(f.command(user, configure)).rejects.toMatchObject({ status: 403 });
  await expect(f.command(tech, { type: "action", id, action: "deploy" })).rejects.toMatchObject({ status: 409 });
  const saved = await f.command(tech, configure);
  expect(saved.state.entities[0]).toMatchObject({ status: "TEST READY", config });
  expect(saved.state.entities[0]!.signedBy).toBeUndefined();
  expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))!.requestors[id]).toBeUndefined();
  await expect(f.command(tech, { type: "action", id, action: "deploy" })).rejects.toMatchObject({ status: 403 });
});

it("recovers a rejected legacy release and validates the draft and frozen Profile before release", async () => {
  const f = fixture();
  await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const guard = doc.state.entities[0]!;
  guard.status = "SIGNED OFF";
  guard.runs = [{ id: "legacy", version: 1, configurationRevision: guard.configurationRevision ?? 0, base: null,
    dataset: "independent", passed: true, start: guard.updated, end: guard.updated, cases: 1, tester: "IT Admin",
    evidence: { source: "Evaluate", status: "COMPLETED", results: [{ caseId: "1", passed: true }], failureReason: null } }];
  doc.jobs[draft.id] = { phase: "policy-publish", actor: tech.id, started: guard.updated, status: "failed" };
  await f.db.writeDocument("nmgr:test", doc);
  await expect(f.command(tech, { type: "action", id: draft.id, action: "deploy" })).rejects.toThrow(/provider validation/);
  await f.command(tech, { type: "evaluate", id: draft.id, dataset: "provider", cases: [{ input: "secret", expected: "block", phase: "input" }] });
  const checked = await f.finish();
  expect(checked.state.entities[0]?.status).toBe("TEST PASSED");
  expect(checked.state.entities[0]?.runs.map(run => run.evidence?.source)).toEqual(["NeMo", "Evaluate"]);
  async function release(id: string) {
    await f.command(user, { type: "action", action: "request", id });
    await f.command(approver, { type: "action", action: "approve", id });
    await f.command(tech, { type: "action", action: "deploy", id });
    const result = await f.finish(id);
    expect(result.jobs[id]?.status, result.jobs[id]?.message).toBe("done");
    expect(result.state.entities.find(item => item.id === id)?.status).toBe("DEPLOYED");
    return result;
  }
  await release(draft.id);
  const id = "release-profile";
  await f.command(user, { type: "create", draft: { ...draft, id, kind: "Profile", refs: [draft.id] } });
  await f.command(user, { type: "action", action: "request-evaluation", id });
  await f.command(tech, { type: "evaluate", id, dataset: "Profile acceptance suite" });
  const evaluated = await f.finish(id);
  const accepted = evaluated.bindings[id + "@1"]?.validatedRunId;
  expect(accepted).toBeTruthy();
  const released = await release(id);
  expect(released.bindings[id + "@1"]?.validatedRunId).toBe(accepted);
  expect(released.state.entities.find(item => item.id === id)?.runs).toHaveLength(3);
});

it("journals ambiguous Policy creation and reconciles by stable ID without creating again", async () => {
  const f = fixture(); f.lose();
  await f.command(user, { type: "create", draft });
  const s = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  expect(s.jobs[draft.id]?.status).toBe("uncertain");
  await expect(f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config })).rejects.toThrow(/pending|reconcile/);
  await expect(f.command({ ...user, id: "another" }, { type: "reconcile", id: draft.id })).rejects.toThrow();
  await f.command(user, { type: "reconcile", id: draft.id });
  await f.finish();
  expect(f.calls.filter(c => c.method === "PUT")).toHaveLength(1);
  expect((await f.service.snapshot(user)).jobs[draft.id]?.status).toBe("done");
});
it("rejects prose custom configuration before changing state or calling NeMo, then accepts corrected JSON", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  const before = await f.service.snapshot(tech);
  await expect(f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { ...config, scannerType: "custom", content: "Block secrets" } })).rejects.toThrow(/valid NeMo Policy JSON/);
  expect(await f.service.snapshot(tech)).toEqual(before);
  expect(f.calls).toHaveLength(0);
  const definition = { schema_version: 1, kind: "Policy", rules: [{ id: "control", stages: ["input"], detector: { ref: "text/keyword", version: "1.0.0", parameters: { detector_options: { terms: ["secret"] } } }, on_match: { action: "block" } }], tests: [] };
  const customConfig = { ...config, direction: "response", scannerType: "custom", content: JSON.stringify(definition) };
  await expect(f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo",
    config: { ...customConfig, content: JSON.stringify({ ...definition, rules: [{ id: "control" }] }) } })).rejects.toThrow(/rule stages/);
  const saved = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: customConfig });
  expect(saved.state.entities.find(entity => entity.id === draft.id)?.config?.direction).toBe("request");
  expect(saved.jobs[draft.id]?.status).toBe("done");
  expect(f.policies.size).toBe(1);
  expect([...f.policies.values()][0].definition.rules).toEqual(definition.rules);
});
it("creates Profile on Save and preserves its ID through approval and release setup", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  doc.state.entities[0]!.deployed = 1; doc.state.entities[0]!.status = "DEPLOYED";
  Object.assign(doc.bindings[`${draft.id}@1`]!, { released: true, publishedVersion: "published-1", ruleIds: ["control"], rails: ["input"] });
  await f.db.writeDocument("nmgr:test", doc);
  const p = { ...draft, id: "sync-profile", kind: "Profile", refs: [draft.id] };
  const s = await f.service.command(user, { type: "create", requestId: crypto.randomUUID(), draft: p }, f.remote);
  expect(f.profiles.size).toBe(1); const id = s.bindings["sync-profile@1"]!.guardrailId;
  const evaluated = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  const profile = evaluated.state.entities.find(entity => entity.id === p.id)!;
  profile.status = "TEST PASSED";
  const ref = profile.refs[0]!;
  const released = evaluated.bindings[ref + "@1"]!;
  Object.assign(evaluated.bindings[profile.id + "@1"]!, { validatedRunId: "profile-eval",
    evaluatedRefs: { [ref]: { policyId: released.policyId, policyVersion: released.publishedVersion, enabledRuleIds: released.ruleIds, enabledRails: released.rails } } });
  profile.runs = [{ id: "profile-eval", version: profile.version, configurationRevision: profile.configurationRevision ?? 0, base: null,
    dataset: "Profile acceptance suite", passed: true, start: new Date().toISOString(), end: new Date().toISOString(), cases: 1, tester: "IT Admin",
    evidence: { source: "NeMo", status: "passed", results: [{ caseId: "case-1", passed: true }], failureReason: null },
    report: { metrics: { accuracy: 100, precision: 1, recall: 1, f1: 1, falsePositiveRate: 0, p95LatencyMs: 5 }, guardrailBreakdown: [], interaction: { multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: 0 } } }];
  await f.db.writeDocument("nmgr:test", evaluated);
  await f.command(user, { type: "action", id: p.id, action: "request" });
  await f.command(approver, { type: "action", id: p.id, action: "approve" });
  const approved = await f.command(tech, { type: "action", id: p.id, action: "deploy" });
  expect(approved.bindings["sync-profile@1"]!.guardrailId).toBe(id);
  await f.command(tech, { type: "advance", id: p.id });
  expect(f.calls.filter(c => c.path === "/guardrails" && c.method === "POST")).toHaveLength(1);
});
it("does not duplicate an uncertain Profile POST and recovers only an exact matching ID", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  doc.state.entities[0]!.deployed = 1; doc.state.entities[0]!.status = "DEPLOYED";
  Object.assign(doc.bindings[`${draft.id}@1`]!, { released: true, publishedVersion: "published-1", ruleIds: ["control"], rails: ["input"] });
  await f.db.writeDocument("nmgr:test", doc); f.lose();
  const p = { ...draft, id: "lost-profile", kind: "Profile", refs: [draft.id] };
  const s = await f.command(user, { type: "create", draft: p });
  expect(s.jobs[p.id]?.status).toBe("uncertain");
  await f.command(user, { type: "reconcile", id: p.id });
  expect((await f.service.snapshot(user)).jobs[p.id]?.status).toBe("uncertain");
  await expect(f.command(user, { type: "edit", draft: p })).rejects.toThrow(/pending/);
  const id = [...f.profiles.keys()][0]!;
  const wrongId = crypto.randomUUID(); f.profiles.set(wrongId, { ...f.profiles.get(id), id: wrongId, name: "Unrelated profile" });
  await f.command(user, { type: "reconcile", id: p.id, remoteId: wrongId });
  expect((await f.service.snapshot(user)).bindings[`${p.id}@1`]?.guardrailId).toBeUndefined();
  await f.command(user, { type: "reconcile", id: p.id, remoteId: id });
  await f.finish(p.id);
  expect(f.calls.filter(c => c.path === "/guardrails" && c.method === "POST")).toHaveLength(1);
  expect((await f.service.snapshot(user)).jobs[p.id]?.status).toBe("done");
});
it("updates the same assigned draft on edits and rejects a stale remote revision", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  const first = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const id = first.bindings[`${draft.id}@1`]!.policyId!;
  await f.command(user, { type: "edit", draft: { ...draft, name: "Changed" } });
  expect(f.policies.get(id).definition.metadata.name).toBe("Changed"); expect(f.policies.size).toBe(1);
  f.policies.get(id).revision++;
  const conflict = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  expect(conflict.jobs[draft.id]?.status).toBe("failed");
  await expect(f.command(tech, { type: "evaluate", id: draft.id, dataset: "blocked", cases: [] })).rejects.toThrow(/pending/);
  expect(f.policies.get(id).definition.rules).toHaveLength(1);
});
it("replays the same Save without a second remote write", async () => {
  const f = fixture(), input = { type: "create", draft, expectedRevision: 0, requestId: crypto.randomUUID() };
  await f.service.command(user, input, f.remote);
  await f.service.command(user, input, f.remote);
  expect(f.calls.filter(c => c.method === "PUT")).toHaveLength(0);
  await expect(f.service.command(user, { ...input, draft: { ...draft, name: "Different" } }, f.remote)).rejects.toThrow(/Idempotency/);
});
it("creates a separate business revision without changing the published binding", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  doc.state.entities[0]!.deployed = 1; doc.state.entities[0]!.status = "DEPLOYED";
  Object.assign(doc.bindings[`${draft.id}@1`]!, { released: true, publishedVersion: "published-1", ruleIds: ["control"], rails: ["input"] });
  const published = structuredClone(doc.bindings[`${draft.id}@1`]);
  await f.db.writeDocument("nmgr:test", doc);
  const revised = await f.command(user, { type: "revise", draft: { ...draft, name: "Version two" } });
  expect(revised.bindings[`${draft.id}@1`]).toEqual(published);
  expect(revised.bindings[`${draft.id}@2`]?.policyId).not.toBe(published!.policyId);
  expect(revised.bindings[`${draft.id}@2`]?.released).toBeUndefined();
  expect(f.policies.size).toBe(2);
});
it("does not repeat Profile creation after a successful POST with an incompatible response", async () => {
  const f = fixture(), p = { ...draft, id: "invalid-response", kind: "Profile", refs: [draft.id] };
  await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  doc.state.entities[0]!.deployed = 1; doc.state.entities[0]!.status = "DEPLOYED";
  Object.assign(doc.bindings[`${draft.id}@1`]!, { released: true, publishedVersion: "published-1", ruleIds: ["control"], rails: ["input"] });
  await f.db.writeDocument("nmgr:test", doc);
  const remote = { request: async (path: string, method?: string, body?: unknown) => { const result = await f.remote.request(path, method, body); return method === "POST" ? { id: result.id } : result; } };
  const saved = await f.service.command(user, { type: "create", draft: p, expectedRevision: doc.revision, requestId: crypto.randomUUID() }, remote);
  expect(saved.jobs[p.id]?.status).toBe("uncertain");
  await f.command(user, { type: "reconcile", id: p.id });
  expect(f.calls.filter(c => c.method === "POST")).toHaveLength(1);
});
it("allows correcting a definitely rejected draft while blocking evaluation", async () => {
  const f = fixture(); await f.command(user, { type: "create", draft });
  const remote = { request: async (path: string, method?: string, body?: unknown) => { if (method === "PUT") throw new StoreError(422, "Invalid detector configuration"); return f.remote.request(path, method, body); } };
  const rejected = await f.service.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config, expectedRevision: (await f.service.snapshot(tech)).revision, requestId: crypto.randomUUID() }, remote);
  expect(rejected.jobs[draft.id]).toMatchObject({ status: "failed", canCorrect: true });
  expect(rejected.state.entities[0]?.status).toBe("DRAFT");
  await expect(f.command(tech, { type: "evaluate", id: draft.id, dataset: "blocked", cases: [] })).rejects.toThrow();
  const fixed = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { ...config, content: "corrected" } });
  expect(fixed.jobs[draft.id]?.status).toBe("done");
  expect(f.policies.size).toBe(1);
});


it("drains accepted suites in order across Tech accounts and retains each result after a restart", async () => {
  const f = fixture();
  await f.command(user, { type: "create", draft });
  const ready = await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const other = { ...tech, id: "another-tech" };
  const submit = (input: string) => ({ type: "evaluate", id: draft.id, expectedRevision: ready.revision,
    dataset: input, cases: [{ input, expected: "block", phase: "input" }] });
  const first = await f.command(tech, submit("secret"));
  const shared = await f.command(other, submit("secret"));
  const second = await f.command(other, submit("second secret"));
  expect(shared.acceptedEvaluation).toBe(first.acceptedEvaluation);
  expect(second.acceptedEvaluation).not.toBe(first.acceptedEvaluation);
  const restarted = new NmgrService(f.db, "test");
  let started = 0;
  const remote = { async request(path: string, method?: string, body?: unknown) {
    const value = await f.remote.request(path, method, body);
    if (path.endsWith("/test-runs") && method === "POST") ++started;
    return value.id === "run-1" ? { ...value, id: `run-${started}` } : value;
  } };
  vi.useFakeTimers();
  try {
    const snapshot = await restarted.snapshot(tech);
    resumeEvaluations("restart-test", restarted, tech, remote, snapshot);
    resumeEvaluations("restart-test", restarted, other, remote, await restarted.snapshot(other));
    for (let step = 0; step < 25; step++) await vi.advanceTimersByTimeAsync(1000);
  } finally { vi.useRealTimers(); }
  const final = await restarted.snapshot(tech);
  expect(started).toBe(2);
  expect(final.evaluationJobs?.[first.acceptedEvaluation!]).toMatchObject({ status: "done", runId: "run-1" });
  expect(final.evaluationJobs?.[second.acceptedEvaluation!]).toMatchObject({ status: "done", runId: "run-2" });
  expect(final.state.entities[0]?.runs.map(run => run.dataset)).toEqual(["second secret", "secret"]);
});

it("accepts evaluation during draft sync and runs against the confirmed policy revision", async () => {
  const f = fixture();
  await f.command(user, { type: "create", draft });
  await f.command(tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config });
  const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
  // A persisted workspace awaiting the read-back of an already written draft.
  doc.jobs[draft.id]!.status = "pending";
  await f.db.writeDocument("nmgr:test", doc);
  const submit = await f.command(tech, { type: "evaluate", id: draft.id, dataset: "acceptance",
    cases: [{ input: "secret", expected: "block", phase: "input" }] });
  expect(submit.jobs[draft.id]?.purpose).toBe("draft-sync");
  expect(submit.evaluationJobs?.[submit.acceptedEvaluation!]?.phase).toBe("running");
  const final = await f.finish();
  expect(final.evaluationJobs?.[submit.acceptedEvaluation!]).toMatchObject({ status: "done", runId: "run-1" });
});
