import { DeploymentError } from "./diagnostics";
import { guardrailEvaluation } from "./guardrail-evaluation";
import { describe, expect, it, vi } from "vitest";
import { NmgrService, type NmgrDocument, type NmgrPersistence, type NmgrActor } from "./nmgr";

const user: NmgrActor = { id: "u", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "t", name: "Engineer", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "a", name: "Approver", role: "User Admin", unit: "ISS" };
const draft = { id: "test-control", kind: "Guardrail", name: "Control", description: "Block secrets", location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
function fixture() {
  let doc: NmgrDocument | undefined;
  const db: NmgrPersistence = { exclusive: fn => fn(), readDocument: async <T>() => structuredClone(doc) as T | undefined, writeDocument: async (_id, value) => { doc = structuredClone(value as NmgrDocument); } };
  const resources = new Map<string, any>();
  const remote = { request: async (path: string, method = "GET", body?: any): Promise<any> => {
    if (method === "PUT") { const value = { definition: body.definition, revision: body.expectedRevision + 1 }; resources.set(path, value); return structuredClone(value); }
    if (path === "/guardrails" && method === "POST") { const value = { id: crypto.randomUUID(), ...body, draftRevision: 1 }; resources.set(`/guardrails/${value.id}`, value); return structuredClone(value); }
    if (method === "PATCH") { const value = { ...resources.get(path), ...body, draftRevision: body.expectedDraftRevision + 1 }; resources.set(path, value); return structuredClone(value); }
    if (resources.has(path)) return structuredClone(resources.get(path));
    throw new Error("unexpected remote call");
  } };
  return { service: new NmgrService(db, "test"), remote, db };
}
async function command(f: ReturnType<typeof fixture>, actor: NmgrActor, input: Record<string, unknown>) {
  const snapshot = await f.service.snapshot(actor);
  return f.service.command(actor, { requestId: crypto.randomUUID(), expectedRevision: snapshot.revision, ...input }, f.remote);
}
describe("V2 authoritative workflow", () => {
  it("fills only missing scope fields on new writes and legacy reads", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft: { ...draft, location: "sg", attributes: { bu: "CBG", agent: "", data: "Personal" } } });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const entity = doc.state.entities[0]!;
    expect(entity).toMatchObject({ location: "SG", attributes: { bu: "CBG", agent: "ALL", data: "Personal" } });
    entity.location = "—";
    entity.attributes = { bu: "", agent: "Employee", data: "  " };
    await f.db.writeDocument("nmgr:test", doc);
    expect((await f.service.snapshot(user)).state.entities[0]).toMatchObject({
      unit: "ISS", location: "ALL", attributes: { bu: "ALL", agent: "Employee", data: "ALL" },
    });
  });
  it.each([
    [undefined, "results: expected array, received missing"],
    [null, "results: expected array, received null"],
    [[{ caseId: "case-1", passed: "private-response-text", reason: "secret-content" }], "results[0].passed: expected boolean, received string"],
  ])("reports safe evaluation schema details for %j", async (results, expected) => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const entity = doc.state.entities[0]!;
    entity.sourcePending = false; entity.status = "TEST READY";
    doc.bindings[`${draft.id}@1`] = { policyId: "remote-policy", revision: 2 };
    doc.jobs[draft.id] = { actor: tech.id, phase: "policy-poll", status: "pending", started: new Date().toISOString(), runId: "remote-run" };
    await f.db.writeDocument("nmgr:test", doc);
    f.remote.request = async () => ({ id: "remote-run", policyId: "remote-policy", revision: 2, status: "failed", results, failureReason: "Bearer private-token" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await command(f, tech, { type: "advance", id: draft.id });
      const snapshot = await f.service.snapshot(tech);
      const job = snapshot.jobs[draft.id]!;
      expect(job.status).toBe("uncertain");
      expect(job.message).toContain("nemo_response_schema_invalid");
      expect(job.message).toContain("policy-poll");
      expect(job.message).toContain(expected);
      expect(job.message).toContain("run status: failed");
      expect(job.message).toContain("Reference:");
      expect(snapshot.state.entities[0]!.runs).toHaveLength(0);
      const logged = JSON.parse(log.mock.calls[0]![0]);
      expect(logged.operation).toBe("job.policy-poll");
      expect(logged.message).toContain(expected);
      expect(logged.responseValidation.issues[0].path).toMatch(/^results/);
      expect(JSON.stringify([job, logged])).not.toMatch(/private-response-text|secret-content|private-token/);
    } finally { log.mockRestore(); }
  });
  it("does not require another unit's invisible mandatory Guardrail", async () => {
    const f = fixture(), rmg = { ...user, id: "rmg-author", unit: "RMG" };
    await command(f, user, { type: "create", draft: { ...draft, mandatory: true } });
    await command(f, rmg, { type: "create", draft: { ...draft, id: "rmg-control" } });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    for (const e of doc.state.entities) { e.deployed = 1; e.status = "DEPLOYED"; e.sourcePending = false; doc.bindings[`${e.id}@1`] = { policyId: e.id, publishedVersion: "r1", released: true, ruleIds: ["control"], rails: ["input"] }; }
    await f.db.writeDocument("nmgr:test", doc);
    await command(f, rmg, { type: "create", draft: { ...draft, kind: "Profile", id: "rmg-profile", refs: ["rmg-control"] } });
    await command(f, rmg, { type: "action", id: "rmg-profile", action: "request-evaluation" });
    const evaluated = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const profile = evaluated.state.entities.find(entity => entity.id === "rmg-profile")!;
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
    await command(f, rmg, { type: "action", id: "rmg-profile", action: "request" });
    expect((await f.service.snapshot(rmg)).state.entities.find(e => e.id === "rmg-profile")?.status).toBe("SIGNOFF REQUESTED");
    expect((await f.service.snapshot(user)).state.entities).toHaveLength(1);
  });
  it("treats a completed Guardrail provider report as eligible for sign-off even when cases failed", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    Object.assign(doc.state.entities[0]!, { sourcePending: false, status: "TEST PASSED", provider: "NeMo", configurationRevision: 2 });
    doc.bindings[`${draft.id}@1`] = { policyId: "remote-policy", revision: 2, validatedRunId: "failed-report" };
    doc.state.entities[0]!.runs = [{
      id: "failed-report", passed: false, version: 1, configurationRevision: 2, base: null, dataset: "Acceptance suite",
      start: "2026-12-25T00:00:00Z", end: "2026-12-25T00:00:01Z", cases: 1, tester: "IT Admin",
      evidence: { source: "NeMo", status: "failed", failureReason: "One or more cases did not match.",
        results: [{ caseId: "case-1", passed: false, expectedDecision: "block", actualDecision: "allow" }] },
    }];
    await f.db.writeDocument("nmgr:test", doc);
    const after = await f.service.snapshot(tech);
    expect(after.state.entities[0]!.effectiveStatus).toBe("TEST PASSED");
    await command(f, user, { type: "action", id: draft.id, action: "request" });
    expect((await f.service.snapshot(tech)).state.entities[0]!.status).toBe("SIGNOFF REQUESTED");
    await command(f, approver, { type: "action", id: draft.id, action: "approve" });
    expect((await f.service.snapshot(tech)).state.entities[0]!.status).toBe("SIGNED OFF");
  });
  it("does not complete a Guardrail when the provider report has no matching evidence", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    Object.assign(doc.state.entities[0]!, { sourcePending: false, status: "TEST READY", provider: "NeMo", configurationRevision: 2 });
    doc.bindings[`${draft.id}@1`] = { policyId: "remote-policy", revision: 2, validatedRunId: "missing-report" };
    await f.db.writeDocument("nmgr:test", doc);
    await expect(command(f, user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow();
    expect((await f.service.snapshot(tech)).state.entities[0]!.status).toBe("TEST READY");
  });
  it("keeps independent results visible without authorizing an untested provider draft", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const entity = doc.state.entities[0]!;
    entity.sourcePending = false;
    entity.status = "TEST READY";
    entity.provider = "NeMo";
    entity.configurationRevision = 2;
    await f.db.writeDocument("nmgr:test", doc);
    const snapshot = { schemaVersion: 1 as const, targetId: "target", targetVersion: 1, configRevision: "7:1",
      matched: 2, mismatches: 0, errors: 0, benchmarks: [{ name: "Original" }], datasets: [], bindings: [] };
    const result = await f.service.recordExternalEvaluation(tech, {
      snapshot, guardrail: draft.id, version: 1, configurationRevision: 2, runId: "evaluate-run-1",
      dataset: "Uploaded: cases.json", passed: true, status: "COMPLETED", cases: 2,
      results: [{ caseId: "case-1", passed: true }, { caseId: "case-2", passed: true }],
    });
    expect(result).toEqual({ recorded: true });
    snapshot.benchmarks[0]!.name = "Changed";
    const passed = await f.service.snapshot(tech);
    expect(passed.state.entities[0]?.runs[0]?.snapshot?.benchmarks[0]?.name).toBe("Original");
    expect(passed.state.entities[0]?.status).toBe("TEST READY");
    expect(passed.state.entities[0]?.runs[0]).toMatchObject({
      id: "evaluate-run-1", dataset: "Uploaded: cases.json", passed: true, cases: 2,
      tester: "IT Admin", evidence: { source: "Evaluate", status: "COMPLETED" },
    });
    expect((await f.service.snapshot(user)).state.entities[0]?.runs).toHaveLength(1);
    await expect(command(f, user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow();
    // Replaying the same terminal report must not create another run.
    await f.service.recordExternalEvaluation(tech, {
      guardrail: draft.id, version: 1, configurationRevision: 2, runId: "evaluate-run-1",
      dataset: "Uploaded: cases.json", passed: false, status: "COMPLETED", cases: 2, results: [],
    });
    expect((await f.service.snapshot(tech)).state.entities[0]?.runs).toHaveLength(1);
  });

  it.each(["empty", "duplicate", "contradiction", "unfinished", "pending", "older", "foreign id"] as const)(
    "does not replace a failed verdict with %s evidence", async scenario => {
      const f = fixture();
      await command(f, user, { type: "create", draft });
      const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
      const entity = doc.state.entities[0]!;
      Object.assign(entity, { sourcePending: false, status: "TEST READY", configurationRevision: 2 });
      await f.db.writeDocument("nmgr:test", doc);
      const input = { guardrail: draft.id, version: 1, configurationRevision: 2, runId: "newer", dataset: "suite",
        passed: false, status: "COMPLETED", cases: 1, results: [{ caseId: "a", passed: false }], startedAt: "2026-12-01T10:00:00Z" };
      expect(await f.service.recordExternalEvaluation(tech, input)).toEqual({ recorded: true });
      const saved = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
      if (scenario === "pending") saved.jobs[draft.id] = { actor: tech.id, phase: "policy-save", status: "pending", started: input.startedAt };
      if (scenario === "foreign id") saved.state.entities[0]!.runs[0]!.evidence!.source = "NeMo";
      await f.db.writeDocument("nmgr:test", saved);
      const results = scenario === "empty" ? [] : Array.from({ length: scenario === "duplicate" ? 2 : 1 },
        () => ({ caseId: "a", passed: scenario !== "contradiction" }));
      const outcome = await f.service.recordExternalEvaluation(tech, {
        ...input, runId: scenario === "foreign id" ? "newer" : "candidate", results, cases: results.length, passed: true,
        startedAt: scenario === "older" ? "2026-12-01T09:00:00Z" : "2026-12-01T11:00:00Z",
        status: scenario === "unfinished" ? "RUNNING" : "COMPLETED",
      });
      expect(outcome.recorded).toBe(false);
      expect(await f.db.readDocument("nmgr:test")).toEqual(saved);
    });

  it("does not record stale or non-Tech Evaluate evidence", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const entity = doc.state.entities[0]!;
    entity.sourcePending = false;
    entity.status = "TEST READY";
    entity.configurationRevision = 2;
    await f.db.writeDocument("nmgr:test", doc);
    const input = { guardrail: draft.id, version: 1, runId: "evaluate-run-2", dataset: "suite",
      passed: true, status: "COMPLETED", cases: 1, results: [{ caseId: "case-1", passed: true }] };
    expect(await f.service.recordExternalEvaluation(tech, { ...input, configurationRevision: 1 })).toEqual({ recorded: false, reason: "configuration_changed" });
    expect(await f.service.recordExternalEvaluation(user, { ...input, configurationRevision: 2 })).toEqual({ recorded: false, reason: "role" });
    expect((await f.service.snapshot(tech)).state.entities[0]?.status).toBe("TEST READY");
  });

  it("maps benign acceptance inputs to policy scenarios, not required matching rule tests", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await command(f, tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
    await command(f, tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    let sent: any;
    f.remote.request = async (_path, _method, body) => { sent = body; return { revision: body.expectedRevision + 1, definition: body.definition }; };
    await command(f, tech, { type: "advance", id: draft.id });
    expect(sent.definition.tests[1]).toMatchObject({ expected_decision: "allow", scope: "policy", kind: "scenario", covered_rule_ids: [] });
  });
  it("starts empty and rejects forged state and role escalation", async () => {
    const f = fixture();
    expect((await f.service.snapshot(user)).state.entities).toEqual([]);
    await expect(command(f, tech, { type: "create", draft })).rejects.toThrow(/User/);
    await expect(command(f, user, { type: "create", draft: { ...draft, status: "DEPLOYED" } })).rejects.toThrow();
    await command(f, user, { type: "create", draft });
    await expect(command(f, user, { type: "action", id: draft.id, action: "test-pass" })).rejects.toThrow();
    expect((await f.service.snapshot(user)).state.entities[0]?.status).toBe("DRAFT");
  });
  it("checks optimistic revisions, replay fingerprints and unit scope", async () => {
    const f = fixture(), input = { requestId: crypto.randomUUID(), expectedRevision: 0, type: "create", draft };
    await f.service.command(user, input, f.remote);
    await f.service.command(user, input, f.remote);
    expect((await f.service.snapshot(user)).state.entities).toHaveLength(1);
    await expect(f.service.command(user, { ...input, draft: { ...draft, name: "different" } }, f.remote)).rejects.toThrow(/key/);
    await expect(f.service.command(user, { ...input, requestId: crypto.randomUUID() }, f.remote)).rejects.toThrow(/ID is already used/);
    const other = { ...user, id: "other", unit: "RMG" };
    expect((await f.service.snapshot(other)).state.entities).toHaveLength(0);
    await expect(command(f, other, { type: "action", id: draft.id, action: "request" })).rejects.toThrow(/found/);
  });
  it("requires actual matching NeMo evidence before signoff and release", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await command(f, tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
    await expect(command(f, user, { type: "action", id: draft.id, action: "request" })).rejects.toThrow();
    await command(f, tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    const original = f.remote.request;
    f.remote.request = async (path, method, body) => path.endsWith("/definition") ? original(path, method, body) : { id: "real-run", policyId: "wrong-policy", revision: 1, status: "passed", results: [] };
    await command(f, tech, { type: "advance", id: draft.id });
    await command(f, tech, { type: "advance", id: draft.id });
    await command(f, tech, { type: "advance", id: draft.id });
    await expect(command(f, tech, { type: "advance", id: draft.id })).rejects.toThrow(/reconcile/);
    expect((await f.service.snapshot(user)).state.entities[0]?.status).not.toBe("TEST PASSED");
    await expect(command(f, approver, { type: "action", id: draft.id, action: "approve" })).rejects.toThrow();
  });
  it("reads per-case evidence when the provider run summary omits results", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await command(f, tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
    await command(f, tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    const original = f.remote.request;
    let policyId = "";
    const revisionOf = async () => (await original(`/policies/${policyId}/definition`)).revision;
    f.remote.request = async (path, method, body) => {
      if (path.endsWith("/definition")) return original(path, method, body);
      const start = path.match(/^\/policies\/([^/]+)\/definition\/test-runs$/);
      if (start) { policyId = start[1]!; return { id: "real-run", policyId, revision: await revisionOf(), status: "queued" }; }
      if (path === `/policies/${policyId}/definition/test-runs/real-run`) return { id: "real-run", policyId, revision: await revisionOf(), status: "passed" };
      if (path.startsWith("/test-runs/real-run/cases")) return { items: [{ caseId: "case-1", passed: true, actualDecision: "block" }, { caseId: "case-2", passed: true, actualDecision: "allow" }], nextCursor: null };
      throw new Error(`unexpected remote call ${method} ${path}`);
    };
    for (let step = 0; step < 4; step++) await command(f, tech, { type: "advance", id: draft.id });
    const entity = (await f.service.snapshot(user)).state.entities[0]!;
    expect(entity.status).toBe("TEST PASSED");
    expect(entity.runs[0]?.passed).toBe(true);
    expect(entity.runs[0]?.cases).toBe(2);
  });
  it("completes a Guardrail with failed native cases and keeps that receipt after a supplemental Evaluate result", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await command(f, tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
    await command(f, tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }] });
    const original = f.remote.request;
    let policyId = "";
    const revisionOf = async () => (await original(`/policies/${policyId}/definition`)).revision;
    f.remote.request = async (path, method, body) => {
      if (path.endsWith("/definition")) return original(path, method, body);
      const start = path.match(/^\/policies\/([^/]+)\/definition\/test-runs$/);
      if (start) { policyId = start[1]!; return { id: "failed-run", policyId, revision: await revisionOf(), status: "queued" }; }
      if (path === `/policies/${policyId}/definition/test-runs/failed-run`) return { id: "failed-run", policyId, revision: await revisionOf(), status: "failed" };
      if (path.startsWith("/test-runs/failed-run/cases")) return { items: [
        { caseId: "case-1", passed: true, actualDecision: "block" },
        { caseId: "case-2", passed: false, actualDecision: "block" },
      ], nextCursor: null };
      throw new Error(`unexpected remote call ${method} ${path}`);
    };
    for (let step = 0; step < 4; step++) await command(f, tech, { type: "advance", id: draft.id });
    let entity = (await f.service.snapshot(tech)).state.entities[0]!;
    expect(entity.status).toBe("TEST PASSED");
    expect(entity.runs[0]?.passed).toBe(false);
    expect(entity.runs[0]?.cases).toBe(2);
    expect((await f.service.snapshot(tech)).state.entities[0]!.effectiveStatus).toBe("TEST PASSED");
    expect((await f.db.readDocument<NmgrDocument>("nmgr:test"))!.bindings[`${draft.id}@1`]?.validatedRunId).toBe("failed-run");
    const supplemental = await f.service.recordExternalEvaluation(tech, {
      guardrail: draft.id, version: 1, configurationRevision: entity.configurationRevision!, runId: "evaluate-after", dataset: "UAT suite",
      passed: true, status: "COMPLETED", cases: 1, results: [{ caseId: "s1", passed: true }],
      startedAt: new Date(Date.now() + 1000).toISOString(), endedAt: new Date(Date.now() + 1001).toISOString(),
    });
    expect(supplemental.recorded).toBe(true);
    entity = (await f.service.snapshot(tech)).state.entities[0]!;
    expect(entity.status).toBe("TEST PASSED");
    expect(entity.effectiveStatus).toBe("TEST PASSED");
    expect(entity.runs[0]?.evidence?.source).toBe("Evaluate");
    await command(f, user, { type: "action", id: draft.id, action: "request" });
    expect((await f.service.snapshot(tech)).state.entities[0]!.status).toBe("SIGNOFF REQUESTED");
  });
  it("does not automatically replay an uncertain remote write", async () => {
    const f = fixture(); let writes = 0;
    await command(f, user, { type: "create", draft });
    await command(f, tech, { type: "action", id: draft.id, action: "implement", provider: "NeMo", config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
    await command(f, tech, { type: "evaluate", id: draft.id, dataset: "acceptance", cases: [{ input: "secret", expected: "block", phase: "input" }] });
    f.remote.request = async () => { writes++; throw new Error("connection lost"); };
    await command(f, tech, { type: "advance", id: draft.id });
    await expect(command(f, tech, { type: "advance", id: draft.id })).rejects.toThrow(/uncertain/);
    expect(writes).toBe(1);
  });
});

describe("Cancel and Decommission lifecycle API", () => {
  it("archives a failed draft without resuming its failed backend job", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    doc.jobs[draft.id] = { purpose: "draft-sync", phase: "sync-policy-save", status: "failed", actor: tech.id, started: new Date().toISOString() };
    await f.db.writeDocument("nmgr:test", doc);
    const saved = await command(f, user, { type: "action", id: draft.id, action: "cancel" });
    expect(saved.state.entities[0]?.status).toBe("CANCELED");
    expect(saved.jobs[draft.id]?.canResume).toBe(false);
    await expect(command(f, tech, { type: "reconcile", id: draft.id })).rejects.toThrow(/Archived records/);
  });

  it.each(["pending", "uncertain", "inflight"] as const)("blocks cancellation for a %s backend operation", async status => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    doc.jobs[draft.id] = { purpose: "draft-sync", phase: "sync-policy-save", status: status === "inflight" ? "failed" : status,
      inflight: status === "inflight", actor: tech.id, started: new Date().toISOString() };
    await f.db.writeDocument("nmgr:test", doc);
    await expect(command(f, user, { type: "action", id: draft.id, action: "cancel" })).rejects.toThrow(/pending backend operation/);
  });
  it("cancels an unsigned local request as User and keeps a terminal audit record", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await expect(command(f, tech, { type: "action", id: draft.id, action: "cancel" })).rejects.toThrow(/Control Unit User/);
    await expect(command(f, user, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/Control Unit Approver/);
    await expect(command(f, { ...user, id: "other-user" }, { type: "action", id: draft.id, action: "cancel" })).rejects.toThrow(/original author/);
    const cancelled = await command(f, user, { type: "action", id: draft.id, action: "cancel", reason: "duplicate request" });
    expect(cancelled.state.entities.find(e => e.id === draft.id)?.status).toBe("CANCELED");
    expect(cancelled.state.audit.some(a => a.action === "cancel: duplicate request")).toBe(true);
    await expect(command(f, approver, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/already canceled/);
    await expect(command(f, user, { type: "action", id: draft.id, action: "cancel" })).rejects.toThrow(/already canceled/);
  });
  it("decommissions only after sign-off and only through the approver", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    await expect(command(f, approver, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/only available after sign-off/);
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    Object.assign(doc.state.entities[0]!, { status: "SIGNED OFF", deployed: 1, sourcePending: false, provider: "NeMo" });
    await f.db.writeDocument("nmgr:test", doc);
    await expect(command(f, user, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/Control Unit Approver/);
    const retired = await command(f, approver, { type: "action", id: draft.id, action: "decommission", reason: "retired" });
    expect(retired.state.entities.find(e => e.id === draft.id)?.status).toBe("DECOMMISSIONED");
    expect(retired.state.audit.some(a => a.action === "decommission: retired")).toBe(true);
    await expect(command(f, approver, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/already canceled|already decommissioned/);
  });
  it("refuses to decommission a Guardrail still referenced by an active Profile", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    const guard = doc.state.entities[0]!;
    Object.assign(guard, { status: "DEPLOYED", deployed: 1, sourcePending: false, provider: "NeMo" });
    doc.state.entities.push({ ...guard, id: "profile-one", kind: "Profile", refs: [draft.id], deployedRefs: [draft.id], deployed: 1, status: "DEPLOYED" });
    await f.db.writeDocument("nmgr:test", doc);
    await expect(command(f, approver, { type: "action", id: draft.id, action: "decommission" })).rejects.toThrow(/still referenced by active Profile/);
  });
  it("rejects Cancel on an imported provider record", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const doc = (await f.db.readDocument<NmgrDocument>("nmgr:test"))!;
    doc.state.entities[0]!.imported = { remoteId: draft.id, available: true, checkedAt: new Date().toISOString(), policyBindings: [] };
    await f.db.writeDocument("nmgr:test", doc);
    await expect(command(f, user, { type: "action", id: draft.id, action: "cancel" })).rejects.toThrow(/managed in NeMo/);
  });
});
describe("sign-off approver selection", () => {
  it("stores the approver chosen at creation", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft: { ...draft, approver: "Feng ZONG" } });
    const snapshot = await f.service.snapshot(user);
    expect(snapshot.state.entities[0]!.approver).toBe("Feng ZONG");
  });
  it("falls back to the Control Unit Approver label when no approver is supplied", async () => {
    const f = fixture();
    await command(f, user, { type: "create", draft });
    const snapshot = await f.service.snapshot(user);
    expect(snapshot.state.entities[0]!.approver).toBe("Control Unit Approver");
  });
});

it("verifies NeMo creation and current revision, protects against a switched connection and allows same-name recreation", async () => {
  const f = fixture();
  const id = draft.id;
  const remote = Object.assign(f.remote, { sourceId: "test-nemo" });
  const original = remote.request;
  const deletes: string[] = [];
  const policy = "mp-test-" + id + "-v1";
  remote.request = async (path, method = "GET", body) => {
    if (method === "DELETE") { deletes.push(path); return null; }
    if (deletes.length && path === "/policies/" + policy + "/definition") {
      const error = new DeploymentError("nemo", "nemo_http_404", "not found", [], 404);
      error.upstream = { httpStatus: 404, contentType: "application/json", code: "not_found", message: "Policy definition " + policy + " was not found." };
      throw error;
    }
    const data = await original(path, method, body);
    return { ...data, id: data.definition?.metadata.id, published_version: null };
  };
  await command(f, user, { type: "create", draft });
  await command(f, tech, { type: "action", id, action: "implement", provider: "NeMo",
    config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } });
  const archived = await command(f, user, { type: "action", id, action: "cancel" });
  expect(archived.state.entities[0]!.cleanup).toMatchObject({ nemo: 1, unverified: false });
  expect(deletes).toEqual([]);
  const purge = { type: "purge", ids: [id], deleteUpstream: true };
  remote.sourceId = "another-nemo";
  await expect(command(f, user, purge)).rejects.toThrow(/original NeMo/);
  expect(deletes).toEqual([]);
  remote.sourceId = "test-nemo";
  const cleared = await command(f, user, purge);
  expect(cleared.state.entities).toEqual([]);
  expect(deletes).toEqual(["/policies/" + policy]);
  await expect(command(f, user, { type: "create", draft })).rejects.toThrow(/ID/);
  const recreated = await command(f, user, { type: "create", draft: { ...draft, id: "new-control" } });
  expect(recreated.state.entities[0]).toMatchObject({ id: "new-control", name: draft.name });
});
