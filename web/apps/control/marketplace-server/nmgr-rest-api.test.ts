import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
const storage = vi.hoisted(() => new Map<string, any>());
// Model the database adapter's exclusive workspace lock for overlapping HTTP requests.
let pending = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>) {
  const result = pending.then(fn);
  pending = result.then(() => {}, () => {});
  return result;
}
vi.mock("./storage/database", () => ({ openDatabase: async () => ({ exclusive, readDocument: async (id: string) => structuredClone(storage.get(id)), writeDocument: async (id: string, value: unknown) => { storage.set(id, structuredClone(value)); } }) }));
// Keep asynchronous work pending so its Location and replay are deterministic.
vi.mock("./nmgr-evaluation-worker", () => ({ resumeEvaluations: vi.fn() }));
import { mockConfig } from "./builtin-evaluation";
import { nmgrApi, nmgrConfiguration } from "./nmgr-api";
import { assertOpenApiResponse } from "./test-utils/openapi";
const env = { MARKETPLACE_DATA_MODE: "live", GUARD_API_URL: "https://nemo.internal/api/v1", MARKETPLACE_PUBLIC_ORIGIN: "https://marketplace.internal", MARKETPLACE_DATABASE_URL: "mariadb://test@localhost/rest", MARKETPLACE_V2_ACCOUNTS_JSON: JSON.stringify({ user: { name: "Author", role: "User", unit: "ISS" }, tech: { name: "Tech", role: "IT Admin", unit: "ISS" }, approver: { name: "Approver", role: "User Admin", unit: "ISS" } }) };
const docKey = () => `nmgr:${nmgrConfiguration(env).workspace}`;
const draft = { name: "Control", description: "Block secrets", location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5 };
const entity = (id: string, kind = "Guardrail", unit = "ISS", status = "DRAFT") => ({ ...draft, id, kind, unit, status, provider: "NeMo", custodian: "Author", approver: "Approver", version: 1, deployed: null, updated: "2026-11-05T00:00:00Z", policies: [], deployedRefs: [], runs: [], mode: "Normal" });
const fetcher = vi.fn<typeof fetch>(async (url, init) => {
  if (String(url).endsWith("/account/identity")) return Response.json({ authentication: "session", userId: new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "user", role: "user", effectivePermissions: { policies: "write", guardrails: "write" } });
  if (String(url).endsWith("/policies") || String(url).endsWith("/guardrails")) return Response.json({ items: [], count: 0 });
  throw new Error("Unexpected upstream request");
});
async function request(path: string, method = "GET", body?: unknown, actor = "user", headers = {}, settings: NodeJS.ProcessEnv = env) {
  const origin = settings.MARKETPLACE_PUBLIC_ORIGIN!;
  const req = new Request(`${origin}/api/nmgr/v1${path}`, { method, headers: { Authorization: `Bearer ${actor}`, Origin: origin, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const response = await nmgrApi(req, settings, fetcher);
  await assertOpenApiResponse(req, response);
  return response;
}
const mockEnv = { ...env, MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "true", MARKETPLACE_EVALUATION_MODE: "mock" };
const evaluation = { target: mockConfig.id, revision: mockConfig.revision, dataset_id: "mock-input", dataset_version: 1 };
const demo = { ...env, MARKETPLACE_V3_DEMO: "true", GUARD_API_TOKEN: "fixture-demo-token" };
beforeEach(() => { storage.clear(); fetcher.mockClear(); storage.set(docKey(), { revision: 4, state: { entities: [entity("guard-one"), entity("guard-two"), entity("profile-one", "Profile"), entity("hidden-record", "Profile", "RMG")], audit: [] }, jobs: {}, bindings: {}, requests: {}, authors: { "guard-one": "user" }, requestors: {} }); });

it("returns the authenticated actor and never treats a role header as identity", async () => {
  const approver = await request("/me", "GET", undefined, "approver");
  expect(approver.status).toBe(200);
  expect(approver.headers.get("Cache-Control")).toBe("no-store");
  expect(await approver.json()).toEqual({
    actor: { id: "approver", name: "Approver", role: "User Admin", unit: "ISS" },
    accessMode: "authenticated",
  });
  const user = await request("/me", "GET", undefined, "user", { "X-Marketplace-Role": "User Admin" });
  expect((await user.json()).actor.role).toBe("User");
  expect((await request("/me", "GET", undefined, "unmapped")).status).toBe(403);
  expect((await request("/me?role=approver")).status).toBe(422);
});

it("returns current identity to an allowed frontend with a user Bearer token", async () => {
  const origin = "https://portal.example.invalid";
  const strict = { ...env, MARKETPLACE_V3_DEMO: "false", MARKETPLACE_ALLOWED_BROWSER_ORIGINS: JSON.stringify([origin]) };
  const url = "https://marketplace.internal/api/nmgr/v1/me";
  const preflight = await nmgrApi(new Request(url, { method: "OPTIONS", headers: {
    Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization",
  } }), strict, fetcher);
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect((await nmgrApi(new Request(url, { headers: { Origin: origin } }), strict, fetcher)).status).toBe(401);
  const response = await nmgrApi(new Request(url, { headers: { Origin: origin, Authorization: "Bearer approver" } }), strict, fetcher);
  expect(response.status).toBe(200);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect((await response.json()).actor.role).toBe("User Admin");
});

it("allows only Tech to start evaluations even when roles are switchable behind a proxy", async () => {
  const doc = storage.get(docKey())!;
  doc.state.entities[0].status = "TEST READY";
  doc.jobs["guard-one"] = { actor: "tech", phase: "sync-policy-save", status: "pending", purpose: "draft-sync", started: new Date().toISOString() };
  const shared = { ...env, HOST: "0.0.0.0", MARKETPLACE_V3_DEMO: "true", GUARD_API_TOKEN: "fixture-demo-token", MARKETPLACE_EVALUATION_URL: "https://eval.internal" };
  const handler = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/account/identity")) return fetcher(url, init);
    if (path.endsWith("/targets")) return Response.json({ items: [{ id: "demo-suite", name: "Shared suite", version: 3 }], total: 1 });
    if (path.endsWith("/config")) return Response.json({ id: "demo-suite", version: 1, revision: "1:1", execution_mode: "guardrail", data_source: "published", default_endpoint: { provider: "nemo guardrail", guardrail_id: "nemo" }, datasets: [{ dataset_id: "suite", dataset_version: 1 }] });
    if (path.endsWith("/runs")) return Response.json({ id: "eval-a", experiment_id: "exp-a", status: "RUNNING", phase: "QUEUED", completed: 0, sample_count: 1, created_at: "2026-11-24", execution_mode: "guardrail", target_id: "demo-suite", guardrail_provider: "nemo guardrail", guardrail_instance_id: "nemo", snapshot: { target: { version: 1 } } });
    return Response.json({ items: [] });
  });
  const endpoint = "http://marketplace-service:8080/api/nmgr/guardrail-evaluation?guardrail=guard-one&version=1";
  for (const role of ["User", "User Admin", "IT Admin"]) {
    const headers = { Origin: env.MARKETPLACE_PUBLIC_ORIGIN, "X-Marketplace-Role": role, "Idempotency-Key": randomUUID() };
    const setup = new Request(endpoint, { headers });
    const setupResponse = await nmgrApi(setup, shared, handler);
    expect(setupResponse.status).toBe(role === "IT Admin" ? 200 : 403);
    await assertOpenApiResponse(setup, setupResponse);
    const start = new Request(endpoint + "&target=demo-suite&revision=1%3A1", { method: "POST", headers });
    const startResponse = await nmgrApi(start, shared, handler);
    expect(startResponse.status).toBe(role === "IT Admin" ? 202 : 403);
    await assertOpenApiResponse(start, startResponse);
  }
  const unrelated = new Request(endpoint + "&revision=1%3A1", { method: "POST", headers: { Origin: "https://elsewhere.internal" } });
  expect((await nmgrApi(unrelated, shared, handler)).status).toBe(403);
  expect((await nmgrApi(new Request(endpoint, { headers: { authorization: "Bearer user" } }), { ...env, MARKETPLACE_EVALUATION_URL: "https://eval.internal" }, handler)).status).toBe(403);
  expect(handler.mock.calls.filter(([url, init]) => String(url).endsWith("/runs") && init?.method === "POST")).toHaveLength(1);
});

it("exposes an independent F5 import endpoint with scoped counts and a Swagger-validated catalog", async () => {
  const f5Env = { ...env, F5_API_URL: "https://f5.internal/backend/v1", F5_API_TOKEN: "test-only-token" };
  const remote = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes("/account/identity")) return fetcher(url, init);
    expect(init?.method).toBe("GET");
    if (String(url).endsWith("/scanners?limit=100")) return Response.json({ scanners: [{ id: "scanner-real" }] });
    if (String(url).includes("/ui/scanners?")) return Response.json({ items: [] });
    if (String(url).endsWith("/projects?limit=100")) return Response.json({ projects: [{ id: "project-real" }] });
    if (String(url).endsWith("/scanner-packages?limit=100")) return Response.json({ packages: [], next: null });
    if (String(url).endsWith("/scanners/scanner-real")) return Response.json({ scanner: { id: "scanner-real", name: "External Scanner", direction: "request", versionMeta: { id: "version-real", name: "v1", published: false } } });
    if (String(url).endsWith("/scanners/scanner-real/versions")) return Response.json({ versions: [{ id: "version-real", name: "v1", published: false }] });
    if (String(url).endsWith("/projects/project-real")) return Response.json({ project: { id: "project-real", name: "External Project", deploymentStatus: "draft", config: { scanners: [{ id: "scanner-real", version: "version-real", enabled: false }] } } });
    throw Error("Unexpected request");
  });
  const req = new Request("https://marketplace.internal/api/nmgr/v1/integrations/f5/imports", { method: "POST", headers: { Authorization: "Bearer user", Origin: "https://marketplace.internal", "Content-Type": "application/json" }, body: "{}" });
  const response = await nmgrApi(req, f5Env, remote); await assertOpenApiResponse(req, response);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ imported: { guardrails: 1, profiles: 1 } });
  expect(remote.mock.calls.some(([url]) => /\/(policies|guardrails)$/.test(String(url)))).toBe(false);
  const list = new Request("https://marketplace.internal/api/nmgr/v1/profiles?provider=F5", { headers: { Authorization: "Bearer user" } });
  const listed = await nmgrApi(list, f5Env, remote); await assertOpenApiResponse(list, listed);
  expect(await listed.json()).toMatchObject({ items: [{ imported: { f5: { scannerBindings: [{ version: "version-real", enabled: false }] } } }] });
});
it("reports F5 catalog validation paths without payloads and keeps NeMo list access working", async () => {
  const f5Env = { ...env, F5_API_URL: "https://f5.internal/backend/v1", F5_API_TOKEN: "test-only-token" };
  const remote: typeof fetch = async (url, init) => String(url).includes("/account/identity") ? fetcher(url, init)
    : String(url).endsWith("/scanner-packages?limit=100") ? Response.json({ packages: [], next: null })
    : Response.json({ scanners: "secret-raw-payload" });
  const req = new Request("https://marketplace.internal/api/nmgr/v1/integrations/f5/imports", { method: "POST", headers: { Authorization: "Bearer user", Origin: "https://marketplace.internal", "Content-Type": "application/json" }, body: "{}" });
  const response = await nmgrApi(req, f5Env, remote); await assertOpenApiResponse(req, response);
  expect(response.status).toBe(502); const error = await response.json();
  expect(error.error).toMatchObject({ component: "f5", code: "f5_catalog_invalid", responseValidation: { endpoint: "/scanners", phase: "catalog-import" } });
  expect(error.error.message).toContain("scanners: expected array");
  expect(JSON.stringify(error)).not.toContain("secret-raw-payload");
  const list = await nmgrApi(new Request("https://marketplace.internal/api/nmgr/v1/guardrails?provider=NeMo", { headers: { Authorization: "Bearer user" } }), f5Env, remote);
  expect(list.status).toBe(200); expect((await list.json()).items).toHaveLength(2);
});

it("lists profiles with server pagination, excludes other units and ignores legacy import headers", async () => {
  const response = await request("/profiles?page=1&pageSize=1", "GET", undefined, "user", { "X-Marketplace-Import": "true" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ revision: 4, items: [{ id: "profile-one", kind: "Profile" }], pagination: { page: 1, pageSize: 1, total: 1 } });
  expect(fetcher.mock.calls).toHaveLength(1);
});
it("separates unassigned drafts from NeMo and F5 before pagination", async () => {
  const doc = storage.get(docKey())!;
  doc.state.entities[0].sourcePending = true;
  doc.state.entities.push({ ...entity("guard-three"), provider: "F5" });
  for (const [provider, id] of [["pending", "guard-one"], ["NeMo", "guard-two"], ["F5", "guard-three"]]) {
    const response = await request(`/guardrails?provider=${provider}&status=DRAFT&pageSize=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ id }], pagination: { total: 1 } });
  }
});

it("filters legacy passes by effective validation status without mutating the previous workflow record", async () => {
  const doc = storage.get(docKey());
  doc.state.entities[0].status = "TEST PASSED";
  const result = await request("/guardrails?status=TEST%20READY");
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ items: [{ id: "guard-one", effectiveStatus: "TEST READY", status: "TEST PASSED" }] });
  expect(doc.state.entities[0].status).toBe("TEST PASSED");
});

it("searches and sorts deterministically before pagination", async () => {
  const response = await request("/guardrails?q=guard&sort=id&order=desc&pageSize=1");
  expect(await response.json()).toMatchObject({ items: [{ id: "guard-two" }], pagination: { total: 2 } });
});
it.each(["page=0", "pageSize=101", "page=NaN", "page=1&page=2", "unknown=true", "__proto__=ignored", "status=INVALID", "sort=password", "provider=Unknown"])("rejects invalid list query %s", async query => {
  expect((await request(`/profiles?${query}`)).status).toBe(422);
});
it("does not return a wrong-kind or invisible resource", async () => {
  expect((await request("/profiles/guard-one")).status).toBe(404);
  expect((await request("/profiles/hidden-record")).status).toBe(404);
  const response = await request("/profiles/profile-one");
  expect(await response.json()).toMatchObject({ item: { id: "profile-one" }, relatedGuardrails: [] });
});
it("lists known business versions from current state, snapshots, deployment, bindings and evaluations", async () => {
  const doc = storage.get(docKey());
  const guard = doc.state.entities[0];
  Object.assign(guard, { version: 9, deployed: 6, revisions: { 3: draft }, runs: [{ version: 5 }, { version: 9 }] });
  doc.bindings["guard-one@4"] = {};
  doc.bindings["guard-two@2"] = {};
  const versions = await request("/guardrails/guard-one/versions");
  expect(versions.status).toBe(200);
  const { items } = await versions.json();
  expect(items.map((row: { version: number }) => row.version)).toEqual([9, 6, 5, 4, 3]);
  expect(items[0]).toMatchObject({ isCurrent: true, isDeployed: false });
  expect(items[1]).toMatchObject({ isCurrent: false, isDeployed: true });
  expect(await (await request("/profiles/profile-one/versions")).json()).toMatchObject({ items: [{ version: 1, isCurrent: true, isDeployed: false }] });
  expect((await request("/profiles/hidden-record/versions")).status).toBe(404);
  expect((await request("/profiles/guard-one/versions")).status).toBe(404);
});
it("exposes Cancel and Decommission and hides terminal records from default lists", async () => {
  const doc = storage.get(docKey())!;
  doc.authors["guard-two"] = "user";
  const cancelled = await request("/guardrails/guard-two/cancel", "POST", { requestId: randomUUID(), expectedRevision: 4, reason: "duplicate" }, "user");
  expect(cancelled.status).toBe(200);
  expect((await cancelled.json()).item.status).toBe("CANCELED");
  const listed = await (await request("/guardrails")).json();
  expect(listed.items.map((item: { id: string }) => item.id)).toEqual(["guard-one"]);
  const terminal = await (await request("/guardrails?status=CANCELED")).json();
  expect(terminal.items.map((item: { id: string }) => item.id)).toEqual(["guard-two"]);
  expect((await request("/guardrails/guard-two")).status).toBe(200);

  storage.get(docKey()).state.entities[0].status = "SIGNED OFF";
  const current = await (await request("/guardrails/guard-one")).json();
  const retired = await request("/guardrails/guard-one/decommission", "POST", { requestId: randomUUID(), expectedRevision: current.revision, reason: "retired" }, "approver");
  expect(retired.status).toBe(200);
  expect((await retired.json()).item.status).toBe("DECOMMISSIONED");
});
it("returns only deployed Profile references once per Profile", async () => {
  const doc = storage.get(docKey());
  Object.assign(doc.state.entities[2], { refs: ["guard-one"], deployedRefs: ["guard-one"], deployed: 1 });
  doc.state.entities[3].refs = ["guard-one"];
  doc.state.entities.push({ ...entity("published-profile", "Profile"), deployed: 1, deployedRefs: ["guard-one"] });
  doc.state.entities.push({ ...entity("draft-profile", "Profile"), refs: ["guard-one"], deployed: null, deployedRefs: [] });
  const guard = await (await request("/guardrails/guard-one")).json();
  expect(guard.usedByProfiles).toHaveLength(2);
  expect(guard.usedByProfiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "profile-one", draftReference: true, deployedReference: true }),
    expect.objectContaining({ id: "published-profile", draftReference: false, deployedReference: true }),
  ]));
  expect(guard.usedByProfiles.some((usage: { id: string }) => usage.id === "draft-profile")).toBe(false);
  expect((await (await request("/guardrails/guard-two")).json()).usedByProfiles).toEqual([]);
  expect((await (await request("/profiles/profile-one")).json()).relatedGuardrails.map((g: { id: string }) => g.id)).toEqual(["guard-one"]);
});
it("reads telemetry as the caller and only for authorized published NeMo bindings", async () => {
  const doc = storage.get(docKey());
  for (const [index, remoteId] of [[2, "remote-iss"], [3, "remote-rmg"]] as const) {
    const profile = doc.state.entities[index];
    profile.deployed = 1;
    doc.bindings[`${profile.id}@1`] = { guardrailId: remoteId, released: true };
  }
  const caller = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/account/identity")) return fetcher(url, init);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer user");
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/v1/telemetry/events");
    expect(target.searchParams.get("guardrailId")).toBe("remote-iss");
    return Response.json({ items: [], count: 0, nextCursor: null });
  });
  const req = new Request("https://marketplace.internal/api/nmgr/v1/dashboard/summary?unit=ISS&detailProfile=profile-one", { headers: { Authorization: "Bearer user" } });
  const res = await nmgrApi(req, env, caller);
  await assertOpenApiResponse(req, res);
  expect(await res.json()).toMatchObject({ counts: { profiles: 1 }, metrics: { runtimeConnected: true, traffic: 0 }, profiles: { "profile-one": { policies: {} } } });
  expect((await request("/dashboard/summary?detailProfile=hidden-record")).status).toBe(404);
  expect((await request("/profiles/hidden-record/protection-mode")).status).toBe(404);
  expect(caller).toHaveBeenCalledTimes(2);
});
it("provides scoped workflow queues, audit and explicit unavailable capabilities", async () => {
  const doc = storage.get(docKey());
  doc.state.entities[0].status = "SIGNOFF REQUESTED";
  doc.state.entities[1].status = "SIGNED OFF";
  doc.state.audit = [{ id: "a", entity: "guard-one", action: "created", actor: "Author", time: "2026-11-05T00:00:00Z" }, { id: "b", entity: "hidden-record", action: "created", actor: "Other", time: "2026-11-05T00:00:00Z" }];
  expect(await (await request("/approval-requests")).json()).toMatchObject({ items: [{ id: "guard-one" }] });
  expect(await (await request("/deployments")).json()).toMatchObject({ items: [{ id: "guard-two" }] });
  expect(await (await request("/audit-events")).json()).toMatchObject({ items: [{ id: "a" }], pagination: { total: 1 } });
  expect(await (await request("/dashboard/summary")).json()).toMatchObject({ metrics: { traffic: null, runtimeConnected: false } });
  expect(await (await request("/capabilities")).json()).toMatchObject({ capabilities: { measure: { available: false }, runtimeControl: { available: true } } });
});
it("creates through the same business command and retains idempotency and old snapshot compatibility", async () => {
  const payload = { requestId: randomUUID(), expectedRevision: 4, draft: { id: "new-control", ...draft } };
  const created = await request("/guardrails", "POST", payload);
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ item: { id: "new-control", kind: "Guardrail", sourcePending: true } });
  expect((await request("/guardrails", "POST", payload)).status).toBe(201);
  const old = await nmgrApi(new Request("https://marketplace.internal/api/nmgr/workspace", { headers: { Authorization: "Bearer user" } }), env, fetcher);
  const data = await old.json();
  expect(data.state.entities.filter((e: any) => e.id === "new-control")).toHaveLength(1);
});
it("creates without a client resource ID and returns the same item on retry", async () => {
  const payload = { requestId: randomUUID(), draft };
  const created = await request("/guardrails", "POST", payload);
  expect(created.status).toBe(201);
  const { item } = await created.json();
  expect(item.id).toMatch(/^[a-z][a-z0-9-]{2,63}$/);
  const retry = await request("/guardrails", "POST", payload);
  expect(retry.status).toBe(201);
  expect((await retry.json()).item.id).toBe(item.id);
  expect((await (await request("/guardrails/" + item.id)).json()).item.id).toBe(item.id);
});
it("explains the required format when a supplied draft.id is invalid", async () => {
  const response = await request("/guardrails", "POST", { requestId: randomUUID(), draft: { ...draft, id: "123" } });
  expect(response.status).toBe(422);
  expect((await response.json()).error.message).toMatch(/draft\.id.*lowercase letter/);
});
it("rejects stale writes and URI/body identity overrides", async () => {
  expect((await request("/guardrails/guard-one", "PUT", { requestId: randomUUID(), expectedRevision: 0, draft })).status).toBe(409);
  expect((await request("/profiles/guard-one", "PUT", { requestId: randomUUID(), expectedRevision: 4, draft })).status).toBe(404);
  expect((await request("/profiles", "POST", { requestId: randomUUID(), expectedRevision: 4, draft: { id: "injected", ...draft, kind: "Guardrail" } })).status).toBe(422);
});

it("accepts simultaneous independent creates with missing or stale revisions", async () => {
  const payloads = Array.from({ length: 16 }, (_, i) => ({
    requestId: randomUUID(), draft: { id: `parallel-${i}`, ...draft }, ...(i % 2 ? { expectedRevision: 0 } : {}),
  }));
  const results = await Promise.all(payloads.map(body => request("/guardrails", "POST", body)));
  expect(results.map(r => r.status)).toEqual(payloads.map(() => 201));
  const list = await (await request("/guardrails?q=parallel")).json();
  expect(list.pagination.total).toBe(payloads.length);
  expect(list.revision).toBe(4 + payloads.length);
  const payload = { requestId: randomUUID(), draft: { ...draft, id: "shared-control" } };
  const duplicate = await Promise.all([payload, { ...payload, requestId: randomUUID() }].map(body => request("/guardrails", "POST", body)));
  expect(duplicate.map(r => r.status).sort()).toEqual([201, 409]);
  const replay = await request("/guardrails", "POST", payload);
  expect(replay.status).toBe(duplicate[0]!.status);
});

it("edits independent records from one snapshot and rejects a stale edit to the same record", async () => {
  const doc = storage.get(docKey());
  doc.authors["guard-two"] = "user";
  for (const item of doc.state.entities) item.sourcePending = true;
  const originalRevision = doc.revision;
  await request("/integrations/nemo/imports", "POST", {});
  const edit = (id: string, name: string) => request(`/guardrails/${id}`, "PUT", {
    expectedRevision: originalRevision, requestId: randomUUID(), draft: { ...draft, name },
  });
  const results = await Promise.all([edit("guard-one", "First change"), edit("guard-two", "Independent change"), edit("guard-one", "Conflicting change")]);
  expect([results[0]!.status, results[2]!.status].sort()).toEqual([200, 409]);
  expect(results[1]!.status).toBe(200);
  const rejected = results.find(r => r.status === 409)!;
  expect(await rejected.json()).toMatchObject({ error: { code: "workspace_revision_changed" } });
  const saved = await (await request("/guardrails/guard-one")).json();
  expect(saved.item.name).toBe(results[0]!.ok ? "First change" : "Conflicting change");
});
it("protects an existing record after an older server writes during a rolling upgrade", async () => {
  await request("/guardrails", "POST", { requestId: randomUUID(), draft: { id: "new-control", ...draft } });
  const doc = storage.get(docKey());
  const reviewed = doc.revision;
  doc.state.entities[0].name = "Changed by previous server";
  doc.revision++;
  const edit = await request("/guardrails/guard-one", "PUT", {
    requestId: randomUUID(), expectedRevision: reviewed, draft,
  });
  expect(edit.status).toBe(409);
  expect(storage.get(docKey()).state.entities[0].name).toBe("Changed by previous server");
});
it("imports only via explicit POST and exposes no invented background job", async () => {
  const response = await request("/integrations/nemo/imports", "POST", {});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ imported: { guardrails: 0, profiles: 0 } });
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/policies"))).toBe(true);
});

it.each([
  ["/guardrails/guard-one/evaluations", "tech"],
  ["/profiles/profile-one/evaluations", "tech"],
  ["/guardrails/guard-one/approval-requests", "user"],
  ["/approval-requests/guard-one/approve", "approver"],
  ["/profiles/profile-one/deployments", "tech"],
])("requires Evaluation and never falls back to native evidence for %s", async (path, actor) => {
  const before = structuredClone(storage.get(docKey()));
  const body = { requestId: randomUUID(), expectedRevision: before.revision, ...(path.endsWith("/evaluations")
    ? { dataset: "Published", evaluation } : {}) };
  const response = await request(path, "POST", body, actor);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: {
    component: "evaluation", code: "evaluation_not_configured", settings: ["MARKETPLACE_EVALUATION_URL"],
  } });
  expect(storage.get(docKey())).toEqual(before);
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/account/identity"))).toBe(true);
});

it("rejects inline cases when an authenticated workspace is connected to Evaluation", async () => {
  const doc = storage.get(docKey());
  doc.state.entities[0].status = "TEST READY";
  const settings = { ...env, MARKETPLACE_EVALUATION_URL: "https://evaluate.internal" };
  for (const evaluation of [undefined, { target: "guardrails", revision: "1:5", dataset_id: "ds-control", dataset_version: 1 }]) {
    const response = await request("/guardrails/guard-one/evaluations", "POST", {
      requestId: randomUUID(), expectedRevision: 4, dataset: "Acceptance", evaluation,
      cases: [{ input: "secret", expected: "block" }],
    }, "tech", {}, settings);
    expect(response.status).toBe(422);
  }
  expect(storage.get(docKey()).revision).toBe(4);
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/account/identity"))).toBe(true);
});

it.each([
  { settings: env, headers: {} }, { settings: demo, headers: { "X-Marketplace-Role": "IT Admin" } },
  { settings: { ...env, MARKETPLACE_PUBLIC_ORIGIN: "http://127.0.0.1:18083", MARKETPLACE_V2_LOCAL_ACCESS: "true",
    MARKETPLACE_V2_LOCAL_ACTOR_ID: "tech", GUARD_API_TOKEN: "test-service" }, headers: {} },
])("requires the same Evaluation contract for every identity source", async ({ settings, headers }) => {
  const before = structuredClone(storage.get(docKey()));
  const submit = (payload: object) => request("/guardrails/guard-one/evaluations", "POST", {
    requestId: randomUUID(), expectedRevision: 4, dataset: "Evaluation", ...payload,
  }, "tech", headers, settings);
  expect((await submit({ cases: [{ input: "secret", expected: "block" }] })).status).toBe(422);
  expect((await submit({ evaluation })).status).toBe(503);
  expect(storage.get(docKey())).toEqual(before);
});

it("queues a pinned evaluation, returns its poll URL and cannot overwrite it concurrently", async () => {
  const e = storage.get(docKey()).state.entities[0];
  e.status = "TEST READY";
  e.config = { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" };
  const payload = { requestId: randomUUID(), expectedRevision: 4, dataset: "Simulation", evaluation };
  const submit = (body: object) => request("/guardrails/guard-one/evaluations", "POST", body, "tech", {}, mockEnv);
  const [first, retry, conflict] = await Promise.all([submit(payload), submit(payload), submit({ ...payload, requestId: randomUUID() })]);
  expect([first.status, retry.status, conflict.status]).toEqual([202, 202, 409]);
  const location = first.headers.get("Location")!;
  expect(location).toMatch(/^\/api\/nmgr\/v1\/jobs\/guard-one\?evaluation=/);
  expect(retry.headers.get("Location")).toBe(location);
  const queued = await first.json();
  expect(queued).toMatchObject({ jobId: "guard-one", job: { status: "pending", provider: "NeMo" } });
  const tracked = await request(location.replace("/api/nmgr/v1", ""), "GET", undefined, "tech", {}, mockEnv);
  expect(await tracked.json()).toMatchObject({ item: { id: queued.job.id, status: "pending" } });
});

it("requires an independent approver and refuses unbound legacy reports", async () => {
  const doc = storage.get(docKey()); doc.state.entities[0].status = "SIGNOFF REQUESTED";
  doc.bindings["guard-one@1"] = { validatedRunId: "run-one", policyId: "remote", revision: 3 };
  doc.state.entities[0].runs = [{ id: "run-one", version: 1, configurationRevision: 0, base: null, dataset: "Acceptance", passed: true,
    start: "2026-11-05T00:00:00Z", end: "2026-11-05T00:01:00Z", cases: 1,
    evidence: { source: "NeMo", status: "passed", results: [{ caseId: "one", passed: true }], failureReason: null } }];
  expect((await request("/approval-requests/guard-one/approve", "POST", { requestId: randomUUID(), expectedRevision: 4 })).status).toBe(403);
  const result = await request("/approval-requests/guard-one/approve", "POST", { requestId: randomUUID(), expectedRevision: 4 }, "approver", {}, mockEnv);
  expect(result.status).toBe(409);
  expect(storage.get(docKey()).state.entities[0].status).toBe("SIGNOFF REQUESTED");
});

it("filters jobs and evaluations by resource and returns only recorded evidence", async () => {
  const doc = storage.get(docKey());
  doc.jobs["guard-one"] = { actor: "tech", phase: "policy-save", status: "pending", started: "2026-11-05T00:00:00Z", definition: { private: "hidden" } };
  doc.state.entities[0].runs = [{ id: "run-one", version: 1, base: null, dataset: "Acceptance", passed: true, start: "2026-11-05T00:00:00Z", end: "2026-11-05T00:01:00Z", cases: 1 }];
  expect(await (await request("/jobs?resourceId=guard-one&status=pending")).json()).toMatchObject({ items: [{ id: "guard-one" }], pagination: { total: 1 } });
  expect(await (await request("/evaluations?resourceId=guard-one")).json()).toMatchObject({ items: [{ id: "run-one" }], pagination: { total: 1 } });
  expect(await (await request("/evaluations?resourceId=guard-one&version=2")).json()).toMatchObject({ items: [], pagination: { total: 0 } });
  expect(await (await request("/evaluations?resourceId=guard-one&version=1")).json()).toMatchObject({ items: [{ id: "run-one" }] });
  expect(await (await request("/evaluations/run-one")).json()).toMatchObject({ item: { resourceId: "guard-one", passed: true } });
  expect(await (await request("/jobs/guard-one")).text()).not.toContain("hidden");
});

it("includes real Profile deployment evaluations in history and detail", async () => {
  storage.get(docKey()).state.entities[2].runs = [{ id: "profile-run", version: 1, base: null, dataset: "Frozen profile", passed: true, start: "2026-11-05T00:00:00Z", end: "2026-11-05T00:01:00Z", cases: 1 }];
  expect(await (await request("/evaluations?resourceId=profile-one")).json()).toMatchObject({ items: [{ id: "profile-run", resourceId: "profile-one" }], pagination: { total: 1 } });
  expect(await (await request("/evaluations/profile-run")).json()).toMatchObject({ item: { id: "profile-run", resourceId: "profile-one" } });
});

it("includes unrestricted Profiles in business filters without mixing in Guardrails or archived Profiles", async () => {
  const doc = storage.get(docKey());
  doc.state.entities.push(entity("archived", "Profile", "ISS", "CANCELED"));
  const res = await request("/profile-evaluation-candidates?bu=CBG&location=hk&agent=Employee&data=Financial%20data", "GET", undefined, "tech");
  expect(await res.json()).toMatchObject({
    items: [
      { id: "profile-one", kind: "Profile", attributes: { bu: "ALL", agent: "ALL", data: "ALL" } },
      { id: "hidden-record", unit: "RMG", kind: "Profile", attributes: { bu: "ALL", agent: "ALL", data: "ALL" } },
    ],
    pagination: { total: 2 },
  });
  const archived = await request("/profile-evaluation-candidates?status=CANCELED", "GET", undefined, "tech");
  expect(await archived.json()).toMatchObject({ items: [], pagination: { total: 0 } });
});

it("submits a Profile for evaluation, queues its evaluation job and filters the Tech workbench by business facets", async () => {
  const doc = storage.get(docKey());
  const profile = doc.state.entities[2];
  doc.authors["profile-one"] = "user";
  profile.sourcePending = false; profile.provider = "NeMo"; profile.refs = ["guard-one"];
  profile.attributes = { bu: "IBG", agent: "Customer", data: "Personal" }; profile.location = "SG";
  profile.deployed = null; profile.deployedRefs = [];
  const forbidden = await request("/profile-evaluation-candidates", "GET", undefined, "user");
  expect(forbidden.status).toBe(403);

  const requested = await request("/profiles/profile-one/evaluation-requests", "POST", { requestId: randomUUID(), expectedRevision: 4 }, "user");
  expect(requested.status).toBe(200);
  expect(await requested.json()).toMatchObject({ item: { id: "profile-one", status: "TEST READY" }, jobUrl: null });

  const candidates = await request("/profile-evaluation-candidates?status=TEST%20READY&unit=ISS&bu=IBG&location=SG&agent=Customer&data=Personal%20data", "GET", undefined, "tech");
  expect(candidates.status).toBe(200);
  expect(await candidates.json()).toMatchObject({ items: [{ id: "profile-one" }], pagination: { total: 1 } });
  const wrongFacet = await request("/profile-evaluation-candidates?unit=ISS&bu=CBG", "GET", undefined, "tech");
  expect(await wrongFacet.json()).toMatchObject({ items: [], pagination: { total: 0 } });

  // The Tech evaluation command queues work immediately and returns a pollable job URL.
  const revised = storage.get(docKey());
  Object.assign(revised.state.entities[0], { status: "DEPLOYED", deployed: 1, sourcePending: false });
  revised.bindings["guard-one@1"] = { released: true, policyId: "remote", publishedVersion: "v1", ruleIds: ["control"], rails: ["input"] };
  revised.jobs = {}; revised.bindings["profile-one@1"] = { guardrailId: "remote-profile", draftRevision: 3, draftSyncedAt: "2026-12-17T09:00:00Z" };
  const currentRevision = revised.revision;
  const body = { requestId: randomUUID(), expectedRevision: currentRevision, dataset: "Profile suite", evaluation };
  const started = await request("/profiles/profile-one/evaluations", "POST", body, "tech", {}, mockEnv);
  expect(started.status).toBe(202);
  const location = started.headers.get("Location")!;
  expect(location).toMatch(/^\/api\/nmgr\/v1\/jobs\/profile-one\?evaluation=/);
  expect(await started.json()).toMatchObject({ item: { id: "profile-one", status: "TEST READY" }, job: { status: "pending", provider: "NeMo" } });
  const job = await request(location.replace("/api/nmgr/v1", ""), "GET", undefined, "tech", {}, mockEnv);
  expect(job.status).toBe(200);
  expect(await job.json()).toMatchObject({ item: { resourceId: "profile-one", status: "pending", provider: "NeMo" } });
  expect((await request("/profiles/profile-one/evaluations", "POST", { ...body, expectedRevision: currentRevision + 1 }, "user", {}, mockEnv)).status).toBe(403);
});

it("lets another client create and trash a Guardrail, restore a fresh draft and purge the backup", async () => {
  const command = (expectedRevision: number) => ({ expectedRevision, requestId: randomUUID() });
  const create = await request("/guardrails", "POST", { ...command(4), draft: { ...draft, id: "api-control", name: "API control" } });
  expect(create.status).toBe(201);
  const path = "/guardrails/api-control";
  const created = await create.json();
  const removed = await (await request(path, "DELETE", command(created.revision))).json();
  expect(removed.item).toMatchObject({ id: "api-control", status: "CANCELED", canManageTrash: true });
  const trash = await (await request("/trash?kind=Guardrail")).json();
  expect(trash.items.map((e: any) => e.id)).toEqual(["api-control"]);
  expect((await request(path + "/restore", "POST", command(trash.revision), "tech")).status).toBe(403);
  const restored = await (await request(path + "/restore", "POST", command(trash.revision))).json();
  expect(restored.item).toMatchObject({ status: "DRAFT", version: 2, deployed: null, name: "API control" });
  expect((await (await request("/trash")).json()).items).toEqual([]);
  const again = await (await request(path, "DELETE", command(restored.revision))).json();
  const purge = (rev: number, ids = ["api-control"], actor = "user") => request("/trash/purge", "POST", { ...command(rev), ids }, actor);
  expect((await purge(trash.revision)).status).toBe(409);
  expect((await purge(again.revision, ["api-control", "guard-two"])).status).toBe(403);
  expect((await purge(again.revision, ["api-control"], "approver")).status).toBe(403);
  expect((await request(path)).status).toBe(200);
  expect((await purge(again.revision)).status).toBe(200);
  expect((await request(path)).status).toBe(404);
  expect((await request("/guardrails/guard-two")).status).toBe(200);
  expect(storage.get(docKey()).state.audit.some((entry: any) => entry.entity === "api-control")).toBe(true);
  expect(fetcher.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
});
it("protects external resources and permits only an approver to retire and restore a deployed Profile", async () => {
  const doc = storage.get(docKey())!;
  doc.state.entities.find((e: any) => e.id === "guard-one").imported = {
    available: false, remoteId: "external", checkedAt: "2026-11-05T00:00:00Z", policyBindings: [],
  };
  for (const role of ["user", "approver"]) {
    const remove = await request("/guardrails/guard-one", "DELETE", { expectedRevision: 4, requestId: randomUUID() }, role);
    expect(remove.status).toBe(403);
    const purge = await request("/trash/purge", "POST", { ids: ["guard-one"], expectedRevision: 4, requestId: randomUUID(), deleteUpstream: true }, role);
    expect(purge.status).toBe(403);
  }
  Object.assign(doc.state.entities.find((e: any) => e.id === "profile-one"), { status: "DEPLOYED", deployed: 1, signedBy: "Approver" });
  doc.authors["profile-one"] = "user";
  const path = "/profiles/profile-one";
  expect((await request(path, "DELETE", { expectedRevision: 4, requestId: randomUUID() })).status).toBe(409);
  const retired = await (await request(path, "DELETE", { expectedRevision: 4, requestId: randomUUID() }, "approver")).json();
  expect(retired.item).toMatchObject({ status: "DECOMMISSIONED", canManageTrash: true });
  const saved = await (await request(path + "/restore", "POST", { expectedRevision: retired.revision, requestId: randomUUID() }, "approver")).json();
  expect(saved.item).toMatchObject({ status: "DRAFT", deployed: null, version: 2 });
  expect(saved.item.signedBy).toBeUndefined();
  const trashed = await (await request(path, "DELETE", { expectedRevision: saved.revision, requestId: randomUUID() })).json();
  expect(trashed.item.canManageTrash).toBe(false);
  const purge = { ids: ["profile-one"], deleteUpstream: true, expectedRevision: trashed.revision, requestId: randomUUID() };
  expect((await request("/trash/purge", "POST", purge, "user")).status).toBe(403);
  expect((await request("/trash/purge", "POST", purge, "approver")).status).toBe(200);
});

it("allows linked backups to be restored in either order while protecting referenced rules from purge", async () => {
  const doc = storage.get(docKey())!;
  Object.assign(doc.state.entities.find((e: any) => e.id === "profile-one"), { status: "CANCELED", refs: ["guard-one"] });
  Object.assign(doc.state.entities.find((e: any) => e.id === "guard-one"), { status: "CANCELED" });
  doc.authors["profile-one"] = "user";
  const restored = await (await request("/profiles/profile-one/restore", "POST", { expectedRevision: 4, requestId: randomUUID() })).json();
  expect(restored.item).toMatchObject({ status: "DRAFT", refs: ["guard-one"] });
  const next = () => ({ expectedRevision: restored.revision, requestId: randomUUID() });
  expect((await request("/trash/purge", "POST", { ...next(), ids: ["guard-one"], deleteUpstream: true })).status).toBe(409);
  const rule = await request("/guardrails/guard-one/restore", "POST", next());
  expect((await rule.json()).item).toMatchObject({ status: "DRAFT", version: 2 });
});

it("uses the same NeMo creation receipts for REST edits and explicit Trash purges", async () => {
  const command = (expectedRevision: number) => ({ expectedRevision, requestId: randomUUID() });
  const original = fetcher.getMockImplementation()!;
  const path = "/guardrails/guard-one";
  const calls: string[] = [];
  let saved: any;
  await fetcher.withImplementation(async (url, init) => {
    const upstream = new URL(String(url)).pathname;
    if (!upstream.includes("/policies/")) return original(url, init);
    calls.push(String(init?.method) + " " + upstream);
    if (init?.method === "PUT") {
      const { definition, create } = JSON.parse(String(init.body));
      if (!create) throw new Error("Missing NeMo creation flag");
      saved = { id: definition.metadata.id, revision: 1, definition, published_version: null };
      return Response.json(saved);
    }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (calls.some(call => call.startsWith("DELETE "))) {
      return Response.json({ error: { code: "not_found", message: "Policy definition " + saved.id + " was not found." } }, { status: 404 });
    }
    return Response.json(saved);
  }, async () => {
    const edited = await (await request(path, "PUT", { ...command(4), draft })).json();
    expect(edited.item).toMatchObject({ id: "guard-one", status: "DRAFT" });
    const trash = await (await request(path, "DELETE", command(edited.revision))).json();
    expect(trash.item.cleanup).toEqual({ nemo: 1, f5: 0, unverified: false, busy: false, partial: false });
    const body = { ...command(trash.revision), ids: ["guard-one"] };
    expect((await request("/trash/purge", "POST", body)).status).toBe(409);
    expect(calls.some(c => c.startsWith("DELETE "))).toBe(false);
    const confirm = { ...body, deleteUpstream: true };
    expect((await request("/trash/purge", "POST", confirm)).status).toBe(200);
    expect((await request("/trash/purge", "POST", confirm)).status).toBe(200);
    expect(calls.slice(-3)).toEqual(["GET /api/v1/policies/" + saved.id + "/definition",
      "DELETE /api/v1/policies/" + saved.id, "GET /api/v1/policies/" + saved.id + "/definition"]);
    expect(calls.filter(c => c.startsWith("DELETE "))).toHaveLength(1);
  });
});
