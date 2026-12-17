import { describe, expect, it, vi } from "vitest";
import { demoGuardrailEvaluation, guardrailEvaluation } from "./guardrail-evaluation";
import { assertOpenApiResponse } from "./test-utils/openapi";

const origin = "http://127.0.0.1:18082";
const env = {
  HOST: "127.0.0.1", MARKETPLACE_EVALUATION_URL: "http://evaluation.internal",
  MARKETPLACE_EVALUATION_TOKEN: "server-only", MARKETPLACE_EVALUATION_PROJECT_ID: "test",
  MARKETPLACE_EVALUATION_BINDINGS: '{"banking@1":"test-suite"}',
};
const cfg = { id: "test-suite", version: 1, revision: "7:1", execution_mode: "guardrail", data_source: "published", default_endpoint: { provider: "f5", guardrail_id: "fixture" }, datasets: [{ dataset_id: "suite", dataset_version: 3 }] };
const run = { id: "eval-a", experiment_id: "exp-b", status: "RUNNING", phase: "QUEUED", completed: 0, sample_count: 4, created_at: "2026-11-24", execution_mode: "guardrail", target_id: "test-suite", guardrail_provider: "f5", guardrail_instance_id: "fixture", snapshot: { target: { version: 1 } } };
const key = "47a13ecc-5426-4c54-b3ff-4d1c21043dea";
function request(query = "", method = "GET", role = "IT Admin", site = origin) {
  return new Request(`${origin}/api/guardrail-evaluation?guardrail=banking&version=1${query}`, { method, headers: { origin: site, "x-marketplace-role": role, "idempotency-key": key } });
}

describe("independent Guardrail evaluation", () => {
  it("keeps live catalog and datasets, isolates mock history and never records simulated evidence", async () => {
    const docs = new Map<string, unknown>();
    const database = {
      readDocument: async <T>(id: string) => docs.get(id) as T | undefined,
      writeDocument: async (id: string, value: unknown) => { docs.set(id, value); },
      exclusive: async <T>(fn: () => Promise<T>) => fn(),
    };
    const record = vi.fn();
    const upstream = vi.fn<typeof fetch>(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/targets")) return Response.json({ items: [{ id: cfg.id }], total: 1 });
      if (path.endsWith("/test-suite/config")) return Response.json(cfg);
      throw new Error("Unexpected remote run or report request");
    });
    const invoke = async (extra = "", method = "GET", mode = "mock") => {
      const req = new Request(`${origin}/api/nmgr/guardrail-evaluation?guardrail=local&version=1${extra}`, {
        method, headers: { "Idempotency-Key": key },
      });
      const res = await guardrailEvaluation(req, { ...env, MARKETPLACE_V3_DEMO: "true", MARKETPLACE_EVALUATION_EXECUTION_MODE: mode },
        () => ({ database, workspace: "test", provider: "NeMo", configurationRevision: 2, record }), upstream);
      await assertOpenApiResponse(req, res);
      return res.json();
    };
    expect(await invoke()).toMatchObject({ source: "mock", configurations: [{ id: cfg.id }], history: [] });
    expect((await invoke("&target=test-suite")).setup.datasets[0]).toMatchObject({ id: "suite", version: 3 });
    const start = () => invoke("&target=test-suite&revision=7:1&dataset_id=suite&dataset_version=3", "POST");
    const first = (await start()).run;
    expect(first.status).toBe("RUNNING");
    expect((await start()).run.id).toBe(first.id);
    const path = "&run=" + first.id;
    const calls = upstream.mock.calls.length;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(first.createdAt) + 4000);
    try {
      expect((await invoke(path)).run).toMatchObject({ status: "COMPLETED", completed: 10 });
      expect((await invoke(path + "&report=true")).report).toMatchObject({ matched: 9, mismatches: 1, errors: 0 });
    } finally { clock.mockRestore(); }
    expect(upstream.mock.calls).toHaveLength(calls);
    expect(record).not.toHaveBeenCalled();
    expect((await invoke()).history).toHaveLength(1);
    expect((await invoke("", "GET", "real")).history).toEqual([]);
    expect((await invoke(path, "GET", "real")).error.code).toBe("evaluation_not_found");
    expect(upstream.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  });
  it("returns a labeled mock run and report when V3 has no Evaluate URL", async () => {
    const docs = new Map<string, unknown>();
    const database = {
      readDocument: async <T>(id: string) => docs.get(id) as T | undefined,
      writeDocument: async (id: string, value: unknown) => { docs.set(id, value); },
      exclusive: async <T>(fn: () => Promise<T>) => fn(),
    };
    const upstream = vi.fn();
    const invoke = async (q = "", method = "GET", workspace = "team") => {
      const initial = request(q, method);
      const req = new Request(initial.url.replace("/api/guardrail-", "/api/nmgr/guardrail-"), { method, headers: initial.headers });
      const res = await guardrailEvaluation(req, { MARKETPLACE_V3_DEMO: "true" }, () => ({ workspace, provider: "NeMo", database }), upstream);
      await assertOpenApiResponse(req, res);
      return res.json();
    };
    const setup = await invoke();
    expect(setup.source).toBe("mock");
    const start = () => invoke("&revision=" + setup.setup.revision, "POST");
    const { run } = await start();
    expect((await start()).run).toEqual(run);
    expect((await invoke()).history).toHaveLength(1);
    expect((await invoke("&run=" + run.id)).run.status).toBe("COMPLETED");
    expect((await invoke("&run=" + run.id + "&report=true"))).toMatchObject({ source: "mock", report: { total: 2, matched: 2 } });
    expect((await invoke("&run=" + run.id, "GET", "other")).error.code).toBe("evaluation_not_found");
    expect(upstream).not.toHaveBeenCalled();
    const failing = vi.fn().mockRejectedValue(new Error("offline"));
    const real = await guardrailEvaluation(request(), { ...env, MARKETPLACE_V3_DEMO: "true" }, () => ({ workspace: "team", database }), failing);
    expect((await real.json()).error.code).toBe("evaluation_unreachable");
  });

  it("pages the live catalog and scopes selected-suite runs to the workspace, Guardrail version and Evaluate project", async () => {
    const docs = new Map<string, unknown>();
    const database = {
      readDocument: async <T>(id: string) => docs.get(id) as T | undefined,
      writeDocument: async (id: string, value: unknown) => { docs.set(id, value); },
      exclusive: async <T>(fn: () => Promise<T>) => fn(),
    };
    const selected = { ...cfg, execution_mode: "legacy", version: 1 };
    const remoteRun = { ...run, execution_mode: "legacy", config_revision: selected.revision, snapshot: { target: { name: "Remote suite", version: 7 } } };
    const upstream = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/targets")) return Response.json({ total: 2, items: [
        url.searchParams.get("offset") === "0" ? { id: "first", name: "First" } : { id: cfg.id, name: "Remote suite", version: 7 },
      ] });
      if (url.pathname.endsWith("/test-suite/config")) return Response.json(selected);
      if (url.pathname.endsWith("/test-suite/runs") && init?.method === "POST") return Response.json(remoteRun);
      if (url.pathname.endsWith("/runs/eval-a")) return Response.json({ ...remoteRun, status: "COMPLETED" });
      if (url.pathname.endsWith("/reports/exp-b")) return Response.json({ evaluation_id: "exp-b", status: "COMPLETED", total: 30, nextOffset: null,
        datasets: [{ passed: 12, failed: 2, errors: 1 }, { passed: 9, failed: 5, errors: 1 }],
        results: [{ caseid: null, sample_id: "sample-29", status: "PASS" }] });
      throw new Error("Unexpected Evaluate request");
    });
    const invoke = async (extra = "", method = "GET", guardrail = "local", version = 1, workspace = "workspace", project = "test") => {
      const req = new Request(`${origin}/api/nmgr/guardrail-evaluation?guardrail=${guardrail}&version=${version}${extra}`, {
        method, headers: { "Idempotency-Key": key },
      });
      const res = await guardrailEvaluation(req, { ...env, MARKETPLACE_EVALUATION_PROJECT_ID: project }, () => ({ database, workspace, provider: "NeMo" }), upstream);
      await assertOpenApiResponse(req, res);
      return res.json();
    };
    expect((await invoke()).configurations.map((c: { id: string }) => c.id)).toEqual(["first", cfg.id]);
    expect((await invoke("&target=test-suite")).setup.revision).toBe(cfg.revision);
    expect((await invoke("&revision=7:1", "POST")).error.code).toBe("evaluation_target_required");
    expect((await invoke("&target=test-suite&revision=old", "POST")).error.code).toBe("evaluation_changed");
    const start = () => invoke("&target=test-suite&revision=7:1", "POST");
    expect((await start()).run).toMatchObject({ target: cfg.id, targetVersion: 7, targetName: "Remote suite" });
    await start();
    const writes = upstream.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[0]?.[1]?.headers).toEqual(writes[1]?.[1]?.headers);
    expect((await invoke("&run=eval-a")).run.status).toBe("COMPLETED");
    expect((await invoke("&run=eval-a&report=true&offset=29")).report).toMatchObject({
      matched: 21, mismatches: 7, errors: 2, rows: [{ id: "sample-29", status: "PASS" }],
    });
    expect((await invoke()).history).toHaveLength(1);
    for (const [guardrail, version, workspace, project] of [
      ["other", 1, "workspace", "test"], ["local", 2, "workspace", "test"],
      ["local", 1, "other", "test"], ["local", 1, "workspace", "other"],
    ] as const) {
      expect((await invoke("", "GET", guardrail, version, workspace, project)).history).toEqual([]);
      expect((await invoke("&run=eval-a&report=true", "GET", guardrail, version, workspace, project)).error.code).toBe("evaluation_not_found");
    }
  });

  it("uses only the configured upstream and pinned revision with stable idempotency", async () => {
    const upstream = vi.fn(async (url: string, init?: RequestInit) => init?.method === "POST" ? Response.json(run) : Response.json(cfg));
    for (let n = 0; n < 2; n++) expect((await demoGuardrailEvaluation(request("&revision=7%3A1", "POST"), env, upstream as typeof fetch)).status).toBe(202);
    const writes = upstream.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[0]?.[0]).toBe("http://evaluation.internal/api/v1/evaluations/targets/test-suite/runs");
    expect(writes[0]?.[1]).toMatchObject({ redirect: "error", body: '{"config_revision":"7:1"}', headers: { Authorization: "Bearer server-only", "X-Project-ID": "test" } });
    expect(new Headers(writes[0]?.[1]?.headers).get("Idempotency-Key")).toEqual(new Headers(writes[1]?.[1]?.headers).get("Idempotency-Key"));
    const stale = await demoGuardrailEvaluation(request("&revision=6%3A1", "POST"), env, upstream as typeof fetch);
    expect(stale.status).toBe(409);
    expect(upstream.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  });

  it("rejects cross-origin, unprivileged, unmapped and network-hosted demo requests without upstream calls", async () => {
    const upstream = vi.fn();
    expect((await demoGuardrailEvaluation(request("", "GET", "User"), env, upstream)).status).toBe(403);
    expect((await demoGuardrailEvaluation(request("&revision=7%3A1", "POST", "IT Admin", "http://other"), env, upstream)).status).toBe(403);
    expect((await demoGuardrailEvaluation(request(), { ...env, HOST: "0.0.0.0" }, upstream)).status).toBe(403);
    expect((await demoGuardrailEvaluation(request(), { ...env, MARKETPLACE_EVALUATION_BINDINGS: "{}" }, upstream)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only report fields for the authorized target revision", async () => {
    const report = { evaluation_id: "exp-b", status: "COMPLETED", total: 1, overall: { TP: 0, TN: 0, FP: 0, FN: 1, errors: 0 },
      results: [{ caseid: "sample", status: "FAIL", input: "never forwarded", reference: "private", guardrail_result: { http_status: 200, classifications: [{ expected: "unsafe", predicted: "safe" }] } }] };
    const upstream = vi.fn(async (url: string) => Response.json(url.includes("/reports/exp-b?") ? report : run));
    const readReport = new Request(`${origin}/api/nmgr/guardrail-evaluation?guardrail=banking&version=1&run=eval-a&report=true`);
    const response = await guardrailEvaluation(readReport, env, () => ({ workspace: "internal", provider: "F5" }), upstream as typeof fetch);
    await assertOpenApiResponse(readReport, response);
    expect(await response.json()).toEqual({ report: { status: "COMPLETED", total: 1, offset: 0, matched: 0, mismatches: 1, errors: 0, rows: [{ id: "sample", status: "FAIL", httpStatus: 200, labels: [{ expected: "unsafe", observed: "safe" }] }] } });
    const wrongProvider = await guardrailEvaluation(readReport, env, () => ({ workspace: "internal", provider: "NeMo" }), upstream as typeof fetch);
    expect(wrongProvider.status).toBe(404);
    await assertOpenApiResponse(readReport, wrongProvider);
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a report still being prepared from an unreachable service", async () => {
    const upstream = vi.fn(async (url: string) => url.includes("/reports/") ? Response.json({}, { status: 404 }) : Response.json(run));
    const preparing = await demoGuardrailEvaluation(request("&run=eval-a&report=true"), env, upstream as typeof fetch);
    expect(await preparing.json()).toMatchObject({ error: { code: "evaluation_report_pending" } });
    const failure = await demoGuardrailEvaluation(request(), env, vi.fn().mockRejectedValue(new Error("sensitive upstream details")));
    expect(failure.status).toBe(503);
    expect(await failure.json()).toEqual({ error: { code: "evaluation_unreachable", message: "Cannot reach the evaluation service. Check its URL, network and trusted TLS settings." } });
  });

  it("accepts the independent backend's NeMo provider identifier for config and history", async () => {
    const provider = "nemo guardrail";
    const upstream = vi.fn(async (url: string) => Response.json(url.includes("guardrail-reports?")
      ? { items: [{ report_id: "eval-a", config_id: "test-suite", config_version: 1, created_at: "2026-11-24", status: "COMPLETED", guardrail_id: "fixture", provider }] }
      : { ...cfg, default_endpoint: { ...cfg.default_endpoint, provider } }));
    const response = await guardrailEvaluation(request(), env, () => ({ workspace: "internal", provider: "NeMo" }), upstream as typeof fetch);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ setup: { endpoint: "fixture" }, history: [{ id: "eval-a" }] });
  });
});

it("lists enabled project endpoints and submits the exact selected provider and instance", async () => {
  const docs = new Map<string, unknown>();
  const database = { readDocument: async <T>(k: string) => docs.get(k) as T | undefined,
    writeDocument: async (k: string, v: unknown) => { docs.set(k, v); }, exclusive: <T>(fn: () => Promise<T>) => fn() };
  let config: typeof cfg | Omit<typeof cfg, "default_endpoint"> = cfg;
  const starts: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (path, init) => {
    if (String(path).endsWith("/config")) return Response.json(config);
    if (String(path).endsWith("/guardrail-instances")) return Response.json({ providers: ["f5", "nemo guardrail"].map(id => ({
      id, instances: [{ id: "fixture", name: "Test endpoint", enabled: true }, { id: "hidden", enabled: false }]
    })) });
    starts.push(JSON.parse(String(init?.body)));
    return Response.json({ ...run, guardrail_provider: "nemo guardrail" });
  });
  const invoke = async (method: string, extra: string) => {
    const raw = request("&target=test-suite" + extra, method);
    const req = new Request(raw.url.replace("/api/guardrail-", "/api/nmgr/guardrail-"), { method, headers: raw.headers });
    const res = await guardrailEvaluation(req, env, () => ({ workspace: "team", database }), fetcher);
    await assertOpenApiResponse(req, res);
    return res;
  };
  const { setup } = await (await invoke("GET", "&includeEndpoints=true")).json();
  expect(setup.endpoints).toEqual([
    { provider: "f5", id: "fixture", name: "Test endpoint", isDefault: true },
    { provider: "nemo guardrail", id: "fixture", name: "Test endpoint", isDefault: false },
  ]);
  expect((await invoke("POST", "&revision=7:1&provider=nemo+guardrail&guardrail_id=fixture")).status).toBe(202);
  expect(starts).toEqual([{ config_revision: "7:1", provider: "nemo guardrail", guardrail_id: "fixture" }]);
  expect((await invoke("POST", "&revision=7:1&guardrail_id=fixture")).status).toBe(422);
  const { default_endpoint, ...withoutDefault } = cfg;
  config = withoutDefault;
  const unset = await (await invoke("GET", "&includeEndpoints=true")).json();
  expect(unset.setup.endpoints.every((e: { isDefault: boolean }) => !e.isDefault)).toBe(true);
  expect((await invoke("GET", "")).status).toBe(200);
  expect((await invoke("POST", "&revision=7:1")).status).toBe(202);
  expect(starts.at(-1)).toEqual({ config_revision: "7:1" });
  fetcher.mockImplementationOnce(async () => Response.json(config))
    .mockImplementationOnce(async () => Response.json({}, { status: 503 }));
  const unavailable = await (await invoke("GET", "&includeEndpoints=true")).json();
  expect(unavailable.setup).toMatchObject({ endpoint: null, endpointError: expect.any(String) });
  expect((await invoke("POST", "&revision=7:1")).status).toBe(202);
  expect(starts.at(-1)).toEqual({ config_revision: "7:1" });
  expect((await invoke("POST", "&revision=7:1&provider=nemo+guardrail&guardrail_id=fixture")).status).toBe(202);
});

it("uploads a JSON dataset to Evaluate, uses it for a run, and records the completed result", async () => {
  const docs = new Map<string, unknown>();
  const database = {
    readDocument: async <T>(id: string) => docs.get(id) as T | undefined,
    writeDocument: async (id: string, value: unknown) => { docs.set(id, value); },
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
  };
  const configured = { ...cfg, benchmarks: [{ dataset_id: "suite", dataset_version: 3, name: "Suite" }] };
  const completed = { ...run, status: "COMPLETED", sample_count: 2, config_revision: "7:1", target_id: "test-suite", snapshot: { target: { version: 1, name: "Suite" } } };
  const report = { evaluation_id: "exp-b", status: "COMPLETED", total: 2, nextOffset: null,
    overall: { TP: 2, TN: 0, FP: 0, FN: 0, errors: 0 },
    results: [
      { caseid: "case-1", status: "PASS", guardrail_result: { http_status: 200, classifications: [{ expected: "unsafe", predicted: "unsafe" }] } },
      { caseid: "case-2", status: "PASS", guardrail_result: { http_status: 200, classifications: [{ expected: "safe", predicted: "safe" }] } },
    ] };
  let datasetPost: any;
  let runPost: any;
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/targets/test-suite/config")) return Response.json(configured);
    if (path.endsWith("/datasets/suite")) return Response.json({ draft: { baseField: "keep", name: "old", objective: "old", tags: ["tag"] } });
    if (path.includes("/datasets/mp-") && init?.method === "POST") {
      datasetPost = JSON.parse(String(init.body));
      return Response.json({ ok: true });
    }
    if (path.endsWith("/targets/test-suite/runs") && init?.method === "POST") {
      runPost = JSON.parse(String(init.body));
      return Response.json(completed);
    }
    if (path.endsWith("/runs/eval-a")) return Response.json(completed);
    if (path.includes("/reports/exp-b")) return Response.json(report);
    throw new Error("Unexpected Evaluate request " + path);
  });
  const record = vi.fn(async (_value: unknown) => ({ recorded: true }));
  const invoke = (extra = "", method = "GET", body?: unknown) => guardrailEvaluation(
    new Request(`${origin}/api/nmgr/guardrail-evaluation?guardrail=local&version=1${extra}`, {
      method, headers: { "Idempotency-Key": key, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    () => ({ workspace: "workspace", provider: "NeMo", database, configurationRevision: 2, record }) as any,
    upstream as typeof fetch,
  );
  const upload = await invoke("&target=test-suite&revision=7%3A1&action=dataset", "POST", {
    name: "Uploaded: cases.json",
    cases: [{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }],
  });
  expect(upload.status).toBe(201);
  const uploaded = (await upload.json()).dataset;
  expect(uploaded).toMatchObject({ name: "Uploaded: cases.json", version: 1, uploaded: true, cases: 2 });
  expect(uploaded.id).toMatch(/^mp-/);
  expect(datasetPost.draft).toMatchObject({ baseField: "keep", name: "Uploaded: cases.json", objective: "old", tags: ["tag"] });
  expect(datasetPost.draft.rows).toEqual([
    { caseid: "case-1", input: "secret", label: "unsafe", phase: "input", strategy: "marketplace-guardrail" },
    { caseid: "case-2", input: "hello", label: "safe", phase: "input", strategy: "marketplace-guardrail" },
  ]);
  expect(datasetPost.versions[0]).toMatchObject({ version: 1 });
  expect(typeof datasetPost.versions[0].publishedAt).toBe("string");
  const setup = await (await invoke("&target=test-suite")).json();
  expect(setup.setup.datasets).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: uploaded.id, version: 1, uploaded: true }),
    expect.objectContaining({ id: "suite", version: 3 }),
  ]));
  const start = await invoke(`&target=test-suite&revision=7%3A1&dataset_id=${uploaded.id}&dataset_version=1`, "POST");
  expect(start.status).toBe(202);
  expect(runPost).toEqual({ config_revision: "7:1", dataset_id: uploaded.id, dataset_version: 1 });
  const started = (await start.json()).run;
  expect(started.dataset).toMatchObject({ id: uploaded.id, version: 1, name: "Uploaded: cases.json", uploaded: true });
  const result = await (await invoke("&run=eval-a&report=true")).json();
  expect(result.report.matched).toBe(2);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0]![0]).toMatchObject({
    guardrail: "local", version: 1, configurationRevision: 2, runId: "eval-a",
    dataset: "Uploaded: cases.json", passed: true, status: "COMPLETED", cases: 2,
    results: [{ caseId: "case-1", passed: true, actualDecision: "unsafe" }, { caseId: "case-2", passed: true, actualDecision: "safe" }],
  });
  await invoke("&run=eval-a&report=true");
  expect(record).toHaveBeenCalledTimes(1);
});
