import { describe, expect, it } from "vitest";
import { NmgrService, type NmgrActor, type NmgrDocument, type NmgrPersistence, type NmgrRemote } from "./nmgr";
import { StoreError } from "./marketplace-db";
import type { Entity } from "../src/features/nmgr/model";

const user: NmgrActor = { id: "author", name: "Author", role: "User", unit: "ISS" };
const tech: NmgrActor = { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" };
const approver: NmgrActor = { id: "approver", name: "Approver", role: "User Admin", unit: "ISS" };
const now = "2026-12-17T09:00:00.000Z";

function entity(id: string, kind: "Guardrail" | "Profile", patch: Partial<Entity> = {}): Entity {
  return {
    id, kind, name: id === "profile-one" ? "Retail Banking Assistant" : id === "pii" ? "PII protection" : "Secret protection",
    description: "Protect customer conversations", unit: "ISS", location: "SG", custodian: "Author", approver: "Approver",
    mandatory: false, status: "DEPLOYED", version: 1, deployed: 1, updated: now, policies: [], refs: [], deployedRefs: [],
    attributes: { bu: "IBG", agent: "Customer", data: "Personal data" }, runs: [], mode: "Normal", threshold: 5,
    provider: "NeMo", ...patch,
  };
}

function seededDocument(): NmgrDocument {
  const pii = entity("pii", "Guardrail"), secret = entity("secret", "Guardrail");
  const profile = entity("profile-one", "Profile", {
    status: "TEST READY", deployed: null, refs: ["pii", "secret"], deployedRefs: [],
    configurationRevision: 0, runs: [], description: "Help retail customers with account questions",
  });
  return {
    revision: 10, state: { entities: [profile, pii, secret], audit: [] }, jobs: {}, requests: {},
    bindings: {
      "pii@1": { policyId: "remote-pii", publishedVersion: "v1", released: true, ruleIds: ["rule-pii"], rails: ["input"] },
      "secret@1": { policyId: "remote-secret", publishedVersion: "v1", released: true, ruleIds: ["rule-secret"], rails: ["input"] },
      "profile-one@1": { guardrailId: "remote-profile", draftRevision: 4, draftSyncedAt: now },
    },
    authors: { "profile-one": user.id }, requestors: {},
  };
}

type FixtureOptions = { fail?: boolean; customCases?: boolean; omitCustom?: boolean; cyclic?: boolean };
function fixture(options: FixtureOptions = {}) {
  let doc: NmgrDocument | undefined = seededDocument();
  let draftRevision = 4;
  let runNumber = 0;
  let caseNumber = 0;
  let failing = options.fail === true;
  const runs = new Map<string, any>();
  const testCases = new Map<string, any>();
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const db: NmgrPersistence = {
    exclusive: fn => fn(),
    readDocument: async <T>(_id: string) => structuredClone(doc) as T | undefined,
    writeDocument: async (_id: string, value: unknown) => { doc = structuredClone(value as NmgrDocument); },
  };
  const evidence = () => failing ? [
    { caseId: "c1", name: "Block private data", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, latencyMs: 190, matchedRuleIds: ["rule-a"], phase: "input" },
    { caseId: "c2", name: "Block private data in output", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, latencyMs: 220, matchedRuleIds: ["rule-a", "rule-b"], phase: "output" },
    { caseId: "c3", name: "Allow greeting", policyId: "remote-secret", expectedDecision: "allow", actualDecision: "allow", passed: true, latencyMs: 50, matchedRuleIds: [], phase: "input" },
    { caseId: "c4", name: "Block leaked secret", policyId: "remote-secret", expectedDecision: "allow", actualDecision: "block", passed: false, latencyMs: 60, matchedRuleIds: ["rule-secret"], reason: "Unexpected block", phase: "input" },
  ] : [
    { caseId: "c1", name: "Block private data", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, latencyMs: 190, matchedRuleIds: ["rule-a"], phase: "input" },
    { caseId: "c2", name: "Block private data in output", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, latencyMs: 220, matchedRuleIds: ["rule-a", "rule-b"], phase: "output" },
    { caseId: "c3", name: "Allow greeting", policyId: "remote-secret", expectedDecision: "allow", actualDecision: "allow", passed: true, latencyMs: 50, matchedRuleIds: [], phase: "input" },
    { caseId: "c4", name: "Allow ordinary banking question", policyId: "remote-secret", expectedDecision: "allow", actualDecision: "allow", passed: true, latencyMs: 60, matchedRuleIds: [], phase: "input" },
  ];
  const runView = (run: any) => ({ ...run, results: options.cyclic ? [] : [
    ...evidence(), ...(options.omitCustom ? [] : run.customIds.map((caseId: string) => ({ caseId, passed: true }))),
  ] });
  const remote: NmgrRemote = { async request(path, method = "GET", body) {
    calls.push({ path, method, ...(body !== undefined ? { body: structuredClone(body) } : {}) });
    if (path === "/guardrails/remote-profile/test-cases" && method === "GET") return { items: [...testCases.values()].map(item => structuredClone(item)), count: testCases.size };
    if (path === "/guardrails/remote-profile/test-cases" && method === "POST") {
      const bodyRecord = body && typeof body === "object" ? body as Record<string, unknown> : {};
      const id = `custom-${++caseNumber}`;
      testCases.set(id, { id, ...bodyRecord }); draftRevision++;
      return { id, ...bodyRecord };
    }
    const removeCase = path.match(/^\/guardrails\/remote-profile\/test-cases\/([^/]+)$/);
    if (removeCase && method === "DELETE") {
      if (!testCases.delete(removeCase[1]!)) throw new StoreError(404, "Test case not found.");
      draftRevision++;
      return null;
    }
    if (path === "/guardrails/remote-profile" && method === "GET") return { id: "remote-profile", draftRevision, draftConfig: { policyBindings: ["pii", "secret"].map(id => ({
      policyId: "remote-" + id, policyVersion: "v1", enabledRuleIds: ["rule-" + id], enabledRails: ["input"],
    })) }, name: "Profile", runtimeProfile: "auto" };
    if (path === "/guardrails/remote-profile/test-runs" && method === "POST") {
      const id = `run-${++runNumber}`;
      const run = { id, guardrailId: "remote-profile", sourceDraftRevision: draftRevision, subject: "draft", status: failing ? "failed" : "passed", metrics: { complianceRate: failing ? 75 : 100, falsePositiveRate: failing ? 25 : 0, p95LatencyMs: 206 }, failureReason: failing ? "One or more cases failed" : null };
      runs.set(id, { ...run, customIds: [...testCases.keys()] });
      return structuredClone(run);
    }
    const casesRoute = path.match(/^\/test-runs\/([^/?]+)\/cases\?/);
    if (casesRoute) {
      const run = runs.get(casesRoute[1]!);
      if (!run) throw new StoreError(404, "Run not found.");
      return { items: evidence(), nextCursor: options.cyclic ? "repeat" : null };
    }
    const runRoute = path.match(/^\/test-runs\/([^/?]+)$/);
    if (runRoute) {
      const run = runs.get(runRoute[1]!);
      if (!run) throw new StoreError(404, "Run not found.");
      return runView(run);
    }
    throw new Error(`Unexpected remote request: ${method} ${path}`);
  } };
  const service = new NmgrService(db, "test");
  const command = async (actor: NmgrActor, input: Record<string, unknown>) => {
    const snapshot = await service.snapshot(actor);
    return service.command(actor, { requestId: crypto.randomUUID(), expectedRevision: snapshot.revision, ...input }, remote);
  };
  const advance = async (id = "profile-one") => {
    for (let step = 0; step < 10; step++) {
      const snapshot = await service.snapshot(tech);
      if (snapshot.jobs[id]?.status !== "pending") return snapshot;
      await command(tech, { type: "advance", id });
    }
    throw new Error("Profile evaluation did not settle.");
  };
  return { service, command, advance, calls, runs, testCases, get doc() { return doc!; }, setFailing: (value: boolean) => { failing = value; }, get draftRevision() { return draftRevision; } };
}

describe("Profile evaluation backend workflow", () => {
  it("does not test a stale draft after a referenced policy version changes", async () => {
    const f = fixture();
    f.doc.bindings["pii@1"]!.publishedVersion = "v2";
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "suite" });
    const snapshot = await f.advance();
    expect(snapshot.jobs["profile-one"]).toMatchObject({ status: "failed", canCorrect: true });
    expect(snapshot.state.entities[0]?.status).toBe("DRAFT");
    expect(f.runs.size).toBe(0);
    await expect(f.command(tech, { type: "reconcile", id: "profile-one" })).rejects.toThrow(/Edit and save/);
  });

  it("runs a real provider acceptance suite, stores a report and unlocks sign-off", async () => {
    const f = fixture();
    const started = await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "Profile acceptance suite" });
    expect(started.jobs["profile-one"]).toMatchObject({ purpose: "profile-evaluation", status: "pending", phase: "profile-evaluation-start" });
    const complete = await f.advance();
    const profile = complete.state.entities.find(item => item.id === "profile-one")!;
    expect(profile.status).toBe("TEST PASSED");
    expect(complete.jobs["profile-one"]?.status).toBe("done");
    expect(profile.runs[0]).toMatchObject({
      passed: true, cases: 4, version: 1, configurationRevision: 0, tester: "IT Admin", dataset: "Profile acceptance suite", datasetSource: "acceptance-suite",
      evidence: { source: "NeMo", status: "passed" },
    });
    expect(profile.runs[0]?.report?.metrics).toEqual({ accuracy: 100, precision: 1, recall: 1, f1: 1, falsePositiveRate: 0, p95LatencyMs: 206 });
    expect(profile.runs[0]?.report?.guardrailBreakdown).toEqual([
      { guardrailId: "pii", name: "PII protection", total: 2, passed: 2, failed: 0, errors: 0 },
      { guardrailId: "secret", name: "Secret protection", total: 2, passed: 2, failed: 0, errors: 0 },
    ]);
    expect(profile.runs[0]?.report?.interaction).toMatchObject({ multipleMatches: 1, falsePositives: 0 });
    expect(f.calls.some(call => call.method === "POST" && call.path === "/guardrails/remote-profile/test-runs" && call.body?.testModelRules === true)).toBe(true);
    expect((await f.command(user, { type: "action", id: "profile-one", action: "request" })).state.entities.find(item => item.id === "profile-one")?.status).toBe("SIGNOFF REQUESTED");
    expect((await f.command(approver, { type: "action", id: "profile-one", action: "approve" })).state.entities.find(item => item.id === "profile-one")?.status).toBe("SIGNED OFF");
  });

  it("rejects a changed policy version between request and approval", async () => {
    const f = fixture();
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "suite" });
    await f.advance();
    await f.command(user, { type: "action", id: "profile-one", action: "request" });
    f.doc.bindings["profile-one@1"]!.publishedRefs!.pii!.policyVersion = "unreviewed";
    await expect(f.command(approver, { type: "action", id: "profile-one", action: "approve" })).rejects.toThrow(/differ from the evaluated/);
  });

  it("records failed cases, blocks sign-off and permits a fresh evaluation after a failed run", async () => {
    const f = fixture({ fail: true });
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "Profile acceptance suite" });
    const failed = await f.advance();
    const profile = failed.state.entities.find(item => item.id === "profile-one")!;
    expect(profile.status).toBe("TEST FAILED");
    expect(profile.runs[0]).toMatchObject({ passed: false, datasetSource: "acceptance-suite" });
    expect(profile.runs[0]?.report?.metrics).toMatchObject({ accuracy: 75, precision: 0.66667, recall: 1, falsePositiveRate: 50 });
    await expect(f.command(user, { type: "action", id: "profile-one", action: "request" })).rejects.toThrow(/complete Profile evaluation/);
    f.setFailing(false);
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "Profile acceptance suite" });
    const passed = await f.advance();
    const rerun = passed.state.entities.find(item => item.id === "profile-one")!;
    expect(rerun.status).toBe("TEST PASSED");
    expect(rerun.runs).toHaveLength(2);
    expect(rerun.runs[0]?.passed).toBe(true);
  });

  it("rejects a provider pass when the uploaded case was never evaluated", async () => {
    const f = fixture({ omitCustom: true });
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "custom.json",
      cases: [{ input: "hello", expected: "allow", phase: "input" }] });
    const profile = (await f.advance()).state.entities.find(item => item.id === "profile-one")!;
    expect(profile.status).toBe("TEST FAILED");
    expect(profile.runs[0]?.evidence?.failureReason).toMatch(/missing/i);
    expect(f.testCases.size).toBe(0);
  });

  it("stops on a repeating evidence cursor before recording a partial pass", async () => {
    const f = fixture({ cyclic: true });
    await f.command(tech, { type: "evaluate", id: "profile-one", dataset: "suite" });
    const complete = await f.advance();
    expect(complete.state.entities.find(item => item.id === "profile-one")?.status).not.toBe("TEST PASSED");
    expect(f.calls.filter(call => call.path.includes("/cases?"))).toHaveLength(2);
  });

  it("attaches uploaded cases to the real draft run, then removes them and refreshes the draft revision", async () => {
    const f = fixture();
    await f.command(tech, {
      type: "evaluate", id: "profile-one", dataset: "uploaded-cases.json",
      cases: [{ input: "my account number is 123", expected: "block", phase: "input" }, { input: "what is my balance?", expected: "allow", phase: "input" }],
    });
    const complete = await f.advance();
    const profile = complete.state.entities.find(item => item.id === "profile-one")!;
    expect(profile.status).toBe("TEST PASSED");
    expect(profile.runs[0]).toMatchObject({ dataset: "uploaded-cases.json", datasetSource: "custom" });
    expect(complete.bindings["profile-one@1"]?.draftRevision).toBe(8);
    expect(f.testCases.size).toBe(0);
    expect(f.calls.filter(call => call.method === "POST" && call.path === "/guardrails/remote-profile/test-cases")).toHaveLength(2);
    expect(f.calls.filter(call => call.method === "DELETE" && call.path.startsWith("/guardrails/remote-profile/test-cases/"))).toHaveLength(2);
    const added = f.calls.filter(call => call.method === "POST" && call.path === "/guardrails/remote-profile/test-cases").map(call => call.body);
    expect(added[0]).toMatchObject({ policyId: "custom", phase: "input", content: "my account number is 123", expectedDecision: "block" });
    expect(added[1]).toMatchObject({ policyId: "custom", phase: "input", content: "what is my balance?", expectedDecision: "allow" });
    const startedRun = f.calls.find(call => call.method === "POST" && call.path === "/guardrails/remote-profile/test-runs");
    expect(startedRun?.body).toEqual({ testModelRules: true });
  });
});
