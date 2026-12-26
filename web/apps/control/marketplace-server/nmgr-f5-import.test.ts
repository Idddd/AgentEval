import { catalogStatus } from "../src/features/nmgr/status-label";
import { expect, it, vi } from "vitest";
import { NmgrService, type NmgrDocument, type NmgrActor } from "./nmgr";
import { assertOpenApiSchema } from "./test-utils/openapi";
import { DeploymentError } from "./diagnostics";
import { candidateManifest, type Candidate } from "./evaluation-candidate";
import { indexBindings } from "./nmgr-created-resources";
import { purgeBackup } from "./nmgr-trash";

const actor: NmgrActor = { id: "user", name: "User", role: "User", unit: "ISS" };
const scannerId = "11111111-1111-4111-8111-111111111111";
const versionId = "22222222-2222-4222-8222-222222222222";
const olderId = "33333333-3333-4333-8333-333333333333";
const projectId = "44444444-4444-4444-8444-444444444444";
function fixture() {
  let saved: NmgrDocument | undefined;
  const db = { exclusive: <T>(fn: () => Promise<T>) => fn(), readDocument: async <T>() => structuredClone(saved) as T | undefined, writeDocument: async (_: string, value: unknown) => { saved = structuredClone(value as NmgrDocument); } };
  const responses: Record<string, any> = {
    "/scanners?limit=100": { scanners: [{ id: scannerId }], next: "opaque+/=" },
    "/scanners?limit=100&cursor=opaque%2B%2F%3D": { scanners: [], next: null },
    [`/scanners/${scannerId}`]: { scanner: { id: scannerId, name: "Real Scanner", direction: "request", versionMeta: { id: versionId, name: "v2", published: true } } },
    [`/scanners/${scannerId}/versions`]: { versions: [{ id: versionId, name: "v2", published: true }, { id: olderId, name: "v1", published: true }] },
    "/projects?limit=100": { projects: [{ id: projectId }], next: null },
    [`/projects/${projectId}`]: { project: { id: projectId, name: "Real Project", deploymentStatus: "draft", config: { scanners: [{ id: scannerId, version: olderId, direction: "response", enabled: false, blocking: false, mode: "monitor", force: false }, { id: "unavailable-scanner", version: "latest", direction: "both", enabled: true }], packages: [{ id: "package-a", version: "latest" }], providers: [{ apiKey: "NEVER_PERSIST" }] } } },
    "/scanner-packages?limit=100": { packages: [], next: null },
  };
  const remote = { sourceId: "source-a", adminIds: [], request: vi.fn(async (path: string) => { if (!responses[path] && path.startsWith("/ui/scanners?")) return { items: [] };
    if (!responses[path] && path.startsWith("/scanner-packages/")) throw new DeploymentError("f5", "f5_http_404", "Missing package", undefined, 404);
    if (!responses[path]) throw Error("Unexpected path"); return structuredClone(responses[path]); }) };
  return { db, remote, responses, service: new NmgrService(db, "test", remote) };
}
async function passManagedProfile(f: ReturnType<typeof fixture>, id: string) {
  const doc = (await f.db.readDocument<NmgrDocument>())!;
  const profile = doc.state.entities.find(entity => entity.id === id)!;
  profile.status = "TEST PASSED";
  doc.creations = { [id]: [{ provider: "F5", kind: "Profile", sourceId: profile.sourceInstanceId!,
    id: "evaluation-project", friendlyId: "mp-" + id + "-v1", name: profile.name }] };
  doc.bindings[id + "@1"] = { validatedRunId: "f5-profile-eval", f5: { sourceId: profile.sourceInstanceId!, projectId: "evaluation-project",
    evaluationProjectId: "evaluation-project", projectPurpose: "EVALUATION" },
    evaluatedRefs: { [profile.refs[0]!]: { policyId: scannerId, policyVersion: versionId, enabledRuleIds: [], enabledRails: [],
      f5: { id: scannerId, version: versionId, direction: "request", enabled: true, blocking: true, mode: "block" } } } };
  profile.runs = [{ id: "f5-profile-eval", version: profile.version, configurationRevision: profile.configurationRevision ?? 0, base: null, dataset: "f5-cases.json",
    datasetSource: "custom", passed: true, start: "2026-12-17T09:00:00Z", end: "2026-12-17T09:01:00Z", cases: 1, tester: "IT Admin",
    evidence: { source: "F5", status: "passed", results: [{ caseId: "case-1", passed: true, expectedDecision: "block", actualDecision: "block" }], failureReason: null },
    report: { metrics: { accuracy: 100, precision: 1, recall: 1, f1: 1, falsePositiveRate: 0, p95LatencyMs: null }, guardrailBreakdown: [], interaction: { multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: 0 } } }];
  await f.db.writeDocument("", doc);
}
it("imports every page, exact versions and disabled/unresolved Project bindings without credentials or invented releases", async () => {
  const f = fixture(); const view = await f.service.importF5Resources(actor);
  assertOpenApiSchema("Workspace", view);
  const scanner = view.state.entities.find(e => e.kind === "Guardrail")!;
  const project = view.state.entities.find(e => e.kind === "Profile")!;
  expect(scanner.imported).toMatchObject({ available: true, publishedVersion: versionId, bindable: true, f5: { currentVersionId: versionId, versions: [{ id: versionId }, { id: olderId }] } });
  expect(project.imported?.f5?.scannerBindings).toEqual(f.responses[`/projects/${projectId}`].project.config.scanners);
  expect(project.refs).toEqual([]); expect(project.deployed).toBeNull();
  expect(project.imported?.f5?.deploymentStatus).toBe("draft");
  expect(project).toMatchObject({ effectiveStatus: "DRAFT", status: "DRAFT", deployed: null });
  expect(JSON.stringify(await f.db.readDocument())).not.toContain("NEVER_PERSIST");
  expect((await f.service.importF5Resources(actor)).state.entities.map(e => e.id)).toEqual(view.state.entities.map(e => e.id));
  expect(f.remote.request.mock.calls.every(call => call.length === 1)).toBe(true);
  await expect(f.service.command(actor, { type: "action", action: "request", id: project.id, expectedRevision: (await f.service.snapshot(actor)).revision, requestId: crypto.randomUUID() }, { request: vi.fn() })).rejects.toThrow(/managed in F5/);
});
it("imports F5 package members as individual Guardrails", async () => {
  const f = fixture();
  const packageId = "55555555-5555-4555-8555-555555555555";
  f.responses["/scanner-packages?limit=100"] = { packages: [{ id: packageId }], next: null };
  f.responses[`/scanner-packages/${packageId}`] = {
    package: { id: packageId, name: "F5 Recommended Pack", direction: "both", scannerIds: [scannerId],
      scannerCounts: { request: 1, response: 1 }, source: { type: "vendor" }, vendored: true },
    scanners: [{ id: scannerId, name: "Packaged Prompt Injection", description: "Member guardrail", direction: "both",
      config: { type: "genai", input: "private" }, versionMeta: { id: versionId, name: "v2", published: true } }],
  };
  const view = await f.service.importF5Resources(actor);
  const guardrails = view.state.entities.filter(e => e.kind === "Guardrail");
  expect(guardrails).toHaveLength(1);
  const pkg = guardrails[0]!;
  expect(pkg).toMatchObject({ name: "Packaged Prompt Injection", provider: "F5", imported: { bindable: false, remoteId: scannerId, f5: { packageId, configType: "genai" } } });
  expect(JSON.stringify(view)).not.toContain("private");
  expect(Object.values(view.bindings).some(binding => binding.f5?.packageId === packageId)).toBe(true);
  expect(view.state.entities.find(e => e.kind === "Guardrail" && e.imported?.remoteId === scannerId)).toBe(pkg);
  assertOpenApiSchema("Workspace", view);
  expect((await f.service.importF5Resources(actor)).state.entities.map(e => e.id)).toEqual(view.state.entities.map(e => e.id));
});
it("imports F5 items, resolves Project names by ID, and joins package members to the Project Scanner inventory", async () => {
  const f = fixture();
  const packageId = "example-package";
  const missingMember = "example-unresolved-scanner";
  f.responses["/scanner-packages?limit=100"] = {
    items: [{ id: packageId, name: "Default F5 protection", scannerIds: [scannerId, missingMember], vendored: true }],
    rollouts: { accepted: { [scannerId]: "2026-05-v2", [missingMember]: "2026-05-v1" } },
  };
  f.responses["/projects?limit=100"] = { items: [{ id: projectId, name: "Customer service project" }] };
  f.responses[`/projects/${projectId}`] = {
    project: { id: projectId, name: projectId, updatedAt: "2026-12-16T10:30:00Z", config: { scanners: [{ id: scannerId, version: versionId }] } },
    projectScanners: { scanners: {
      [scannerId]: { id: scannerId, packageId, name: "Custom protection", direction: "request",
        config: { type: "custom", input: "DO_NOT_KEEP_RAW_POLICY" },
        versionMeta: { id: versionId, name: "2026-05-v2", published: true } },
    } },
  };
  const view = await f.service.importF5Resources(actor);
  const pkg = view.state.entities.find(e => e.kind === "Guardrail")!;
  const profile = view.state.entities.find(e => e.kind === "Profile")!;
  expect(view.state.entities).toHaveLength(2);
  expect(profile).toMatchObject({ name: "Customer service project", refs: [pkg.id], imported: { f5: { modifiedAt: "2026-12-16T10:30:00Z" } } });
  expect(pkg.name).toBe("Custom protection");
  expect(pkg.imported?.f5?.packageId).toBe(packageId);
  expect(JSON.stringify(await f.db.readDocument())).not.toContain("DO_NOT_KEEP_RAW_POLICY");
  assertOpenApiSchema("Workspace", view);
});

it("replays the F5 console package and five projects across two pages", async () => {
  const f = fixture();
  const names = ["test-guardrail-project", "dbs-customer-service-api", "lite-llm-test", "test-prompt-injection", "dbs-custom-test"];
  const projects = names.map(name => ({ id: crypto.randomUUID(), name }));
  const packageId = crypto.randomUUID();
  const scannerIds = Array.from({ length: 4 }, () => crypto.randomUUID());
  const scanners = Object.fromEntries(scannerIds.map((id, index) => [id, {
    id, packageId, name: index ? `Mock member ${index}` : "Prompt injection guardrail",
    source: { type: "internal" }, direction: "request", vendored: true, published: true,
    config: { type: "custom", input: "redacted" }, availability: { global: true, projectIds: [] },
    versionMeta: { id: crypto.randomUUID(), name: "2026-05-v2", published: true },
  }]));
  f.responses["/scanners?limit=100"] = { projectScanners: { scanners } };
  f.responses["/scanner-packages?limit=100"] = {
    items: [{ id: packageId, name: "Prompt injection package", vendored: true, scannerIds, scannerCounts: { custom: 4 } }],
    rollouts: { accepted: Object.fromEntries(scannerIds.map(id => [id, "2026-05-v2"])) },
  };
  f.responses["/projects?limit=100"] = { projects: projects.slice(0, 2), next: "more" };
  f.responses["/projects?limit=100&cursor=more"] = { projects: projects.slice(2) };
  for (const { id } of projects) {
    f.responses[`/projects/${id}`] = { project: { id, name: `mp-${id}`, config: { scanners: [], packages: [{ id: packageId }] } } };
  }
  await f.service.importF5Resources(actor);
  const { state } = await f.service.importF5Resources(actor);
  const profiles = state.entities.filter(e => e.kind === "Profile");
  expect(profiles.map(e => ({ id: e.imported?.remoteId, name: e.name }))).toEqual(projects);
  expect(state.entities).toHaveLength(9);
  expect(state.entities.filter(e => e.kind === "Guardrail").map(e => e.name)).toEqual(scannerIds.map(id => scanners[id]!.name));
  expect(profiles.every(profile => profile.refs.length === 0)).toBe(true);
  expect(profiles.every(e => e.imported?.available && e.imported.f5?.packageBindings[0]?.id === packageId)).toBe(true);
});

it("protects a missing import and makes it available again when F5 returns it", async () => {
  const f = fixture();
  const approver: NmgrActor = { ...actor, role: "User Admin" };
  const first = await f.service.importF5Resources(approver);
  const id = first.state.entities.find(e => e.kind === "Profile")!.id;
  const nemo = { request: vi.fn() };
  const archive = (revision: number) => f.service.command(approver, {
    type: "action", action: "decommission", id, expectedRevision: revision, requestId: crypto.randomUUID(), reason: "Old import",
  }, nemo);
  await expect(archive(first.revision)).rejects.toThrow(/managed in F5/);
  const catalog = f.responses["/projects?limit=100"];
  f.responses["/projects?limit=100"] = { projects: [] };
  const missing = await f.service.importF5Resources(approver);
  await expect(archive(missing.revision)).rejects.toThrow(/managed in F5/);
  f.responses["/projects?limit=100"] = catalog;
  const refreshed = await f.service.importF5Resources(approver);
  expect(refreshed.state.entities.find(e => e.id === id)?.imported?.available).toBe(true);
  expect(nemo.request).not.toHaveBeenCalled();
});

it.each(["shape", "cycle", "duplicate", "identity", "versions"])("retains the entire last snapshot when discovery fails: %s", async reason => {
  const f = fixture(); const first = await f.service.importF5Resources(actor);
  if (reason === "shape") f.responses[`/projects/${projectId}`].project.config.scanners = "private-payload";
  if (reason === "cycle") f.responses["/scanners?limit=100&cursor=opaque%2B%2F%3D"].next = "opaque+/=";
  if (reason === "duplicate") f.responses["/scanners?limit=100&cursor=opaque%2B%2F%3D"].scanners = [{ id: scannerId }];
  if (reason === "identity") f.responses[`/scanners/${scannerId}`].scanner.id = "other";
  if (reason === "versions") f.responses[`/scanners/${scannerId}/versions`].versions = [];
  await expect(f.service.importF5Resources(actor)).rejects.toMatchObject({ component: "f5", code: "f5_catalog_invalid" });
  expect(await f.service.snapshot(actor)).toEqual(first);
});
it("isolates NeMo refresh, source instances and control units; disappearance only marks F5 imports unavailable", async () => {
  const f = fixture(); const first = await f.service.importF5Resources(actor);
  const nemo = { request: async () => ({ items: [] }) };
  const afterNemo = await f.service.importResources(actor, nemo);
  expect(afterNemo.state.entities.every(e => e.imported?.available)).toBe(true);
  const otherSource = new NmgrService(f.db, "test", { ...f.remote, sourceId: "source-b" });
  expect((await otherSource.snapshot(actor)).state.entities).toEqual([]);
  expect((await f.service.snapshot({ ...actor, unit: "RMG" })).state.entities).toEqual([]);
  f.responses["/scanners?limit=100"] = { scanners: [] };
  const gone = await f.service.importF5Resources(actor);
  expect(gone.state.entities.find(e => e.id === first.state.entities[0]!.id)?.imported?.available).toBe(false);
  expect(gone.state.entities.find(e => e.kind === "Profile")?.refs).toEqual([]);
});
it("keeps NeMo operations available during F5 network waits and rejects stale F5 discovery", async () => {
  const f = fixture(); let release!: () => void, started!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; }); const reached = new Promise<void>(resolve => { started = resolve; });
  const request = f.remote.request.getMockImplementation()!;
  f.remote.request.mockImplementationOnce(async path => { const result = await request(path); started(); await pause; return result; });
  const pending = f.service.importF5Resources(actor); await reached;
  await f.service.importResources(actor, { request: async () => ({ items: [] }) });
  expect((await f.service.snapshot(actor)).revision).toBe(1);
  release(); await pending;
  f.remote.request.mockImplementationOnce(async path => { const result = await request(path); await f.service.importF5Resources(actor); return result; });
  await expect(f.service.importF5Resources(actor)).rejects.toThrow(/changed during import/);
});
it("never imports an F5 evaluation as a second record while creating, after NeMo wins, or after purge", async () => {
  const f = fixture();
  await f.service.command(actor, { type: "create", requestId: crypto.randomUUID(), expectedRevision: 0,
    draft: { id: "managed-gr", kind: "Guardrail", name: "Real Scanner", description: "Protect secrets", location: "ALL",
      mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 } }, { request: vi.fn() });
  const doc = (await f.db.readDocument<NmgrDocument>())!;
  const gr = doc.state.entities[0]!;
  gr.provider = "NeMo";
  const candidate: Candidate = {
    id: "candidate", session: "session", submission: "submission", origin: "evaluation", source: "source-a",
    provider: "F5", revision: 1, expires: Date.now() + 60000,
    selection: { target: "target", revision: "rev", dataset_id: "ds", dataset_version: 1 },
    job: { actor: "tech", phase: "f5-scanner-create", status: "pending", started: new Date().toISOString() },
    binding: {}, lease: { token: "token", until: Date.now() + 60000 },
  };
  doc.providerReviews = { "managed-gr@1": { candidates: [candidate] } };
  await f.db.writeDocument("", doc);
  await expect(f.service.importF5Resources(actor)).rejects.toMatchObject({ code: "f5_import_conflict", status: 409 });
  expect((await f.service.snapshot(actor)).state.entities).toHaveLength(1);
  candidate.job.phase = "f5-project-create";
  candidate.binding.f5 = { sourceId: "source-a", scannerId, versionId, projectPurpose: "EVALUATION" };
  await f.db.writeDocument("", doc);
  await expect(f.service.importF5Resources(actor)).rejects.toMatchObject({ code: "f5_import_conflict" });
  delete candidate.lease;
  candidate.job.status = "done";
  Object.assign(candidate.binding.f5, { evaluationProjectId: projectId, projectId });
  await f.db.writeDocument("", doc);
  expect((await f.service.importF5Resources(actor)).state.entities.map(e => e.id)).toEqual([gr.id]);
  // Re-test replaces the active candidates. A retained manifest is enough
  // to suppress an old candidate even without a verified creation receipt.
  doc.providerReviews["managed-gr@1"] = { manifests: { first: candidateManifest(gr, candidate) } };
  gr.status = "DEPLOYED"; gr.deployed = 1;
  doc.bindings["managed-gr@1"] = { policyId: "chosen-policy", released: true };
  await f.db.writeDocument("", doc);
  expect((await f.service.importF5Resources(actor)).state.entities.map(e => e.id)).toEqual([gr.id]);
  purgeBackup(doc, gr, indexBindings(doc));
  doc.state.entities = [];
  await f.db.writeDocument("", doc);
  expect((await f.service.importF5Resources(actor)).state.entities).toEqual([]);
  const otherSource = new NmgrService(f.db, "test", { ...f.remote, sourceId: "source-b" });
  expect((await otherSource.importF5Resources(actor)).state.entities).toHaveLength(2);
});
it("pins a new managed Profile to an imported published Scanner without inventing scanner content", async () => {
  const f = fixture(); const initial = await f.service.importF5Resources(actor);
  const scanner = initial.state.entities.find(e => e.kind === "Guardrail")!;
  expect(scanner.config).toBeUndefined();
  const nemo = { request: vi.fn() };
  const created = await f.service.command(actor, { type: "create", expectedRevision: initial.revision, requestId: crypto.randomUUID(), draft: { id: "new-profile", kind: "Profile", name: "New Profile", description: "Use an existing Scanner", location: "ALL", mandatory: false, refs: [scanner.id], attributes: { bu: "", agent: "", data: "" }, threshold: 5 } }, nemo);
  await passManagedProfile(f, "new-profile");
  const requested = await f.service.command(actor, { type: "action", action: "request", id: "new-profile", expectedRevision: created.revision, requestId: crypto.randomUUID() }, nemo);
  expect(requested.bindings["new-profile@1"]?.publishedRefs?.[scanner.id]?.f5).toMatchObject({ id: scannerId, version: versionId, direction: "request" });
  expect(nemo.request).not.toHaveBeenCalled();
});
it("keeps frozen published versions approvable and deployable after a newer draft appears", async () => {
  const f = fixture(); const first = await f.service.importF5Resources(actor);
  const scanner = first.state.entities.find(e => e.kind === "Guardrail")!;
  const nemo = { request: vi.fn() };
  const created = await f.service.command(actor, { type: "create", requestId: crypto.randomUUID(), expectedRevision: first.revision, draft: { id: "frozen-profile", kind: "Profile", name: "Frozen", description: "Pin exact version", location: "ALL", mandatory: false, refs: [scanner.id], attributes: { bu: "", agent: "", data: "" }, threshold: 5 } }, nemo);
  await passManagedProfile(f, "frozen-profile");
  await f.service.command(actor, { type: "action", action: "request", id: "frozen-profile", requestId: crypto.randomUUID(), expectedRevision: created.revision }, nemo);
  const draftId = "55555555-5555-4555-8555-555555555555";
  f.responses[`/scanners/${scannerId}`].scanner.versionMeta = { id: draftId, name: "next-draft", published: false };
  f.responses[`/scanners/${scannerId}/versions`].versions.push({ id: draftId, name: "next-draft", published: false });
  const refreshed = await f.service.importF5Resources(actor);
  expect(refreshed.state.entities.find(e => e.id === scanner.id)?.deployed).toBeNull();
  const approved = await f.service.command({ ...actor, id: "approver", role: "User Admin" }, { type: "action", action: "approve", id: "frozen-profile", requestId: crypto.randomUUID(), expectedRevision: refreshed.revision }, nemo);
  expect(approved.state.entities.find(e => e.id === scanner.id)?.deployed).toBeNull();
  expect(approved.state.entities.find(e => e.id === "frozen-profile")?.deployed).toBeNull();
  const deployed = await f.service.command({ ...actor, id: "tech", role: "IT Admin" }, { type: "action", action: "deploy", id: "frozen-profile", requestId: crypto.randomUUID(), expectedRevision: approved.revision }, nemo);
  expect(deployed.jobs["frozen-profile"]).toMatchObject({ phase: "f5-profile-promote", status: "pending" });
  expect(deployed.bindings["frozen-profile@1"]?.publishedRefs?.[scanner.id]?.f5?.version).toBe(versionId);
  const doc = (await f.db.readDocument<NmgrDocument>())!;
  delete doc.jobs["frozen-profile"]; await f.db.writeDocument("", doc);
  f.responses[`/scanners/${scannerId}/versions`].versions.find((v: any) => v.id === versionId).published = false;
  const unavailable = await f.service.importF5Resources(actor);
  await expect(f.service.command({ ...actor, id: "tech", role: "IT Admin" }, { type: "action", action: "deploy", id: "frozen-profile", requestId: crypto.randomUUID(), expectedRevision: unavailable.revision }, nemo)).rejects.toThrow(/frozen F5 Scanner version/);
  expect(nemo.request).not.toHaveBeenCalled();
});
it("does not replace managed release evidence or expose another unit's managed Scanner", async () => {
  const f = fixture(); await f.service.importF5Resources(actor);
  const doc = (await f.db.readDocument<NmgrDocument>())!;
  const scanner = doc.state.entities.find(e => e.kind === "Guardrail")!;
  delete scanner.imported; scanner.name = "Managed requirement"; scanner.unit = "RMG";
  doc.jobs[scanner.id] = { actor: "tech", phase: "f5-test", status: "done", started: "2026-11-09" };
  await f.db.writeDocument("", doc);
  const result = await f.service.importF5Resources(actor);
  expect(result.state.entities.filter(e => e.kind === "Guardrail")).toEqual([]);
  expect(result.state.entities.find(e => e.kind === "Profile")?.refs).toEqual([]);
  const saved = (await f.db.readDocument<NmgrDocument>())!;
  expect(saved.state.entities.find(e => e.id === scanner.id)).toEqual(scanner);
  expect(saved.jobs).toEqual(doc.jobs); expect(saved.bindings[`${scanner.id}@1`]).toEqual(doc.bindings[`${scanner.id}@1`]);
});
it("keeps actionable HTTP failures and safe validation logs with the last successful data", async () => {
  const f = fixture(); const initial = await f.service.importF5Resources(actor);
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    f.remote.request.mockRejectedValueOnce(new DeploymentError("f5", "f5_http_403", "F5 request failed (403). Check token permissions.", undefined, 403));
    await expect(f.service.importF5Resources(actor)).rejects.toMatchObject({ code: "f5_http_403", message: expect.stringContaining("GET /scanners") });
    expect(await f.service.snapshot(actor)).toEqual(initial);
    f.responses[`/projects/${projectId}`].project.config.scanners = "SECRET_DATA";
    await expect(f.service.importF5Resources(actor)).rejects.toThrow(/project.config.scanners: expected array/);
    const logs = info.mock.calls.map(call => String(call[0])).join("\n");
    expect(logs).toContain("f5_import_failed"); expect(logs).toContain("project.config.scanners"); expect(logs).toContain("errorReference");
    expect(logs).not.toContain("SECRET_DATA"); expect(logs).not.toContain("NEVER_PERSIST");
  } finally { info.mockRestore(); }
});

it("resolves UAT defaults through vendor expansion and keeps enabled rules separate from package membership", async () => {
  const f = fixture();
  const pkg = "019e89f5-ffd0-770a-a890-42531d548ce0";
  const card = "019e89f5-ffd0-770a-a890-4260084363ff";
  const email = "019e89f5-ffd0-770a-a890-42545d393d67";
  const version = "019fac40-3c6e-70f6-94d7-d0bc68752821";
  const summary = { id: pkg, name: "PII Spanish (Spain) package", vendored: true };
  const rule = { id: card, packageId: pkg, name: "Spanish credit card number guardrail", direction: "request",
    versionMeta: { id: version, name: "2026-06", published: true } };
  f.responses["/scanner-packages?limit=100"] = { items: [summary] };
  const path = `/ui/scanners?addedToProjectId=${projectId}&source=vendor&vendor=true&includePackagedScanners=true&limit=100`;
  f.responses[path] = { items: [], next: "second" };
  f.responses[path + "&cursor=second"] = { items: [{ ...summary, scannerIds: [card, email] }],
    packagedScanners: { [card]: rule, [email]: { ...rule, id: email, name: "Spanish email address guardrail",
      versionMeta: { ...rule.versionMeta, id: "019fac40-3c80-7037-ab8c-4f4a47035295" } } },
    rollouts: { accepted: { [card]: "2026-06", [email]: "2026-06" } } };
  const project = f.responses[`/projects/${projectId}`].project;
  project.config.scanners = [];
  const configs = { [card]: { id: card, version, enabled: true, blocking: true, mode: "block" } };
  f.responses[`/projects/${projectId}/scanners`] = { projectScanners: { configs, scanners: { [card]: rule }, forcedScanners: {} } };
  const view = await f.service.importF5Resources(actor);
  const gr = view.state.entities.find(e => e.name === rule.name)!;
  expect(gr.imported?.f5?.versions[0]?.name).toBe("2026-06");
  expect(view.state.entities.filter(e => e.kind === "Guardrail")).toHaveLength(3);
  const profile = view.state.entities.find(e => e.kind === "Profile")!;
  expect(profile.refs).toEqual([gr.id]);
  expect(catalogStatus(profile)).toBe("DRAFT");
  expect(catalogStatus(gr)).toBe("DEPLOYED");
  expect(profile).toMatchObject({ status: "DRAFT", deployed: null, deployedRefs: [], location: "ALL", attributes: { bu: "ALL", agent: "ALL", data: "ALL" } });
  expect(view.bindings[`${profile.id}@1`]).toMatchObject({ released: false, f5: { projectPurpose: "EXTERNAL" } });
  project.deploymentStatus = "live";
  const updated = await f.service.importF5Resources(actor);
  expect(updated.state.entities.find(e => e.id === profile.id)).toMatchObject({ status: "DEPLOYED", deployedRefs: [gr.id] });
  const confirmed = updated.state.entities.find(e => e.id === profile.id)!.imported!;
  f.responses["/projects?limit=100"].projects[0].deploymentStatus = "draft";
  const conflict = await f.service.importF5Resources(actor);
  expect(conflict.state.entities.find(e => e.id === profile.id)?.imported).toEqual(confirmed);
  delete project.deploymentStatus;
  const missing = await f.service.importF5Resources(actor);
  expect(missing.state.entities.find(e => e.id === profile.id)?.imported).toEqual(confirmed);
  assertOpenApiSchema("Workspace", updated);
});
