import { expect, it, vi } from "vitest";
import { guardrailEvaluation, type EvaluationAcceptance } from "./guardrail-evaluation";
import { EvaluationRunHistory } from "./evaluation-run-history";
import { evaluationApiBase } from "./evaluation-connection";
import { assertOpenApiResponse } from "./test-utils/openapi";

const env = { MARKETPLACE_EVALUATION_URL: "https://evaluate.invalid" };
const row = (id: string) => ({ caseid: id, status: "PASS" });
const page = (ids: string[], nextOffset: number | null = null) => ({
  evaluation_id: "exp", status: "COMPLETED", total: 2, nextOffset,
  datasets: [{ passed: 2, failed: 0, errors: 0 }], results: ids.map(row),
});

function fixture() {
  const docs = new Map<string, unknown>();
  const database = {
    exclusive: async <T>(fn: () => Promise<T>) => fn(),
    readDocument: async <T>(id: string) => structuredClone(docs.get(id)) as T | undefined,
    writeDocument: async (id: string, value: unknown) => { docs.set(id, structuredClone(value)); },
  };
  const history = new EvaluationRunHistory(database, "test", "gr-test", 1, evaluationApiBase(env.MARKETPLACE_EVALUATION_URL), "");
  const run = { id: "run-a", experiment_id: "exp", status: "COMPLETED", completed: 2, sample_count: 2,
    created_at: "2026-12-01", execution_mode: "guardrail", target_id: "suite", config_revision: "4",
    snapshot: { target: { version: 3 } } };
  const entry = { id: run.id, target: "suite", targetName: "suite", targetVersion: 3, configRevision: "4",
    createdAt: run.created_at, status: "RUNNING" as const, configurationRevision: 1 };
  const pages = new Map<number, ReturnType<typeof page>>([[0, page(["one"], 1)], [1, page(["two"])]]);
  const offsets: number[] = [];
  const upstream = async (url: URL | RequestInfo) => {
    const path = new URL(String(url));
    if (path.pathname.endsWith("/runs/run-a")) return Response.json(run);
    if (!path.pathname.endsWith("/reports/exp")) throw new Error("Unexpected upstream request");
    const offset = Number(path.searchParams.get("offset"));
    offsets.push(offset);
    return Response.json(pages.get(offset));
  };
  const record = vi.fn(async (_input: EvaluationAcceptance): Promise<{ recorded: boolean; reason?: string }> => ({ recorded: true }));
  const get = async (suffix = "&report=true") => {
    const req = new Request("https://local.invalid/api/nmgr/guardrail-evaluation?guardrail=gr-test&version=1&run=run-a" + suffix);
    const response = await guardrailEvaluation(req, env, () => ({ database, workspace: "test", configurationRevision: 1, record }), upstream);
    await assertOpenApiResponse(req, response);
    return response.json();
  };
  return { history, run, entry, pages, record, get, offsets };
}

it("records the complete report even if the first UI request asks for the last page", async () => {
  const f = fixture();
  await f.history.remember(f.entry);
  const result = await f.get("&report=true&offset=1");
  expect(result.report.rows.map((r: { id: string }) => r.id)).toEqual(["two"]);
  expect(f.record.mock.calls[0]?.[0].results.map(r => r.caseId)).toEqual(["one", "two"]);
  expect(f.offsets).toEqual([1, 0]);
  expect((await f.get()).report.acceptance).toEqual({ recorded: true });
  expect(f.record).toHaveBeenCalledTimes(1);
  expect((await f.get("")).run.status).toBe("COMPLETED");
});

it("does not mark a rejected recording as successful and allows a later qualified reader to record", async () => {
  const f = fixture();
  await f.history.remember(f.entry);
  f.record.mockResolvedValueOnce({ recorded: false, reason: "role" });
  const first = await f.get();
  expect((await f.history.find(f.entry.id))?.evidenceRecorded).not.toBe(true);
  expect(first.report.acceptance).toEqual({ recorded: false, reason: "role" });
  expect((await f.get()).report.acceptance.recorded).toBe(true);
  expect(f.record).toHaveBeenCalledTimes(2);
});

it.each(["loop", "gap", "truncated", "duplicate", "changed total", "wrong summary", "failed row", "no cases", "run failed", "wrong sample count"])(
  "preserves the visible page without accepting inconsistent evidence: %s", async problem => {
    const f = fixture();
    await f.history.remember(f.entry);
    const a = f.pages.get(0)!, b = f.pages.get(1)!;
    if (problem === "loop") b.nextOffset = 1;
    if (problem === "gap") a.nextOffset = 2;
    if (problem === "truncated") a.nextOffset = null;
    if (problem === "duplicate") b.results = a.results;
    if (problem === "changed total") b.total = 3;
    if (problem === "wrong summary") a.datasets[0]!.passed = 0;
    if (problem === "failed row") b.results[0]!.status = "FAIL";
    if (problem === "no cases") f.pages.set(0, { ...page([]), total: 0 });
    if (problem === "run failed") f.run.status = "FAILED";
    if (problem === "wrong sample count") f.run.sample_count = 3;
    const result = await f.get();
    expect(f.record).not.toHaveBeenCalled();
    expect(result.report.acceptance.recorded).toBe(false);
    expect(f.offsets.length).toBeLessThanOrEqual(2);
  });

it("records a genuine failed evaluation and does not confuse it with a missing report", async () => {
  const f = fixture();
  await f.history.remember(f.entry);
  for (const p of f.pages.values()) p.datasets = [{ passed: 1, failed: 1, errors: 0 }];
  f.pages.get(1)!.results[0]!.status = "FAIL";
  expect((await f.get()).report.acceptance.recorded).toBe(true);
  expect(f.record.mock.calls[0]?.[0].passed).toBe(false);
});

it("keeps terminal state and private correlation fields when a late start arrives", async () => {
  const f = fixture();
  await f.history.remember({ ...f.entry, status: "COMPLETED", evidenceRecorded: true, experimentId: "exp",
    endpoint: { provider: "nemo", id: "one" } });
  const late = await f.history.remember(f.entry);
  expect(late).toMatchObject({ status: "COMPLETED", experimentId: "exp", evidenceRecorded: true });
  expect(await f.history.recent()).toEqual([{ ...f.entry, status: "COMPLETED" }]);
});

it.each([{ experimentId: "another" }, { endpoint: { provider: "nemo", id: "another" } }])(
  "rejects a changed experiment or endpoint %j", async identity => {
    const f = fixture();
    await f.history.remember({ ...f.entry, ...identity });
    expect((await f.get()).error?.code).toBe("evaluation_changed");
    expect(f.record).not.toHaveBeenCalled();
  });

it("rejects a different upstream revision on poll", async () => {
  const f = fixture();
  await f.history.remember(f.entry);
  f.run.config_revision = "5";
  expect((await f.get()).error?.code).toBe("evaluation_changed");
  expect(f.record).not.toHaveBeenCalled();
});

it("never rebinds a run to a newer Marketplace configuration or a different dataset on replay", async () => {
  const f = fixture();
  await f.history.remember(f.entry);
  await expect(f.history.remember({ ...f.entry, configurationRevision: 2 })).rejects.toThrow();
  await expect(f.history.remember({ ...f.entry, dataset: { id: "other", name: "other", version: 1 } })).rejects.toThrow();
  expect(await f.history.find(f.entry.id)).toEqual(f.entry);
});
