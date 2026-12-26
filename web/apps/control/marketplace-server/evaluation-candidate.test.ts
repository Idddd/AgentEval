import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Entity } from "../src/features/nmgr/model";
import type { NmgrPersistence } from "./nmgr";
import { candidateDigest, evaluationOrigin, launchCandidate, readCandidateReport, serveScan, validateSelection, type Candidate } from "./evaluation-candidate";
import { executeEvaluationScan } from "./evaluation-scan";
import { guardrailEvaluation } from "./guardrail-evaluation";

vi.mock("./evaluation-scan", () => ({ executeEvaluationScan: vi.fn(async () => ({ outcome: "blocked" })) }));

function fixture() {
  const env = { MARKETPLACE_EVALUATION_URL: "https://evaluation.invalid", MARKETPLACE_EVALUATION_SCAN_TOKEN: randomUUID() } as NodeJS.ProcessEnv;
  const selection = { target: "test-suite", revision: "1:42", dataset_id: "ds-1", dataset_version: 2 };
  const identity = { dataset_id: "ds-1", dataset_version: 2, scorer_id: "sc-1", scorer_version: 4 };
  const item = { id: "gr-example", kind: "Guardrail", version: 1, provider: "NeMo", status: "TEST READY",
    config: { scannerType: "keyword", direction: "request", content: "SECRET" }, configurationRevision: 1, refs: [] } as unknown as Entity;
  const c: Candidate = { id: randomUUID(), session: randomUUID(), submission: "req", revision: 1, source: "controller", provider: "NeMo",
    selection, origin: evaluationOrigin(env), expires: Date.now() + 60000, targetVersion: 3, binding: { policyId: "p-1", revision: 2 },
    job: { phase: "launch", started: "2026-01-01", status: "pending", actor: "tech", dataset: "Examples" } };
  c.digest = candidateDigest(item, c);
  const storage = new Map<string, unknown>([["nmgr:test", {
    state: { entities: [item] }, providerReviews: { "gr-example@1": { candidates: [c] } },
  }]]);
  const db: NmgrPersistence = {
    exclusive: f => f(),
    readDocument: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
    writeDocument: async (key, value) => { storage.set(key, structuredClone(value)); },
  };
  const config = { id: selection.target, version: 3, revision: selection.revision, execution_mode: "guardrail",
    data_source: "published", datasets: [identity] };
  const run = { id: "eval-1", experiment_id: "exp-1", status: "COMPLETED", completed: 1, sample_count: 1,
    created_at: "2026-01-01", execution_mode: "guardrail", target_id: selection.target, config_revision: selection.revision,
    evaluation_session_id: c.session, snapshot: { target: { version: 3 } },
    guardrail_bindings: [{ ...identity, label_mapping: { safe: "safe", unsafe: "unsafe" } }] };
  const report = { evaluation_id: run.experiment_id, status: "COMPLETED", total: 1, nextOffset: null as number | null,
    overall: { TP: 1, FP: 0, TN: 0, FN: 0, errors: 0 },
    results: [{ caseid: "sample-1", ...identity, status: "PASS", guardrail_result: { http_status: 200,
      classifications: [{ expected: "unsafe", predicted: "unsafe" }] } }] };
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      expect(new Headers(init.headers).get("idempotency-key")).toBe(c.id);
      expect(JSON.parse(String(init.body))).toEqual({ evaluation_session_id: c.session,
        config_revision: selection.revision, dataset_id: "ds-1", dataset_version: 2 });
    }
    return Response.json(String(url).endsWith("/config") ? config : String(url).includes("/reports/") ? report : run);
  });
  const transport = { env, fetcher };
  const sample = { evaluation_session_id: c.session, case_id: "sample-1", input: "SECRET sample", scanDirection: "request" };
  const scan = (extra: object = {}, auth = env.MARKETPLACE_EVALUATION_SCAN_TOKEN) => serveScan(
    new Request("https://workspace.invalid/api/nmgr/evaluation/v1/scans", { method: "POST",
      headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      body: JSON.stringify({ ...sample, ...extra }) }), env, db, "test", { sourceId: c.source, request: vi.fn() });
  const launch = () => launchCandidate(c, item, db, "test", transport);
  const read = () => readCandidateReport(c, item, db, "test", transport);
  return { config, c, item, run, report, launch, read, scan, storage, db, transport };
}

function builtinFixture() {
  const f = fixture();
  const env = f.transport.env;
  delete env.MARKETPLACE_EVALUATION_URL;
  delete env.MARKETPLACE_EVALUATION_SCAN_TOKEN;
  env.MARKETPLACE_EVALUATION_MODE = "mock";
  env.MARKETPLACE_EVALUATION_MOCK_AVAILABLE = "true";
  Object.assign(f.c, { origin: evaluationOrigin(env), targetVersion: 1, selection: {
    target: "mock-guardrail", revision: "mock-2", dataset_id: "mock-input", dataset_version: 1,
  } });
  f.c.digest = candidateDigest(f.item, f.c);
  const read = () => readCandidateReport(structuredClone(f.c), f.item, f.db, "test", f.transport,
    { sourceId: f.c.source, request: vi.fn() });
  return { ...f, read };
}

it("serves only the built-in catalog after authorization and blocks external scan callbacks", async () => {
  const f = builtinFixture();
  const authorize = vi.fn(() => ({ database: f.db, workspace: "test" }));
  const query = (extra = "", method = "GET") => guardrailEvaluation(
    new Request("https://workspace.invalid/api/nmgr/guardrail-evaluation?guardrail=gr-example&version=1" + extra, { method }),
    f.transport.env, authorize, f.transport.fetcher);
  expect(await (await query()).json()).toMatchObject({ configurations: [{ id: "mock-guardrail" }] });
  const setup = await (await query("&target=mock-guardrail")).json();
  expect(setup.setup.datasets.map((r: {id: string}) => r.id)).toEqual(["mock-input", "mock-output", "mock-both"]);
  expect((await query("&target=external")).status).toBe(404);
  expect((await query("&target=mock-guardrail&revision=mock-2", "POST")).status).toBe(422);
  expect(authorize).toHaveBeenCalledTimes(4);
  expect((await f.scan()).status).toBe(403);
  expect(f.transport.fetcher).not.toHaveBeenCalled();
});

it("simulates the complete report locally without provider scans, fabricated receipts or runner credentials", async () => {
  const f = builtinFixture();
  vi.mocked(executeEvaluationScan).mockClear();
  await f.launch();
  const result = await f.read();
  expect(result).toMatchObject({ passed: true, cases: 2, snapshot: { evaluationMode: "mock",
    overall: { TP: 1, FP: 0, TN: 1, FN: 0 }, matched: 2, mismatches: 0 } });
  expect((await f.read())?.id).toBe(result?.id);
  expect(executeEvaluationScan).not.toHaveBeenCalled();
  expect([...f.storage.keys()]).toEqual(["nmgr:test"]);
  expect(f.transport.fetcher).not.toHaveBeenCalled();
});

it.each(["direction","dataset","version","revision","expiry","origin","configuration","run"])(
  "rejects invalid built-in %s evidence", async fault => {
    const f = builtinFixture();
    if (fault === "direction") f.c.selection.dataset_id = "mock-output";
    if (fault === "dataset") f.c.selection.dataset_id = "other";
    if (fault === "version") f.c.selection.dataset_version = 2;
    if (fault === "revision") f.c.selection.revision = "mock-1";
    if (["direction","dataset","version","revision"].includes(fault)) {
      await expect(f.launch()).rejects.toMatchObject({ status: 409 });
    } else {
      await f.launch();
      await f.read();
      if (fault === "expiry") f.c.expires = Date.now() - 1;
      if (fault === "configuration") f.item.configurationRevision = 2;
      if (fault === "origin") f.c.origin = "different";
      if (fault === "run") f.c.run!.id = "different";
      await expect(f.read()).rejects.toMatchObject({ status: 409 });
    }
    expect(f.transport.fetcher).not.toHaveBeenCalled();
  });

it("authenticates Runner separately and rejects client-supplied targets and stale drafts", async () => {
  const f = fixture();
  expect((await f.scan({}, "invalid")).status).toBe(401);
  expect((await f.scan({ project: "unsafe" })).status).toBe(422);
  expect((await f.scan({ evaluation_session_id: randomUUID() })).status).toBe(409);
  f.item.configurationRevision = 2;
  expect((await f.scan()).status).toBe(409);
  f.item.configurationRevision = 1;
  f.c.expires = Date.now() - 1;
  expect((await f.scan()).status).toBe(409);
});

it("records a receipt before run acknowledgement, deduplicates retries and closes the session", async () => {
  vi.mocked(executeEvaluationScan).mockClear();
  const f = fixture();
  const response = await f.scan();
  expect(response.status).toBe(200);
  expect(await (await f.scan()).json()).toEqual(await response.json());
  expect((await f.scan({ input: "changed" })).status).toBe(409);
  expect((await f.scan({ scanDirection: "response" })).status).toBe(409);
  expect(executeEvaluationScan).toHaveBeenCalledTimes(1);
  const receipt = [...f.storage].find(([key]) => key.startsWith("nmgr-scan:"))!;
  expect(JSON.stringify(receipt)).not.toContain("SECRET sample");
  await f.launch();
  expect(await f.read()).toMatchObject({ passed: true, cases: 1, snapshot: { candidateDigest: f.c.digest, evaluator: "Evaluate" } });
  f.c.job.status = "done";
  expect((await f.scan()).status).toBe(409);
});

it("rejects changed target versions and a missing submission echo", async () => {
  const f = fixture();
  f.config.version++;
  await expect(validateSelection(f.c, f.item, f.db, "test", f.transport)).rejects.toThrow(/version changed/);
  f.config.version--;
  f.run.evaluation_session_id = randomUUID();
  await expect(f.launch()).rejects.toThrow(/acknowledge/);
});

it.each(["receipt", "session", "case", "scorer", "dataset", "prediction", "page", "draft", "experiment", "coverage", "labels"])(
  "rejects a passing report with inconsistent %s evidence", async fault => {
    const f = fixture();
    if (fault === "coverage") {
      f.item.config!.direction = "both";
      f.c.digest = candidateDigest(f.item, f.c);
    }
    if (fault !== "receipt") expect((await f.scan()).status).toBe(200);
    await f.launch();
    const row = f.report.results[0]!;
    if (fault === "session") f.run.evaluation_session_id = randomUUID();
    if (fault === "case") row.caseid = "other";
    if (fault === "scorer") row.scorer_version++;
    if (fault === "labels") f.run.guardrail_bindings[0]!.label_mapping.unsafe = "safe";
    if (fault === "dataset") row.dataset_version++;
    if (fault === "prediction") row.guardrail_result.classifications[0]!.predicted = "safe";
    if (fault === "page") f.report.nextOffset = 1;
    if (fault === "draft") f.item.config!.content = "changed";
    if (fault === "experiment") f.report.evaluation_id = "other";
    await expect(f.read()).rejects.toMatchObject({ status: 409 });
  });
