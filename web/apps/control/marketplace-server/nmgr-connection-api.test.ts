import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({
  readDocument: vi.fn(async (_id: string): Promise<unknown> => undefined),
  writeDocument: vi.fn(async (_id: string, _value: unknown) => {}),
  close: vi.fn(),
  exclusive: async (fn: () => Promise<any>) => fn(),
}));
vi.mock("./storage/database", () => ({ openDatabase: async () => db }));
import { ConnectionStore } from "./nmgr-connection-store";
import {
  connectionApi as handleConnectionApi,
  nmgrRequest as handleNmgrRequest,
  v3RuntimeResponse as handleV3RuntimeResponse,
} from "./nmgr-connection-api";
import { assertOpenApiResponse, assertOpenApiSchema } from "./test-utils/openapi";
async function connectionApi(...args: Parameters<typeof handleConnectionApi>) { const response = await handleConnectionApi(...args); await assertOpenApiResponse(args[0], response); return response; }
async function nmgrRequest(...args: Parameters<typeof handleNmgrRequest>) { const response = await handleNmgrRequest(...args); await assertOpenApiResponse(args[0], response); return response; }
async function v3RuntimeResponse(...args: Parameters<typeof handleV3RuntimeResponse>) { const response = await handleV3RuntimeResponse(...args); assertOpenApiSchema(response.ok ? "RuntimeStatus" : "ErrorResponse", await response.clone().json()); return response; }
const env = {
  GUARD_API_URL: "https://nemo.private/api/v1",
  GUARD_API_TOKEN: "secret-business-token",
  MARKETPLACE_DATABASE_URL:
    "postgres://app:private-password@db.private/marketplace",
};
const identity = vi.fn<typeof fetch>(async () =>
  Response.json({ userId: "real-nemo-user", role: "user" }),
);
const dirs: string[] = [];
async function store() {
  const dir = await mkdtemp(join(tmpdir(), "nmgr-settings-"));
  dirs.push(dir);
  return new ConnectionStore(dir);
}
const request = (path: string, role?: string) =>
  new Request(`https://ui.internal/api/nmgr/${path}`, {
    headers: role ? { "X-Marketplace-Role": role } : {},
  });
const save = (body: unknown, origin = "https://ui.internal") =>
  new Request("https://ui.internal/api/nmgr/connection", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const testConnection = (target: string, settings = {}) => new Request("https://ui.internal/api/nmgr/connection/test", {
  method: "POST", headers: { Origin: "https://ui.internal", "Content-Type": "application/json" },
  body: JSON.stringify({ target, settings }),
});

it("lets strict Tech manage exact browser origins and keeps external resource requests authenticated", async () => {
  const saved = await store();
  const external = "https://portal.internal:8443";
  const deploymentOrigin = "https://deployment-portal.internal";
  const runtime = { ...env, MARKETPLACE_DATA_MODE: "live", MARKETPLACE_V3_DEMO: "false",
    MARKETPLACE_PUBLIC_ORIGIN: "https://ui.internal",
    MARKETPLACE_ALLOWED_BROWSER_ORIGINS: JSON.stringify([deploymentOrigin]),
    MARKETPLACE_V2_ACCOUNTS_JSON: JSON.stringify({ tech: { name: "Tech", role: "IT Admin", unit: "ISS" }, user: { name: "User", role: "User", unit: "ISS" } }) };
  const authenticate = vi.fn<typeof fetch>(async (_url, init) => {
    const userId = new Headers(init?.headers).get("authorization")?.slice(7);
    return Response.json({ userId, role: "user", effectivePermissions: { policies: "write", guardrails: "write" } });
  });
  const policy = (token: string, origins: string[], origin = runtime.MARKETPLACE_PUBLIC_ORIGIN) => new Request("https://ui.internal/api/nmgr/connection/allowed-origins", {
    method: "PUT", headers: { Origin: origin, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ origins }),
  });
  const call = (req: Request, deployment = runtime) => req.method === "OPTIONS"
    ? handleNmgrRequest(req, deployment, authenticate, saved)
    : nmgrRequest(req, deployment, authenticate, saved);
  expect((await call(policy("user", [external]))).status).toBe(403);
  expect((await call(policy("tech", ["*"]))).status).toBe(422);
  expect((await call(policy("tech", [external], external))).status).toBe(403);
  expect((await call(policy("tech", [external]), { ...runtime, MARKETPLACE_V3_DEMO: "true" })).status).toBe(403);
  expect(db.writeDocument).not.toHaveBeenCalled();
  expect((await call(policy("tech", [external]))).status).toBe(200);
  const [document, config] = db.writeDocument.mock.calls[0]!;
  let current = config;
  db.readDocument.mockImplementation(async key => key === document ? current : undefined);
  const status = await call(new Request("https://ui.internal/api/nmgr/connection/allowed-origins", { headers: { Authorization: "Bearer tech" } }));
  expect(await status.json()).toEqual({ origins: [external], deploymentOrigins: [deploymentOrigin], source: "saved" });
  const resource = "https://ui.internal/api/nmgr/v1/profiles";
  const preflight = (origin: string, headers = "authorization") => new Request(resource, { method: "OPTIONS", headers: {
    Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": headers, "Sec-Fetch-Site": "cross-site",
  } });
  const approved = await call(preflight(external));
  expect(approved.status).toBe(204);
  expect(approved.headers.get("Access-Control-Allow-Origin")).toBe(external);
  expect(approved.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  expect((await call(preflight("https://portal.internal"))).status).toBe(403);
  expect((await call(preflight(deploymentOrigin))).status).toBe(403);
  expect((await call(preflight(external, "x-marketplace-role"))).status).toBe(403);
  const fromPortal = (token?: string) => new Request(resource, { headers: { Origin: external, "Sec-Fetch-Site": "cross-site", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  expect((await call(fromPortal())).status).toBe(401);
  const list = await call(fromPortal("user"));
  expect(list.status).toBe(200);
  expect(list.headers.get("Access-Control-Allow-Origin")).toBe(external);
  expect((await call(fromPortal("user"), { ...runtime, MARKETPLACE_V3_DEMO: "true" })).status).toBe(403);
  const clear = await call(policy("tech", []));
  expect(clear.status).toBe(200);
  current = db.writeDocument.mock.lastCall![1];
  expect((await call(preflight(external))).status).toBe(403);
  expect((await call(preflight(deploymentOrigin))).status).toBe(403);

  const restore = await call(new Request("https://ui.internal/api/nmgr/connection/allowed-origins", {
    method: "DELETE", headers: { Origin: runtime.MARKETPLACE_PUBLIC_ORIGIN, Authorization: "Bearer tech" },
  }));
  expect(restore.status).toBe(200);
  expect(await restore.json()).toEqual({ origins: [deploymentOrigin], deploymentOrigins: [deploymentOrigin], source: "deployment" });
  current = db.writeDocument.mock.lastCall![1];
  expect((await call(preflight(deploymentOrigin))).status).toBe(204);
  expect((await call(preflight(external))).status).toBe(403);
  expect((await call(preflight(deploymentOrigin), { ...runtime, MARKETPLACE_ALLOWED_BROWSER_ORIGINS: '["*"]' })).status).toBe(503);
});

it("restores an encrypted connection backup without exposing secrets or replacing settings on failure", async () => {
  const saved = await store();
  const fallback = { nemoUrl: env.GUARD_API_URL, nemoToken: env.GUARD_API_TOKEN, databaseUrl: env.MARKETPLACE_DATABASE_URL };
  await saved.save(fallback);
  const response = await nmgrRequest(request("connection/backup"), {}, identity, saved);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const backup = await response.json();
  expect(JSON.stringify(backup)).not.toContain(fallback.nemoToken);
  expect(JSON.stringify(backup)).not.toContain("private-password");
  const restore = (body: unknown) => new Request("https://ui.internal/api/nmgr/connection/backup", {
    method: "POST", headers: { Origin: "https://ui.internal", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const replacement = { ...fallback, workspaceId: "other-workspace" };
  await saved.save(replacement);
  expect((await nmgrRequest(restore({ ...backup, data: "AAAA" }), {}, identity, saved)).status).toBe(422);
  expect(await saved.read()).toEqual(replacement);
  const rejected = vi.fn<typeof fetch>(async () => Response.json({}, { status: 401 }));
  expect((await nmgrRequest(restore(backup), {}, rejected, saved)).ok).toBe(false);
  expect(await saved.read()).toEqual(replacement);
  expect((await nmgrRequest(restore(backup), {}, identity, await store())).status).toBe(422);
  await saved.clear();
  expect((await nmgrRequest(restore(backup), {}, identity, saved)).status).toBe(200);
  expect(await saved.read()).toEqual(fallback);

  await saved.save({ nemoToken: fallback.nemoToken });
  const partial = await nmgrRequest(request("connection/backup"), env, identity, saved);
  const moved = { ...env, GUARD_API_URL: "https://other-nemo.private/api/v1" };
  const upstream = vi.fn<typeof fetch>(async () => Response.json({ userId: "real-nemo-user", role: "user" }));
  const blocked = await nmgrRequest(restore(await partial.json()), moved, upstream, saved);
  expect(blocked.status).toBe(422);
  expect((await blocked.json()).error.code).toBe("connection_backup_destination_changed");
  expect(upstream).not.toHaveBeenCalled();
});

it("tests NeMo URL without a token or database and never saves the candidate", async () => {
  const saved = await store();
  const response = await nmgrRequest(testConnection("nemoUrl", { nemoUrl: env.GUARD_API_URL }), {},
    async (_url, init) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
    }, saved);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, target: "nemoUrl", httpStatus: 401 });
  expect(await saved.read()).toBeNull();
});
it.each([true, false])("accepts same-origin requests through an ingress that rewrites Host (pinned origin: %s)", async pinned => {
  const saved = await store();
  const publicOrigin = "https://ui.internal";
  const runtime = { ...env, MARKETPLACE_V3_DEMO: "true", ...(pinned ? { MARKETPLACE_PUBLIC_ORIGIN: publicOrigin } : {}) };
  const proxy = "http://marketplace-service:8080";
  const headers = { Origin: publicOrigin, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
  const probe = (requestHeaders: HeadersInit = headers) => new Request(`${proxy}/api/nmgr/connection/test`, {
    method: "POST", headers: requestHeaders,
    body: JSON.stringify({ target: "nemoUrl", settings: { nemoUrl: env.GUARD_API_URL } }),
  });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({}, { status: 401 }));
  const success = await nmgrRequest(probe(), runtime, fetcher, saved);
  expect(success.status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const rejectedHeaders = [
    { ...headers, "Sec-Fetch-Site": "cross-site" },
    { ...headers, Origin: "null" },
    pinned
      ? { ...headers, Origin: "https://untrusted.internal" }
      : { ...headers, Origin: "https://other.ui.internal", "Sec-Fetch-Site": "same-site" },
  ];
  if (!pinned) {
    const forwardedOnly = new Headers({ Origin: publicOrigin, "Content-Type": "application/json", "X-Forwarded-Host": "ui.internal", "X-Forwarded-Proto": "https" });
    const response = await nmgrRequest(probe(forwardedOnly), runtime, fetcher, saved);
    expect(response.status).toBe(403);
  }
  for (const rejected of rejectedHeaders) {
    const response = await nmgrRequest(probe(rejected), runtime, fetcher, saved);
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("origin_mismatch");
  }
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await saved.read()).toBeNull();
  const workspace = await nmgrRequest(new Request(`${proxy}/api/nmgr/workspace`, { headers }), runtime, identity, saved);
  expect(workspace.status).toBe(200);
});
it("saves a first Evaluate URL from V3 with empty deployment settings and verifies it before committing", async () => {
  const saved = await store();
  const address = "https://eval.example.invalid";
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(address + "/api/v1/evaluations/targets?limit=1");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(init?.redirect).toBe("manual");
    return Response.json({ items: [], total: 0 });
  });
  expect((await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: address }), {}, fetcher, saved)).status).toBe(200);
  expect(await saved.read()).toBeNull();
  const submit = () => new Request("https://ui.internal/api/nmgr/connection/evaluation", {
    method: "POST", headers: { Origin: "https://ui.internal", "Content-Type": "application/json" }, body: JSON.stringify({ evaluationUrl: address }),
  });
  expect((await nmgrRequest(submit(), {}, fetcher, saved)).status).toBe(200);
  expect(await saved.read()).toMatchObject({ evaluationUrl: address });
  const status = await (await nmgrRequest(request("connection"), {}, fetcher, saved)).json();
  expect(status).toMatchObject({ configured: { evaluationUrl: true }, evaluationPolicy: { manualSetup: true } });
  for (const url of ["http://eval.example.invalid", "https://127.0.0.1", "https://localhost", "https://[::1]", "https://169.254.169.254"]) {
    expect((await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: url }), {}, fetcher, saved)).status).toBe(422);
  }
  for (const policy of [{ MARKETPLACE_EVALUATION_URL: "invalid" }, { MARKETPLACE_EVALUATION_ALLOWED_URLS: "invalid" }]) {
    expect((await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: address }), policy, fetcher, saved)).status).toBe(422);
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("distinguishes a probe reaching the wrong API route from upstream connection failures", async () => {
  const saved = await store();
  const address = "https://evaluation-ui.internal/api/v1/evaluations";
  const probe = () => testConnection("evaluationUrl", { evaluationUrl: address });
  const upstream = vi.fn<typeof fetch>(async () => new Response("<html>private login page</html>", { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  const envWithDefault = { MARKETPLACE_EVALUATION_URL: address };
  const html = await nmgrRequest(probe(), envWithDefault, upstream, saved);
  expect((await html.json()).error).toMatchObject({
    code: "evaluation_response_invalid", details: { httpStatus: 200, contentType: "text/html" },
  });
  expect(upstream).toHaveBeenCalledExactlyOnceWith(address + "/targets?limit=1", expect.objectContaining({ redirect: "manual" }));
  const configured = await (await nmgrRequest(request("connection"), envWithDefault, upstream, saved)).json();
  expect(configured.evaluationLogs[0]).toMatchObject({ stage: "response", upstreamStatus: 200, contentType: "text/html" });
  expect(JSON.stringify(configured.evaluationLogs)).not.toContain("private login page");

  upstream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://sso.internal/login?secret=private" } }));
  const redirected = await nmgrRequest(probe(), envWithDefault, upstream, saved);
  expect((await redirected.json()).error).toMatchObject({ code: "evaluation_redirect", details: { httpStatus: 302 } });
  upstream.mockRejectedValueOnce(new Error("fetch failed", { cause: Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" }) }));
  const unreachable = await nmgrRequest(probe(), envWithDefault, upstream, saved);
  expect((await unreachable.json()).error).toMatchObject({ code: "evaluation_unreachable" });
  const latest = await (await nmgrRequest(request("connection"), envWithDefault, upstream, saved)).json();
  expect(latest.evaluationLogs.slice(0, 2)).toMatchObject([
    { stage: "network", networkCode: "ENOTFOUND" },
    { stage: "upstream", upstreamStatus: 302 },
  ]);
  expect(JSON.stringify(latest.evaluationLogs)).not.toContain("sso.internal");

  upstream.mockResolvedValueOnce(Response.json({ items: [], total: 0 }));
  expect((await nmgrRequest(probe(), envWithDefault, upstream, saved)).status).toBe(200);
  expect(await saved.read()).toBeNull();
});

it("tests an approved Evaluate address without NeMo, writes no settings, and returns a sanitized activity log", async () => {
  const saved = await store();
  const settings = { MARKETPLACE_EVALUATION_ALLOWED_URLS: "https://eval.internal" };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe("https://eval.internal/api/v1/evaluations/targets?limit=1");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("Authorization")).toBeNull();
    return Response.json({ total: 1, items: [{ id: "guard-one", private: "omitted contents" }] });
  });
  expect((await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: "https://eval.internal" }), settings, fetcher, saved)).status).toBe(200);
  const rejected = await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: "https://other.internal" }), settings, fetcher, saved);
  expect(rejected.status).toBe(422);
  expect((await rejected.json()).error.code).toBe("evaluation_url_not_allowed");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await saved.read()).toBeNull();
  const status = await (await nmgrRequest(request("connection"), settings, fetcher, saved)).json();
  expect(status.evaluationLogs).toMatchObject([{ action: "test", status: 422, code: "evaluation_url_not_allowed", requestId: expect.any(String) }, { action: "test", status: 200 }]);
  expect(JSON.stringify(status.evaluationLogs)).not.toMatch(/other\.internal|omitted contents/);
});
it("pins an Evaluate deployment Token to its URL and saves only a validated Evaluate connection", async () => {
  const saved = await store();
  const settings = { ...env, MARKETPLACE_EVALUATION_URL: "https://eval.internal", MARKETPLACE_EVALUATION_ALLOWED_URLS: "https://other.internal", MARKETPLACE_EVALUATION_TOKEN: "server-eval-only" };
  let bad = true;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/account/identity")) return identity(url, init);
    expect(String(url)).toBe("https://eval.internal/api/v1/evaluations/targets?limit=1");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer server-eval-only");
    return bad ? Response.json({ detail: "upstream body must not be logged" }, { status: 403 }) : Response.json({ items: [], total: 0 });
  });
  const other = await nmgrRequest(testConnection("evaluationUrl", { evaluationUrl: "https://other.internal" }), settings, fetcher, saved);
  expect((await other.json()).error.code).toBe("evaluation_token_destination");
  expect(fetcher).not.toHaveBeenCalled();
  const blocked = await nmgrRequest(save({ evaluationUrl: "https://eval.internal" }), settings, fetcher, saved);
  expect(blocked.status).toBe(502);
  expect((await blocked.json()).error.code).toBe("evaluation_credentials");
  expect(await saved.read()).toBeNull();
  bad = false;
  expect((await nmgrRequest(save({ evaluationUrl: "https://eval.internal" }), settings, fetcher, saved)).status).toBe(200);
  expect(await saved.read()).toEqual({ evaluationUrl: "https://eval.internal" });
  const status = await (await nmgrRequest(request("connection"), settings, fetcher, saved)).json();
  expect(status.configured.evaluationUrl).toBe(true);
  expect(status.evaluationLogs).toMatchObject([{ action: "save", status: 200 }, { action: "save", status: 502, code: "evaluation_credentials" }, { action: "test", status: 422, code: "evaluation_token_destination" }]);
  expect(JSON.stringify(status)).not.toMatch(/server-eval-only|upstream body/);
});
it("switches between a deployment URL and an explicit Evaluate fallback without checking or replacing NeMo and database settings", async () => {
  const saved = await store();
  const otherSettings = { databaseUrl: "postgres://test:test@db.private/marketplace", nemoUrl: "https://nemo.private/api/v1", nemoToken: "existing-private-token" };
  await saved.save(otherSettings);
  const settings = { MARKETPLACE_EVALUATION_URL: "https://primary.internal", MARKETPLACE_EVALUATION_ALLOWED_URLS: "https://backup.internal" };
  const fetcher = vi.fn<typeof fetch>(async url => {
    expect(String(url)).toBe("https://backup.internal/api/v1/evaluations/targets?limit=1");
    return Response.json({ items: [], total: 0 });
  });
  const modify = (method: string, revision?: string, body?: object) =>
    new Request("https://ui.internal/api/nmgr/connection/evaluation", { method, headers: {
      Origin: "https://ui.internal", "Content-Type": "application/json",
      ...(revision ? { "X-Marketplace-Connection": revision } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const current = () => nmgrRequest(request("connection"), settings, fetcher, saved).then(response => response.json());
  const before = await current();
  expect(before.values.evaluationUrl).toMatchObject({ overridden: false, effective: { preview: "https://primary.internal/api/v1/evaluations" } });
  const fallback = await nmgrRequest(modify("POST", before.connectionRevision, { evaluationUrl: "https://backup.internal", evaluationTls: "verify" }), settings, fetcher, saved);
  expect(fallback.status).toBe(200);
  expect(await saved.read()).toEqual({ ...otherSettings, evaluationUrl: "https://backup.internal", evaluationTls: "verify" });
  const active = await current();
  expect(active.advanced).toMatchObject({ evaluationTls: "verify", f5Tls: "skip" });
  expect(active.values.evaluationUrl).toMatchObject({ overridden: true, effective: { preview: "https://backup.internal/api/v1/evaluations" } });
  expect((await nmgrRequest(modify("DELETE", before.connectionRevision), settings, fetcher, saved)).status).toBe(409);
  expect((await nmgrRequest(modify("DELETE", active.connectionRevision), settings, fetcher, saved)).status).toBe(200);
  expect(await saved.read()).toEqual(otherSettings);
  expect((await current()).values.evaluationUrl).toEqual(before.values.evaluationUrl);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

const runner = "http://127.0.0.1:18097/api/v1/evaluations";
const switchable = {
  ...env, MARKETPLACE_V3_DEMO: "true", MARKETPLACE_PUBLIC_ORIGIN: "https://ui.internal",
  MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "true",
};
const switchMode = (connectionRevision: string, evaluationMode = "mock", token?: string, extra = {}) =>
  new Request("https://ui.internal/api/nmgr/connection", {
    method: "PUT", headers: { Origin: "https://ui.internal", "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : { "X-Marketplace-Role": "IT Admin" }) },
    body: JSON.stringify({ evaluationMode, connectionRevision, ...extra }),
  });
const mockFetcher = () => vi.fn<typeof fetch>(async (url, init) => {
  if (String(url).endsWith("/account/identity")) {
    const userId = new Headers(init?.headers).get("authorization")?.slice(7) || "demo";
    return Response.json({ userId, role: "user", effectivePermissions: {
      policies: "write", guardrails: userId === "reader" ? "read" : "write",
    } });
  }
  throw new Error("Unexpected evaluation request.");
});

it.each([undefined, "User", "User Admin"])("denies a mode change outside the Tech workbench (role %s)", async role => {
  const saved = await store(), fetcher = mockFetcher();
  const { connectionRevision, evaluationMockAvailable } = await (await nmgrRequest(request("connection", role), switchable, fetcher, saved)).json();
  expect(evaluationMockAvailable).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
  const change = switchMode(connectionRevision);
  if (role) change.headers.set("X-Marketplace-Role", role);
  else change.headers.delete("X-Marketplace-Role");
  expect((await nmgrRequest(change, switchable, fetcher, saved)).status).toBe(403);
  expect(await saved.evaluationMode()).toBe("real");
});

it("lets Tech switch evaluation independently and restores the original provider, database and real Evaluation settings", async () => {
  const saved = await store();
  const original = {
    nemoUrl: env.GUARD_API_URL, nemoToken: env.GUARD_API_TOKEN, nemoTls: "verify" as const,
    f5Url: "https://f5.internal/backend/v1", f5Token: "test-f5-token", f5AdminIds: "test-admin", f5Tls: "skip" as const,
    workspaceId: "preserved", databaseUrl: env.MARKETPLACE_DATABASE_URL,
    evaluationUrl: "https://real.internal", evaluationTls: "verify" as const,
  };
  await saved.save(original);
  const fetcher = mockFetcher();
  const call = (req: Request) => nmgrRequest(req, switchable, fetcher, saved);
  const real = await (await call(request("connection", "IT Admin"))).json();
  expect(real).toMatchObject({ evaluationMock: false, evaluationMockAvailable: true, evaluationModeOnly: false });
  const response = await call(switchMode(real.connectionRevision));
  expect(response.status).toBe(200);
  const mock = await response.json();
  expect(mock).toMatchObject({ evaluationMock: true, evaluationMockAvailable: true, evaluationModeOnly: false });
  expect(mock.configured.evaluationUrl).toBe(false);
  expect(mock.values.evaluationUrl.effective.preview).toBeFalsy();
  expect(JSON.stringify(mock)).not.toContain("real.internal");
  expect(mock.connectionRevision).not.toBe(real.connectionRevision);
  for (const key of ["nemoUrl", "nemoToken", "databaseUrl", "workspaceId", "f5Url", "f5Token", "f5AdminIds"]) {
    expect(mock.values[key]).toEqual(real.values[key]);
  }
  expect(await saved.read()).toEqual(original);
  expect(await saved.evaluationMode()).toBe("mock");
  expect(await (await v3RuntimeResponse(request("workspace"), switchable, saved)).json())
    .toMatchObject({ evaluationMock: true, independentEvaluation: true, connectionRevision: mock.connectionRevision });
  const stale = await call(switchMode(real.connectionRevision, "real"));
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe("connection_changed");
  expect(await saved.evaluationMode()).toBe("mock");
  const restored = await call(switchMode(mock.connectionRevision, "real"));
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ evaluationMock: false, values: real.values, advanced: real.advanced });
  expect(await saved.read()).toEqual(original);
  expect(await saved.evaluationMode()).toBe("real");
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/account/identity"))).toBe(true);
  expect(db.writeDocument).not.toHaveBeenCalled();
});

it("allows only authenticated Tech with write permission in strict mode and never contacts Evaluation while switching", async () => {
  const saved = await store(), fetcher = mockFetcher();
  const tech = { name: "Tech", role: "IT Admin", unit: "ISS" };
  const strict = { ...switchable, MARKETPLACE_DATA_MODE: "live", MARKETPLACE_V3_DEMO: "false",
    MARKETPLACE_V2_ACCOUNTS_JSON: JSON.stringify({ tech, reader: tech, user: { ...tech, role: "User" } }),
    MARKETPLACE_EVALUATION_URL: "https://real.internal/api/v1/evaluations",
    MARKETPLACE_EVALUATION_TOKEN: "real-evaluation-api-token-for-tests", MARKETPLACE_EVALUATION_PROJECT_ID: "real-project",
  };
  const call = (req: Request) => nmgrRequest(req, strict, fetcher, saved);
  const get = async (token: string) => (await call(new Request(request("connection"), {
    headers: { Authorization: "Bearer " + token },
  }))).json();
  for (const token of ["user", "reader"]) {
    const limited = await get(token);
    expect(limited.evaluationMockAvailable).toBe(false);
    const denied = switchMode(limited.connectionRevision, "mock", token);
    denied.headers.set("X-Marketplace-Role", "IT Admin");
    expect((await call(denied)).status).toBe(403);
  }
  const real = await get("tech");
  expect(real).toMatchObject({ evaluationModeOnly: true, evaluationMockAvailable: true, manualConfiguration: false });
  expect((await call(switchMode(real.connectionRevision))).status).toBe(401);
  expect(await saved.evaluationMode()).toBe("real");
  expect(fetcher.mock.calls.every(([url]) => !String(url).startsWith(runner))).toBe(true);
  const response = await call(switchMode(real.connectionRevision, "mock", "tech"));
  expect(response.status).toBe(200);
  const mock = await response.json();
  expect(mock).toMatchObject({ evaluationModeOnly: true, evaluationMock: true });
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/account/identity"))).toBe(true);
  expect(mock.configured.evaluationUrl).toBe(false);
  expect(JSON.stringify(mock)).not.toContain(strict.MARKETPLACE_EVALUATION_TOKEN);
  expect(JSON.stringify(mock)).not.toContain("real.internal");
  const restored = await call(switchMode(mock.connectionRevision, "real", "tech"));
  expect(restored.status).toBe(200);
  expect(await restored.json()).toMatchObject({ evaluationMock: false, values: real.values });
});

it("rejects disabled, foreign-origin and mixed-setting mode changes before any upstream call", async () => {
  const saved = await store(), fetcher = mockFetcher();
  const revision = "a".repeat(64);
  const call = (req: Request, settings = switchable) => nmgrRequest(req, settings, fetcher, saved);
  expect((await call(switchMode(revision), { ...switchable, MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "false" })).status).toBe(403);
  const otherOrigin = switchMode(revision);
  otherOrigin.headers.set("Origin", "https://another.internal");
  expect((await call(otherOrigin)).status).toBe(403);
  for (const bad of [switchMode(revision, "other"), switchMode(""),
    switchMode(revision, "mock", undefined, { f5Url: "https://unrelated.internal" })]) {
    expect((await call(bad)).status).toBe(422);
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(await saved.evaluationMode()).toBe("real");
});

it("ignores process mode overrides and disables the saved mock when the deployment flag is removed", async () => {
  const saved = await store(), fetcher = mockFetcher();
  const settings = { ...switchable, MARKETPLACE_EVALUATION_MODE: "mock", MARKETPLACE_EVALUATION_MOCK: "true" };
  const read = async (deployment: NodeJS.ProcessEnv) => (await v3RuntimeResponse(request("workspace"), deployment, saved)).json();
  const real = await read(settings);
  expect(real).toMatchObject({ evaluationMock: false, independentEvaluation: false });
  const result = await nmgrRequest(switchMode(real.connectionRevision), settings, fetcher, saved);
  expect(result.status).toBe(200);
  expect(await read({ ...settings, MARKETPLACE_EVALUATION_MODE: "real" })).toMatchObject({ evaluationMock: true, independentEvaluation: true });
  expect(await read({ ...settings, MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "false" }))
    .toMatchObject({ evaluationMock: false, evaluationMockAvailable: false, independentEvaluation: false });
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/account/identity"))).toBe(true);
});

it("keeps old loopback settings out of Real Evaluation and lets Tech return to Real without a configured URL", async () => {
  const saved = await store(), fetcher = mockFetcher();
  await saved.save({ evaluationUrl: runner });
  const call = (req: Request) => nmgrRequest(req, switchable, fetcher, saved);
  const initial = await (await call(request("connection"))).json();
  expect(initial.values.evaluationUrl.effective.status).toBe("invalid");
  const mock = await (await call(switchMode(initial.connectionRevision))).json();
  expect(mock.evaluationMock).toBe(true);
  const result = await call(switchMode(mock.connectionRevision, "real"));
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ evaluationMock: false, configured: { evaluationUrl: false } });
  expect((await (await v3RuntimeResponse(request("workspace"), switchable, saved)).json()).independentEvaluation).toBe(false);
  expect(await saved.read()).toEqual({ evaluationUrl: runner });
});

it.each([
  { providerReviews: { g: { candidates: [{ job: { status: "pending" } }] } } },
  { jobs: { g: { status: "pending" } } },
  { jobs: { g: { status: "uncertain", inflight: "deploy" } } },
])("blocks switching while candidate or release work is in progress (%#)", async document => {
  const saved = await store(), fetcher = mockFetcher();
  const real = await (await nmgrRequest(request("connection"), switchable, fetcher, saved)).json();
  db.readDocument.mockResolvedValue(document);
  const result = await nmgrRequest(switchMode(real.connectionRevision), switchable, fetcher, saved);
  expect(result.status).toBe(409);
  expect(fetcher.mock.calls.every(([url]) => !String(url).startsWith(runner))).toBe(true);
  expect(await saved.evaluationMode()).toBe("real");
});

it.each(["command", "switch"])("serializes workspace writes with mode changes when %s is already in flight", async first => {
  const saved = await store(), fetcher = mockFetcher();
  const call = (req: Request) => nmgrRequest(req, switchable, fetcher, saved);
  const { connectionRevision } = await (await call(request("connection"))).json();
  const command = new Request("https://ui.internal/api/nmgr/commands", {
    method: "POST", headers: { Origin: "https://ui.internal", "Content-Type": "application/json" }, body: "{}",
  });
  const mode = switchMode(connectionRevision);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  fetcher.mockImplementationOnce(async () => {
    await paused;
    return Response.json({ userId: "demo", role: "user" });
  });
  const inflight = call(first === "command" ? command : mode);
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const concurrent = await call(first === "command" ? mode : command);
    expect(concurrent.status).toBe(409);
    expect((await concurrent.json()).error.code).toBe("evaluation_mode_busy");
    expect(await saved.evaluationMode()).toBe("real");
  } finally {
    release();
    await inflight;
  }
  // The rejected command must not leave the lock held, even on a validation error.
  if (first === "command") expect((await call(switchMode(connectionRevision))).status).toBe(200);
  expect(await saved.evaluationMode()).toBe("mock");
});

it("blocks external probes and changes to the saved Evaluation URL while built-in Evaluation is active", async () => {
  const saved = await store();
  await saved.saveEvaluationMode("mock");
  const original = { evaluationUrl: "https://real.internal", evaluationTls: "verify" as const,
    nemoUrl: "https://nemo.internal/api/v1", nemoToken: "test-nemo-token",
    f5Url: "https://f5.internal/backend/v1", f5Token: "test-f5-token", workspaceId: "preserved" };
  await saved.save(original);
  const settings = { ...switchable, MARKETPLACE_EVALUATION_TOKEN: "real-only", MARKETPLACE_EVALUATION_PROJECT_ID: "real-project" };
  const fetcher = mockFetcher();
  const mock = await (await nmgrRequest(request("connection"), settings, fetcher, saved)).json();
  expect(mock.evaluationMock).toBe(true);
  expect(mock.configured.evaluationUrl).toBe(false);
  expect(mock.values.f5Url.effective.preview).toBe(original.f5Url);
  expect(mock.values.nemoUrl.effective.preview).toBe(original.nemoUrl);
  expect((await nmgrRequest(testConnection("evaluationUrl"), settings, fetcher, saved)).status).toBe(409);
  const restore = new Request("https://ui.internal/api/nmgr/connection/evaluation", { method: "DELETE", headers: { Origin: "https://ui.internal" } });
  const replace = new Request(restore.url, { method: "POST", headers: { Origin: "https://ui.internal", "Content-Type": "application/json" },
    body: JSON.stringify({ evaluationUrl: "https://another.internal" }) });
  for (const change of [save({ evaluationUrl: original.evaluationUrl }), testConnection("evaluationUrl", original), replace, restore]) {
    expect((await nmgrRequest(change, settings, fetcher, saved)).status).toBe(409);
  }
  expect(await saved.read()).toEqual(original);
  expect((await nmgrRequest(save({ nemoTls: "verify" }), settings, identity, saved)).status).toBe(200);
  expect(await saved.read()).toEqual({ ...original, nemoTls: "verify" });
  const real = await (await nmgrRequest(request("connection"), env, fetcher, saved)).json();
  expect(real.evaluationMock).toBe(false);
  expect(real.connectionRevision).not.toBe(mock.connectionRevision);
  expect(real.values.evaluationUrl).toMatchObject({ overridden: true, effective: { preview: original.evaluationUrl + "/api/v1/evaluations" } });
  expect(real.advanced.evaluationTls).toBe("verify");
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps V3 online when a saved fallback is no longer approved, without silently using the deployment backend", async () => {
  const saved = await store();
  await saved.save({ evaluationUrl: "https://retired.internal", workspaceId: "kept" });
  const settings = { ...env, MARKETPLACE_EVALUATION_URL: "https://primary.internal" };
  const status = await (await nmgrRequest(request("connection"), settings, identity, saved)).json();
  expect(status.values.evaluationUrl).toMatchObject({ overridden: true, effective: { status: "invalid", code: "evaluation_fallback_unavailable" } });
  expect((await (await v3RuntimeResponse(request("workspace"), settings, saved)).json()).independentEvaluation).toBe(false);
  expect((await nmgrRequest(request("workspace", "IT Admin"), settings, identity, saved)).status).toBe(200);
  const restore = new Request("https://ui.internal/api/nmgr/connection/evaluation", { method: "DELETE", headers: { Origin: "https://ui.internal" } });
  expect((await nmgrRequest(restore, settings, identity, saved)).status).toBe(200);
  expect(await saved.read()).toEqual({ workspaceId: "kept" });
  expect((await (await v3RuntimeResponse(request("workspace"), settings, saved)).json()).independentEvaluation).toBe(true);
});
it("tests Token independently, rejects HTML and does not accept identity without policies/guardrails write access", async () => {
  const saved = await store();
  for (const upstream of [new Response("<html>login</html>", { headers: { "Content-Type": "text/html" } }), Response.json({ userId: "u", effectivePermissions: { policies: "read" } })]) {
    const response = await nmgrRequest(testConnection("nemoToken"), { GUARD_API_URL: env.GUARD_API_URL, GUARD_API_TOKEN: env.GUARD_API_TOKEN }, async () => upstream, saved);
    expect(response.ok).toBe(false);
    expect((await response.json()).error.component).toBe("nemo");
  }
  const success = await nmgrRequest(testConnection("nemoToken"), { GUARD_API_URL: env.GUARD_API_URL, GUARD_API_TOKEN: env.GUARD_API_TOKEN },
    async () => Response.json({ userId: "u", effectivePermissions: { policies: "write", guardrails: "write" } }), saved);
  expect(success.status).toBe(200);
  expect(await saved.read()).toBeNull();
});
it("retains nested connection errors in both response and log, with credentials redacted", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  const response = await nmgrRequest(testConnection("nemoToken"), env, async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ECONNREFUSED token=${env.GUARD_API_TOKEN}`), { code: "ECONNREFUSED", syscall: "connect" }) });
  }, saved);
  const body = await response.json();
  expect(body.error).toMatchObject({ component: "nemo", details: { causes: expect.arrayContaining([expect.objectContaining({ code: "ECONNREFUSED" })]) } });
  expect(JSON.stringify(log.mock.calls)).toContain("ECONNREFUSED");
  expect(JSON.stringify([body, log.mock.calls])).not.toContain(env.GUARD_API_TOKEN);
});
it("does not forward existing tokens to changed probe destinations", async () => {
  const response = await nmgrRequest(testConnection("nemoToken", { nemoUrl: "https://other.test/api/v1" }), env, identity, await store());
  expect(response.status).toBe(422);
  expect(identity).not.toHaveBeenCalled();
});
it("ignores unrelated changed URLs when an external UI submits its complete form for a single probe", async () => {
  const response = await nmgrRequest(testConnection("databaseUrl", { databaseUrl: "invalid-db-url", nemoUrl: "https://changed.test/api/v1", f5Url: "https://changed-f5.test/backend/v1" }), env, identity, await store());
  expect((await response.json()).error).toMatchObject({ component: "database", code: "database_config_invalid" });
  expect(identity).not.toHaveBeenCalled();
});
afterEach(async () => {
  vi.restoreAllMocks();
  identity.mockClear();
  db.close.mockClear();
  db.writeDocument.mockClear();
  db.readDocument.mockReset().mockResolvedValue(undefined);
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

it("enters a server-verified demo with three inputs, no SSO/mapping and switchable roles", async () => {
  const saved = await store();
  const config = await (
    await v3RuntimeResponse(request("workspace"), env, saved)
  ).json();
  expect(config).toMatchObject({
    mode: "live",
    demoRoleSwitching: true,
    connectionRevision: expect.any(String),
  });
  const snapshots = [];
  for (const role of ["User", "User Admin", "IT Admin"]) {
    const response = await nmgrRequest(
      request("workspace", role),
      env,
      identity,
      saved,
    );
    expect(response.status).toBe(200);
    const snapshot = await response.json();
    expect(snapshot).toMatchObject({ accessMode: "demo", actor: { role } });
    snapshots.push(snapshot);
  }
  expect(new Set(snapshots.map((s) => s.actor.id)).size).toBe(3);
  expect(
    new Headers(identity.mock.calls[0]![1]?.headers).get("authorization"),
  ).toBe("Bearer secret-business-token");
});
it("returns only masked-state metadata and persists explicit overrides for other clients", async () => {
  const saved = await store();
  const override = {
    nemoUrl: "https://replacement.private/api/v1",
    nemoToken: "replacement-private-token",
    databaseUrl:
      "mariadb://app:replacement-password@replacement.private/marketplace",
  };
  const response = await connectionApi(save(override), {}, identity, saved);
  expect(response.status).toBe(200);
  const text = await response.text();
  for (const value of Object.values(override))
    expect(text).not.toContain(value);
  expect(await saved.read()).toEqual(override);
  const state = await (
    await connectionApi(request("connection"), {}, identity, saved)
  ).json();
  expect(state).toMatchObject({
    saved: true,
    configured: { nemoUrl: true, nemoToken: true, databaseUrl: true },
  });
  const workspace = await nmgrRequest(
    request("workspace", "IT Admin"),
    {},
    identity,
    saved,
  );
  expect(workspace.status).toBe(200);
});
it("reports unreadable Secret files as unconfigured and validates diagnostic response against Swagger", async () => {
  const response = await connectionApi(request("connection"), { GUARD_API_TOKEN_FILE: "/missing-nemo-secret", F5_API_TOKEN_FILE: "/missing-f5-secret" }, identity, await store());
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.configured).toMatchObject({ nemoToken: false, f5Token: false });
  expect(body.values.nemoToken.effective).toMatchObject({ status: "unreadable", code: "ENOENT" });
  expect(identity).not.toHaveBeenCalled();
});
it("preserves working settings on a failed dependency check and does not expose driver details", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store(),
    working = {
      nemoUrl: env.GUARD_API_URL,
      nemoToken: env.GUARD_API_TOKEN,
      databaseUrl: env.MARKETPLACE_DATABASE_URL,
    };
  await saved.save(working);
  db.readDocument.mockRejectedValueOnce(
    new Error("private-password driver detail"),
  );
  const response = await connectionApi(
    save({ nemoToken: "new-token" }),
    {},
    identity,
    saved,
  );
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private-password");
  expect(await saved.read()).toEqual(working);
});
it("rejects cross-origin configuration changes before contacting dependencies", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  expect(
    (
      await connectionApi(
        save({ nemoUrl: env.GUARD_API_URL }, "https://other.internal"),
        env,
        identity,
        saved,
      )
    ).status,
  ).toBe(403);
  expect(identity).not.toHaveBeenCalled();
  expect(await saved.read()).toBeNull();
});
it("never sends an existing deployment or saved token to a changed NeMo destination", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  for (const previous of [
    null,
    { nemoUrl: env.GUARD_API_URL, nemoToken: "saved-private-token" },
  ]) {
    if (previous) await saved.save(previous);
    const response = await connectionApi(
      save({ nemoUrl: "https://other.private/api/v1" }),
      env,
      identity,
      saved,
    );
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe(
      "connection_token_required",
    );
  }
  expect(identity).not.toHaveBeenCalled();
});
it("ignores saved demo overrides and broken demo storage in strict identity mode", async () => {
  const saved = await store();
  vi.spyOn(saved, "read").mockRejectedValue(new Error("Corrupt demo settings"));
  const strict = {
    ...env,
    MARKETPLACE_V3_DEMO: "false",
    MARKETPLACE_DATA_MODE: "live",
    MARKETPLACE_PUBLIC_ORIGIN: "https://ui.internal",
    MARKETPLACE_V2_ACCOUNTS_JSON: JSON.stringify({
      "real-nemo-user": { name: "Explicit User", role: "User", unit: "ISS" },
    }),
  };
  const config = await v3RuntimeResponse(request("workspace"), strict, saved);
  expect(config.status).toBe(200);
  expect((await config.json()).manualConfiguration).toBe(false);
  const response = await nmgrRequest(
    new Request("https://ui.internal/api/nmgr/workspace", {
      headers: { Authorization: "Bearer explicit-user-token" },
    }),
    strict,
    async () =>
      Response.json({
        userId: "real-nemo-user",
        role: "user",
        effectivePermissions: { policies: "read", guardrails: "read" },
      }),
    saved,
  );
  expect(response.status).toBe(200);
  expect(saved.read).not.toHaveBeenCalled();
});
it("rejects stale browser commands after shared connection configuration changes", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  const config = await (
    await v3RuntimeResponse(request("workspace"), env, saved)
  ).json();
  await saved.save({ nemoToken: "new-configured-token" });
  const response = await nmgrRequest(
    new Request("https://ui.internal/api/nmgr/commands", {
      method: "POST",
      headers: {
        Origin: "https://ui.internal",
        "Content-Type": "application/json",
        "X-Marketplace-Connection": config.connectionRevision,
      },
      body: "{}",
    }),
    env,
    identity,
    saved,
  );
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("connection_changed");
  expect(identity).not.toHaveBeenCalled();
});
it("repairs optional deployment blockers on the same connection endpoint without returning advanced values", async () => {
  const saved = await store();
  const response = await connectionApi(
    save({
      workspaceId: "uat-fixed",
      databaseTls: "url",
      caMode: "system",
      f5Mode: "disabled",
    }),
    {
      ...env,
      MARKETPLACE_WORKSPACE_ID: "bad namespace",
      MARKETPLACE_DB_TLS: "true",
      MARKETPLACE_DB_CA_FILE: "/missing/ca.crt",
      MARKETPLACE_F5_ENABLED: "true",
      F5_API_URL: "invalid",
    },
    identity,
    saved,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("uat-fixed");
  expect(JSON.parse(text)).toMatchObject({
    advanced: { caMode: "system", f5Mode: "disabled", databaseTls: "url" },
  });
});
it("requires fresh F5 credentials at a changed destination and does not overwrite working settings", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  await saved.save({
    f5Mode: "enabled",
    f5Url: "https://old.private/backend/v1",
    f5Token: "old-token",
  });
  const response = await connectionApi(
    save({ f5Url: "https://new.private/backend/v1" }),
    env,
    identity,
    saved,
  );
  expect(response.status).toBe(422);
  expect(identity).not.toHaveBeenCalled();
  expect((await saved.read())?.f5Token).toBe("old-token");
});
it("validates optional F5 before saving and preserves the old connection when F5 rejects the token", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  await saved.save({ nemoToken: env.GUARD_API_TOKEN });
  const previous = await saved.read();
  const fetcher = vi.fn<typeof fetch>(async (input) =>
    String(input).includes("/backend/v1/")
      ? Response.json({}, { status: 403 })
      : Response.json({ userId: "real-user" }),
  );
  const response = await connectionApi(
    save({
      f5Mode: "enabled",
      f5Url: "https://f5.private/backend/v1",
      f5Token: "rejected-private-token",
    }),
    env,
    fetcher,
    saved,
  );
  expect(response.status).toBe(403);
  expect(await saved.read()).toEqual(previous);
  expect(await response.text()).not.toContain("rejected-private-token");
});
it("does not save malformed CA material or return its plaintext", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = await store();
  const response = await connectionApi(
    save({ caMode: "custom", caPem: "private-invalid-certificate" }),
    env,
    identity,
    saved,
  );
  expect(response.status).toBe(422);
  expect(await response.text()).not.toContain("private-invalid-certificate");
  expect(await saved.read()).toBeNull();
  expect(identity).not.toHaveBeenCalled();
});
