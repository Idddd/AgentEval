import { benchmark, identity, matrix, buildSnapshot, type ReportSnapshot } from "./evaluation-snapshot";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { NmgrPersistence } from "./nmgr";
import { EvaluationRunHistory, publicRun, RunConflictError } from "./evaluation-run-history";
import { EvaluationDatasetRegistry, mergeEvaluationDatasets, type EvaluationDataset } from "./evaluation-datasets";
import { evaluationApiBase } from "./evaluation-connection";
import { DeploymentError } from "./diagnostics";
import { nmgrRequestContext } from "./nmgr-request-context";
import { isUatEvaluationMock } from "./nmgr-connection-config";
import { mockConfig, mockDatasets, mockTarget } from "./builtin-evaluation";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const providerId = z.union([id, z.literal("nemo guardrail")]);
const normalizedProvider = (value: string) => value.toLowerCase() === "nemo guardrail" ? "nemo" : value.toLowerCase();
const version = z.coerce.number().int().min(1).max(1_000_000);
const revision = z.string().regex(/^[\w:./-]{1,256}$/);
const count = z.number().int().nonnegative();
const configSchema = z.object({
  id, name: z.string().nullish(), version, revision, execution_mode: z.string(), data_source: z.string(),
  default_endpoint: z.object({ provider: providerId.nullish(), guardrail_id: id.nullish() }).nullish(),
  datasets: z.array(z.object({ dataset_id: id, dataset_version: count, dataset_name: z.string().nullish() })).default([]),
  benchmarks: z.array(benchmark.pick({ id:true, benchmark_id:true, name:true, scope:true, description:true, dataset_name:true }).extend({ dataset_id: id, dataset_version: count })).default([]),
});
const runSchema = z.object({
  evaluation_session_id: z.string().uuid().optional(),
  id, experiment_id: id, status: z.enum(["RUNNING", "COMPLETED", "FAILED", "CANCELLED"]),
  phase: z.string().nullish(), completed: count, sample_count: count, created_at: z.string(),
  execution_mode: z.string(), target_id: id, config_revision: revision.nullish(), guardrail_provider: providerId.nullish(), guardrail_instance_id: id.nullish(),
  guardrail_bindings: z.array(identity).nullish(),
  snapshot: z.object({ target: z.object({ version, name: z.string().nullish() }) }),
});
const reportSchema = z.object({
  evaluation_id: id, status: z.enum(["RUNNING", "COMPLETED", "FAILED", "CANCELLED"]), total: count,
  nextOffset: count.nullish(),
  benchmarks: z.array(benchmark).nullish().transform(v => v ?? []),
  datasets: z.array(benchmark).nullish().transform(v => v ?? []),
  results: z.array(z.object({
    ...identity.shape, caseid: z.string().nullish(), sample_id: z.string().nullish(), id: z.string().nullish(), status: z.enum(["PASS", "FAIL", "ERROR"]),
    guardrail_result: z.object({
      http_status: count.nullish(),
      classifications: z.array(z.object({ expected: z.string().nullish(), predicted: z.string().nullish() })).default([]),
    }).nullish(),
  }).refine(row => !!(row.caseid || row.sample_id || row.id), "A report row must identify its case or sample.")),
}).and(z.union([
  z.object({ overall: z.object({ TP: count, FP: count, TN: count, FN: count, errors: count }) })
    .transform(({ overall }) => ({ overall, matched: overall.TP + overall.TN, mismatches: overall.FP + overall.FN, errors: overall.errors })),
  z.object({ datasets: z.array(z.object({ passed: count, failed: count, errors: count })) })
    .transform(({ datasets }) => datasets.reduce((sum, d) => ({
      matched: sum.matched + d.passed, mismatches: sum.mismatches + d.failed, errors: sum.errors + d.errors,
    }), { matched: 0, mismatches: 0, errors: 0 })),
]));
const historySchema = z.object({ items: z.array(z.object({
  report_id: id, config_id: id, config_version: version, created_at: z.string(),
  guardrail_id: id, provider: providerId, status: z.enum(["RUNNING", "COMPLETED", "FAILED", "CANCELLED"]),
})) });
const bindingsSchema = z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}@[1-9]\d{0,5}$/), id);

type Env = NodeJS.ProcessEnv;
type ReportPage = z.infer<typeof reportSchema>;
type Recording = { recorded: boolean; reason?: string };
const query = z.object({
  guardrail: id, version, target: id.optional(), run: id.optional(), report: z.literal("true").optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0), revision: revision.optional(),
  includeEndpoints: z.literal("true").optional(), provider: providerId.optional(), guardrail_id: id.optional(),
  action: z.literal("dataset").optional(), dataset_id: id.optional(), dataset_version: version.optional(),
}).strict();
type Input = z.infer<typeof query>;
export type EvaluationInput = Input;
export type EvaluationAcceptance = {
  snapshot?: ReportSnapshot;
  guardrail: string;
  version: number;
  configurationRevision: number;
  runId: string;
  dataset: string;
  passed: boolean;
  status: string;
  cases: number;
  results: import("../src/features/nmgr/model").EvaluationCase[];
  startedAt?: string;
  endedAt?: string;
};
export type EvaluationScope = {
  provider?: string | undefined;
  demo?: boolean | undefined;
  workspace: string;
  database?: NmgrPersistence;
  configurationRevision?: number;
  hasEvidence?: boolean;
  record?: (value: EvaluationAcceptance) => Promise<Recording>;
};

const uploadedCaseSchema = z.object({
  input: z.string().min(1).max(8000),
  expected: z.enum(["allow", "block"]),
  phase: z.enum(["input", "output"]).default("input"),
}).strict();
const uploadedDatasetSchema = z.object({
  name: z.string().trim().min(1).max(160),
  cases: z.array(uploadedCaseSchema).min(1).max(500),
}).strict();
const evaluationDatasetTemplate = z.object({ draft: z.record(z.string(), z.unknown()) });

export class EvaluationError extends Error {
  upstream?: DeploymentError["upstream"];
  constructor(readonly status: number, readonly code: string, message: string, options?: ErrorOptions) { super(message, options); }
}
const fail = (status: number, code: string, message: string): never => { throw new EvaluationError(status, code, message); };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
function failResponse(error: unknown) {
  if (error instanceof RunConflictError) return json({ error: { code: "evaluation_changed", message: error.message } }, 409);
  if (error instanceof EvaluationError) return json({ error: { code: error.code, message: error.message } }, error.status);
  return json({ error: { code: "evaluation_response_invalid", message: "The evaluation service returned an incompatible response. Check the API version and service logs." } }, 502);
}
function readBindings(env: Env) {
  try {
    const bindings = bindingsSchema.parse(JSON.parse(env.MARKETPLACE_EVALUATION_BINDINGS?.trim() || "{}"));
    const targets = Object.entries(bindings).map(([ref, target]) => `${target}@${ref.split("@")[1]}`);
    if (new Set(targets).size !== targets.length) throw new Error("Duplicate evaluation scope");
    return bindings;
  }
  catch { return fail(503, "evaluation_bindings_invalid", "Check MARKETPLACE_EVALUATION_BINDINGS: map each guardrail ID and revision to an evaluation target ID."); }
}
const loopback = (host: string) => ["127.0.0.1", "localhost", "[::1]", "::1"].includes(host);
export function evaluationEnabled(env: Env) { return isUatEvaluationMock(env) || !!env.MARKETPLACE_EVALUATION_URL?.trim(); }
function allowDemo(env: Env) {
  return evaluationEnabled(env) && (env.MARKETPLACE_DATA_MODE ?? "mock") === "mock" && loopback(env.NITRO_HOST ?? env.HOST ?? "");
}
export function demoEvaluationRefs(env: Env) {
  if (!allowDemo(env)) return [];
  try { return Object.keys(readBindings(env)); } catch { return []; }
}
export function evaluationInput(request: Request): Input {
  const search = new URL(request.url).searchParams;
  const parsed = query.safeParse(Object.fromEntries(search));
  if (!parsed.success || new Set(search.keys()).size !== search.size)
    return fail(422, "evaluation_request_invalid", "Select a valid guardrail revision and evaluation run.");
  const value = parsed.data;
  if (value.includeEndpoints && (request.method !== "GET" || !value.target) ||
      (value.provider || value.guardrail_id) && (request.method !== "POST" || !value.target || !value.provider || !value.guardrail_id))
    return fail(422, "evaluation_request_invalid", "Select an evaluation configuration and a registered provider and endpoint pair.");
  if (value.action === "dataset" && (request.method !== "POST" || !value.target || value.run || value.report || value.dataset_id || value.dataset_version))
    return fail(422, "evaluation_request_invalid", "Dataset upload requires an evaluation configuration.");
  if ((value.dataset_id || value.dataset_version) && (request.method !== "POST" || value.action === "dataset" || !value.dataset_id || !value.dataset_version))
    return fail(422, "evaluation_request_invalid", "Select a dataset ID and version for a new run.");
  if (request.method === "POST" ? !value.revision || value.run || value.report || value.offset :
    request.method !== "GET" || value.revision || (value.target && value.run) || (value.report && !value.run) || (value.offset && !value.report))
    return fail(422, "evaluation_request_invalid", "The evaluation request has incompatible fields.");
  return value;
}

function apiBase(env: Env) {
  if (isUatEvaluationMock(env) || !evaluationEnabled(env)) return fail(503, "evaluation_not_configured", "No Evaluate URL is active. Configure the service in V3 Connections or set marketplace.evaluationUrl in the deployment. No request was sent.");
  try { return evaluationApiBase(env.MARKETPLACE_EVALUATION_URL!); }
  catch { return fail(503, "evaluation_url_invalid", "Configure a valid HTTP(S) MARKETPLACE_EVALUATION_URL without credentials, query or fragment."); }
}

export async function probeEvaluation(env: Env, fetcher: typeof fetch) {
  try {
    const get = client(env, fetcher, true);
    await get("/targets?limit=1", z.object({ items: z.array(z.object({ id })), total: count }));
  } catch (error) {
    if (error instanceof EvaluationError) {
      const failure = new DeploymentError("evaluation", error.code, error.message, undefined, error.status, error.cause);
      if (error.upstream) failure.upstream = error.upstream;
      throw failure;
    }
    throw new DeploymentError("evaluation", "evaluation_response_invalid", "Evaluate did not return a valid target list. Use the evaluation API service URL, not the web UI.", ["MARKETPLACE_EVALUATION_URL"], 502);
  }
}

// Never forward validation inputs, arbitrary upstream messages or headers to the UI/activity log.
const evaluationFields = new Set(["evaluation_session_id", "config_revision", "dataset_id", "dataset_version", "datasets", "provider",
  "guardrail_id", "guardrail_provider", "guardrail_instance_id", "guardrail_bindings", "target_id",
  "environment_id", "environment_version", "execution_mode", "scorer_ids", "scorer_id", "model_id", "runner"]);
function rejectedEvaluation(path: string, payload: unknown) {
  const operation = path.endsWith("/runs") ? "Run submission" : path.endsWith("/config") ? "Configuration lookup"
    : path.startsWith("/datasets/") ? "Dataset request" : "Evaluate request";
  const prefix = operation + " rejected by Evaluate (HTTP 422). ";
  const parsed = z.object({ detail: z.array(z.object({ loc: z.array(z.union([z.string(), z.number()])), type: z.string() })) }).safeParse(payload);
  const reasons = new Set<string>();
  for (const issue of parsed.data?.detail ?? []) {
    const field = issue.loc.findLast((part): part is string => typeof part === "string" && evaluationFields.has(part));
    if (!field) continue;
    const reason = ["extra_forbidden", "value_error.extra"].includes(issue.type) ? "unsupported field"
      : ["missing", "value_error.missing"].includes(issue.type) ? "required field missing" : "invalid value";
    reasons.add(field + " (" + reason + ")");
  }
  if (reasons.size) return prefix + Array.from(reasons).slice(0, 5).join(", ") + ".";
  // Some gateways return a single detail string. Only report recognized field names.
  const textError = z.object({ detail: z.string().optional(), message: z.string().optional() }).safeParse(payload);
  const detail = (textError.data?.detail ?? textError.data?.message ?? "").toLowerCase();
  const mentioned = (detail.match(/[a-z_]+/g) ?? []).filter(word => evaluationFields.has(word));
  if (mentioned.length) return prefix + "Check " + [...new Set(mentioned)].slice(0, 5).join(", ") + ".";
  return prefix + "No recognized validation field was returned. Check the Evaluate service log for this request.";
}

function client(env: Env, fetcher: typeof fetch, probing = false) {
  const base = apiBase(env);
  return async <T>(path: string, schema: z.ZodType<T>, init?: {
    key: string;
    configRevision?: string;
    endpoint?: { provider: string; guardrail_id: string };
    dataset?: { id: string; version: number };
    body?: unknown;
  }) => {
    let response: Response;
    const requestId = nmgrRequestContext.getStore()?.requestId;
    try {
      const payload = init?.body ?? (init ? {
        config_revision: init.configRevision,
        ...init.endpoint,
        ...(init.dataset ? { dataset_id: init.dataset.id, dataset_version: init.dataset.version } : {}),
      } : undefined);
      response = await fetcher(base + path, {
        method: init ? "POST" : "GET", redirect: probing ? "manual" : "error", signal: AbortSignal.timeout(12_000),
        headers: {
          Accept: "application/json",
          ...(requestId ? { "X-Request-ID": requestId } : {}),
          ...(env.MARKETPLACE_EVALUATION_TOKEN ? { Authorization: `Bearer ${env.MARKETPLACE_EVALUATION_TOKEN.trim()}` } : {}),
          ...(env.MARKETPLACE_EVALUATION_PROJECT_ID ? { "X-Project-ID": env.MARKETPLACE_EVALUATION_PROJECT_ID.trim() } : {}),
          ...(init ? { "Content-Type": "application/json", "Idempotency-Key": init.key } : {}),
        },
        ...(init ? { body: JSON.stringify(payload) } : {}),
      });
    } catch (error) {
      throw new EvaluationError(503, "evaluation_unreachable", error instanceof Error && error.name === "TimeoutError"
        ? "The evaluation service timed out. Check its health, network and logs."
        : "Cannot reach the evaluation service. Check its URL, network and trusted TLS settings.", { cause: error });
    }
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const contentType = type && /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,48}$/.test(type) ? type : null;
    const reject = (status: number, code: string, message: string): never => {
      const error = new EvaluationError(status, code, message);
      error.upstream = { httpStatus: response.status, contentType };
      throw error;
    };
    if (response.status === 422 && contentType === "application/json")
      return reject(422, "evaluation_rejected", rejectedEvaluation(path, await response.json().catch(() => null)));
    if (!response.ok || contentType !== "application/json") void response.body?.cancel().catch(() => {});
    if (!response.ok) {
      if (response.status >= 300 && response.status < 400) return reject(502, "evaluation_redirect", "The Evaluate API redirected the request. Verify that the URL serves the API directly rather than a login page.");
      if ([401, 403].includes(response.status)) return reject(502, "evaluation_credentials", "The evaluation service rejected Marketplace credentials. Check its token and project access.");
      if (response.status === 404) return reject(404, "evaluation_not_found", probing ? "The Evaluate target catalog route was not found. Check the API base URL and gateway routing." : "The evaluation target, run or report was not found in the configured project.");
      if (response.status === 409) return reject(409, "evaluation_changed", "The evaluation configuration changed or the service rejected the request as conflicting. Reload before starting a new run.");
      if (response.status === 422) return reject(422, "evaluation_rejected", rejectedEvaluation(path, null));
      if (response.status === 429 || response.status >= 500) return reject(503, "evaluation_busy", `The evaluation service is temporarily unavailable (HTTP ${response.status}).`);
      return reject(502, "evaluation_api_error", `The evaluation service returned HTTP ${response.status}. Check gateway routing and service logs.`);
    }
    if (contentType !== "application/json")
      return reject(502, "evaluation_response_invalid", "Evaluate returned a non-JSON response. Check whether the URL routes to the API, a web page, or an authentication gateway.");
    try { return schema.parse(await response.json()); }
    catch { return reject(502, "evaluation_response_invalid", "Evaluate returned an incompatible JSON response. Check the API version and gateway routing."); }
  };
}

const targetListSchema = z.object({
  total: count,
  items: z.array(z.object({ id, name: z.string().nullish(), version: version.nullish() })),
});
const registrySchema = z.object({ providers: z.array(z.object({
  id: providerId,
  instances: z.array(z.object({ id, name: z.string().optional(), enabled: z.boolean() })),
})) });
async function endpointOptions(get: ReturnType<typeof client>, config: z.infer<typeof configSchema>) {
  try {
    const registry = await get("/guardrail-instances", registrySchema);
    const endpoints = registry.providers.flatMap(provider => provider.instances.filter(instance => instance.enabled).map(instance => ({
      id: instance.id, name: instance.name || instance.id, provider: provider.id,
      isDefault: config.default_endpoint?.provider === provider.id && config.default_endpoint.guardrail_id === instance.id,
    })));
    return { endpoints };
  } catch (error) {
    // The registry only supplies optional overrides; Evaluate resolves an omitted endpoint.
    if (!(error instanceof EvaluationError)) throw error;
    return { endpointError: error.message };
  }
}
async function evaluationCatalog(get: ReturnType<typeof client>) {
  const configurations = new Map<string, { id: string; name: string; version?: number }>();
  let offset = 0;
  for (;;) {
    const page = await get(`/targets?limit=100&offset=${offset}`, targetListSchema);
    const before = configurations.size;
    for (const item of page.items) configurations.set(item.id, {
      id: item.id, name: item.name || item.id, ...(item.version != null && { version: item.version }),
    });
    offset += page.items.length;
    if (configurations.size >= page.total) return [...configurations.values()];
    if (configurations.size === before || offset >= page.total)
      return fail(502, "evaluation_catalog_incomplete", "Evaluate returned an incomplete configuration list. Refresh to reload it.");
  }
}

// A displayed page is not necessarily the first page. Only a contiguous,
// internally consistent report can become workflow evidence.
export async function collectEvidence(
  visible: ReportPage, visibleOffset: number, readPage: (offset: number) => Promise<ReportPage>,
): Promise<EvaluationAcceptance["results"] | null> {
  const { total, matched, mismatches, errors, evaluation_id } = visible;
  if (!total || matched + mismatches + errors !== total) return null;
  const results: EvaluationAcceptance["results"] = [];
  const ids = new Set<string>();
  let failed = 0, errored = 0;
  for (let i = 0; i < 101; i++) {
    const offset = results.length;
    const page = offset === visibleOffset ? visible : await readPage(offset);
    if (page.evaluation_id !== evaluation_id || page.status !== "COMPLETED" ||
        JSON.stringify("overall" in page ? page.overall : null) !== JSON.stringify("overall" in visible ? visible.overall : null) ||
        JSON.stringify(page.benchmarks) !== JSON.stringify(visible.benchmarks) ||
        JSON.stringify(page.datasets) !== JSON.stringify(visible.datasets) ||
        page.total !== total || page.matched !== matched || page.mismatches !== mismatches ||
        page.errors !== errors || !page.results.length || offset + page.results.length > total) return null;
    for (const row of page.results) {
      const caseId = (row.caseid || row.sample_id || row.id)!;
      if (caseId.length > 160 || !caseId.trim() || ids.has(caseId)) return null;
      ids.add(caseId);
      if (row.status === "FAIL") failed++;
      if (row.status === "ERROR") errored++;
      const expected = (row.guardrail_result?.classifications ?? []).map(label => label.expected).filter(Boolean).join(" / ").slice(0, 500);
      const observed = (row.guardrail_result?.classifications ?? [])
        .map(label => label.predicted).filter((label): label is string => !!label).join(" / ").slice(0, 500);
      results.push({
        caseId, passed: row.status === "PASS", status: row.status, ...identity.parse(row),
        classifications: row.guardrail_result?.classifications ?? [], httpStatus: row.guardrail_result?.http_status,
        ...(expected ? { expectedDecision: expected } : {}),
        ...(observed ? { actualDecision: observed } : {}),
        ...(row.status === "ERROR" ? { reason: "Evaluate reported an error for this case." } : {}),
      });
    }
    if (page.nextOffset == null)
      return results.length === total && failed === mismatches && errored === errors ? results : null;
    if (page.nextOffset !== results.length || page.nextOffset >= total) return null;
  }
  return null;
}

export { client as evaluationClient, apiBase as evaluationBase, configSchema as evaluationConfig, runSchema as evaluationRun, reportSchema as evaluationReport };

export async function guardrailEvaluation(
  request: Request, env: Env, authorize: (input: Input) => Promise<EvaluationScope> | EvaluationScope, fetcher: typeof fetch = fetch,
) {
  try {
    const input = evaluationInput(request);
    const scope = await authorize(input);
    if (isUatEvaluationMock(env)) {
      // V3 starts runs through the authenticated Workspace command and reads
      // history from the revision. This route only supplies the built-in catalog.
      if (request.method !== "GET" || !scope.database || input.run || input.report || input.provider || input.guardrail_id)
        return fail(422, "evaluation_request_invalid", "Use the Workspace evaluation action and results for this revision.");
      if (!input.target) return json({ configurations: [mockTarget], history: [] });
      if (input.target !== mockTarget.id) return fail(404, "evaluation_not_found", "Unknown built-in evaluation suite.");
      return json({ setup: { target: mockTarget.id, revision: mockConfig.revision, demo: false, endpoint: null,
        datasets: mockDatasets.map(d => ({ id: d.dataset_id, name: d.dataset_name, version: d.dataset_version })) }, history: [] });
    }
    const get = client(env, fetcher);
    const records = scope.database ? new EvaluationRunHistory(scope.database, scope.workspace, input.guardrail,
      input.version, apiBase(env), env.MARKETPLACE_EVALUATION_PROJECT_ID?.trim() ?? "") : undefined;
    if (records && !input.target && !input.run) {
      if (request.method === "POST") return fail(422, "evaluation_target_required", "Select an evaluation configuration before starting a run.");
      return json({ configurations: await evaluationCatalog(get), history: await records.recent() });
    }
    if (!records && input.target) return fail(422, "evaluation_request_invalid", "Configuration selection requires the V3 Evaluation page.");
    const savedRun = records && input.run ? await records.find(input.run) : undefined;
    if (records && input.run && !savedRun)
      return fail(404, "evaluation_not_found", "This run was not started from the selected Guardrail version.");
    const bindings = records ? {} : readBindings(env), ref = `${input.guardrail}@${input.version}`;
    if (scope.demo && !Object.hasOwn(bindings, ref)) return fail(404, "evaluation_not_bound", "No independent evaluation is mapped to this demo guardrail revision.");
    const target = input.target ?? savedRun?.target ?? bindings[ref] ?? input.guardrail;
    if (!Object.hasOwn(bindings, ref) && Object.entries(bindings).some(([other, mapped]) => mapped === target && other.endsWith(`@${input.version}`)))
      return fail(404, "evaluation_not_bound", "This evaluation target is mapped to a different guardrail.");
    const targetPath = `/targets/${encodeURIComponent(target)}`;
    const datasetRegistry = records
      ? new EvaluationDatasetRegistry(scope.database!, scope.workspace, input.guardrail, input.version, apiBase(env), env.MARKETPLACE_EVALUATION_PROJECT_ID?.trim() ?? "", target)
      : undefined;
    const providerMatches = (provider: string) => !scope.provider || normalizedProvider(provider) === normalizedProvider(scope.provider);
    const viewRun = (run: z.infer<typeof runSchema>, targetVersion: number) => {
      if (run.target_id !== target || run.snapshot.target.version !== targetVersion || (!records && (run.execution_mode !== "guardrail" || !run.guardrail_provider || !providerMatches(run.guardrail_provider))))
        return fail(404, "evaluation_not_found", "This evaluation run does not belong to the selected guardrail revision.");
      return { id: run.id, status: run.status, phase: run.phase, completed: run.completed, total: run.sample_count, createdAt: run.created_at };
    };
    if (input.run) {
      const run = await get(`/runs/${encodeURIComponent(input.run)}`, runSchema);
      if (run.id !== input.run) throw new Error("Unexpected run ID");
      const result = viewRun(run, savedRun?.targetVersion ?? input.version);
      if (savedRun && (run.config_revision && run.config_revision !== savedRun.configRevision ||
          savedRun.experimentId && savedRun.experimentId !== run.experiment_id ||
          savedRun.endpoint && (run.guardrail_instance_id !== savedRun.endpoint.id ||
            !run.guardrail_provider || normalizedProvider(run.guardrail_provider) !== savedRun.endpoint.provider) ||
          savedRun.status !== "RUNNING" && savedRun.status !== run.status))
        return fail(409, "evaluation_changed", "The upstream run no longer matches the saved evaluation. Refresh the run history.");
      let trackedRun = savedRun;
      if (trackedRun && records && (trackedRun.status !== result.status || !trackedRun.experimentId)) {
        trackedRun = await records.remember({ ...trackedRun, status: result.status, experimentId: run.experiment_id });
      }
      if (!input.report) return json({ run: { ...result, ...(trackedRun && publicRun(trackedRun)) } });
      let report;
      try { report = await get(`/reports/${encodeURIComponent(run.experiment_id)}?offset=${input.offset}&limit=25`, reportSchema); }
      catch (error) {
        if (error instanceof EvaluationError && error.status === 404)
          return fail(404, "evaluation_report_pending", "The evaluation report is not available yet.");
        throw error;
      }
      if (report.evaluation_id !== run.experiment_id) throw new Error("Unexpected report ID");
      let acceptance: Recording | undefined;
      if (trackedRun && records && scope.record && report.status === "COMPLETED") {
        // Workspace evidence takes precedence over the old, potentially stale, history flag.
        if (trackedRun.configurationRevision === undefined ||
            scope.configurationRevision !== undefined && trackedRun.configurationRevision !== scope.configurationRevision) {
          acceptance = { recorded: false, reason: "configuration_changed" };
        } else if (scope.hasEvidence ?? trackedRun.evidenceRecorded) {
          acceptance = { recorded: true };
        } else {
          const results = run.status === "COMPLETED" && run.sample_count === report.total
            ? await collectEvidence(report, input.offset, offset =>
                get(`/reports/${encodeURIComponent(run.experiment_id)}?offset=${offset}&limit=25`, reportSchema))
            : null;
          acceptance = results ? await scope.record({
            guardrail: input.guardrail, version: input.version,
            configurationRevision: trackedRun.configurationRevision,
            snapshot: buildSnapshot(trackedRun, { ...report, overall: "overall" in report ? report.overall : undefined }, trackedRun.bindings ?? run.guardrail_bindings ?? []),
            runId: trackedRun.id, dataset: trackedRun.dataset?.name ?? trackedRun.targetName ?? target,
            passed: results.every(row => row.passed), status: report.status, cases: report.total, results,
            startedAt: trackedRun.createdAt, endedAt: new Date().toISOString(),
          }) : { recorded: false, reason: "inconsistent_report" };
          if (acceptance.recorded) await records.remember({ ...trackedRun, evidenceRecorded: true });
        }
      }
      return json({ report: {
        ...(acceptance && { acceptance }),
        status: report.status, total: report.total, offset: input.offset, nextOffset: report.nextOffset,
        matched: report.matched, mismatches: report.mismatches, errors: report.errors,
        rows: report.results.map(row => ({
          id: (row.caseid || row.sample_id || row.id)!.slice(0, 160), status: row.status, httpStatus: row.guardrail_result?.http_status,
          labels: (row.guardrail_result?.classifications ?? []).slice(0, 12).map(label => ({ expected: label.expected?.slice(0, 80), observed: label.predicted?.slice(0, 80) })),
        })),
      } });
    }
    const config = await get(targetPath + "/config", configSchema);
    if (config.id !== target || (!records && (config.version !== input.version || config.execution_mode !== "guardrail")))
      return fail(409, "evaluation_revision_mismatch", "Select a published Guardrail evaluation configuration.");
    const override = input.provider && input.guardrail_id ? { provider: input.provider, guardrail_id: input.guardrail_id } : undefined;
    if (override && (!records || config.execution_mode !== "guardrail"))
      return fail(422, "evaluation_request_invalid", "Endpoint selection requires a Guardrail-mode configuration.");
    if (!records) {
      const endpoint = config.default_endpoint;
      if (!endpoint?.guardrail_id || !endpoint.provider || !providerMatches(endpoint.provider))
        return fail(409, "evaluation_endpoint_missing", "Configure a default Guardrail endpoint for this evaluation configuration.");
    }
    if (config.data_source !== "published" || !config.datasets.length)
      return fail(422, "evaluation_datasets_missing", "Publish a dataset in this evaluation configuration before uploading or running cases.");
    const configuredDatasets: EvaluationDataset[] = config.datasets.map(d => {
      const benchmark = config.benchmarks.find(b => b.dataset_id === d.dataset_id && b.dataset_version === d.dataset_version);
      return { id: d.dataset_id, version: d.dataset_version,
        name: d.dataset_name?.trim() || benchmark?.dataset_name?.trim() || benchmark?.name?.trim() || d.dataset_id };
    });
    const uploadedDatasets = datasetRegistry ? await datasetRegistry.recent() : [];
    const availableDatasets: EvaluationDataset[] = mergeEvaluationDatasets(configuredDatasets, uploadedDatasets);
    const requestedDataset = input.dataset_id
      ? availableDatasets.find(dataset => dataset.id === input.dataset_id && dataset.version === input.dataset_version)
      : undefined;
    if (input.dataset_id && !requestedDataset)
      return fail(422, "evaluation_dataset_missing", "Select an available dataset for this evaluation configuration.");
    const requestKey = () => {
      const key = request.headers.get("idempotency-key");
      if (!key || !z.string().uuid().safeParse(key).success)
        return fail(422, "evaluation_request_invalid", "This evaluation request requires a valid request ID.");
      return key;
    };
    if (input.action === "dataset") {
      if (!records || !input.target || !input.revision)
        return fail(422, "evaluation_request_invalid", "Dataset upload requires the V3 Evaluation page.");
      if (input.revision !== config.revision)
        return fail(409, "evaluation_changed", "The evaluation configuration changed. Reload before uploading a dataset.");
      const key = requestKey();
      let body: unknown;
      try { body = await request.json(); }
      catch { return fail(422, "evaluation_dataset_invalid", "Upload a JSON object with a dataset name and at least one valid case."); }
      const parsed = uploadedDatasetSchema.safeParse(body);
      if (!parsed.success)
        return fail(422, "evaluation_dataset_invalid", "Each case needs a non-empty input, expected allow/block and phase input/output; name the dataset before uploading.");
      const templateId = config.datasets[0]!.dataset_id;
      const template = await get(`/datasets/${encodeURIComponent(templateId)}`, evaluationDatasetTemplate);
      const datasetId = "mp-" + createHash("sha256").update(JSON.stringify([scope.workspace, input.guardrail, input.version, target, key])).digest("hex").slice(0, 40);
      const now = new Date().toISOString();
      const rows = parsed.data.cases.map((entry, index) => ({
        caseid: `case-${index + 1}`,
        input: entry.input,
        label: entry.expected === "block" ? "unsafe" : "safe",
        phase: entry.phase,
        strategy: "marketplace-guardrail",
      }));
      const value = {
        ...template.draft,
        name: parsed.data.name,
        objective: typeof template.draft.objective === "string" && template.draft.objective ? template.draft.objective : "Verify Guardrail decisions for Marketplace acceptance",
        description: typeof template.draft.description === "string" ? template.draft.description : "",
        tags: Array.isArray(template.draft.tags) ? template.draft.tags : [],
        rows,
      };
      await get(`/datasets/${encodeURIComponent(datasetId)}`, z.unknown(), {
        key, body: { id: datasetId, draft: value, versions: [{ ...value, version: 1, publishedAt: now }] },
      });
      const uploaded: EvaluationDataset = { id: datasetId, version: 1, name: parsed.data.name, uploaded: true, cases: parsed.data.cases.length, createdAt: now };
      await datasetRegistry!.remember(uploaded);
      return json({ dataset: uploaded }, 201);
    }
    if (request.method === "POST") {
      const key = requestKey();
      if (input.revision !== config.revision) return fail(409, "evaluation_changed", "The evaluation configuration changed. Reload before starting a new run.");
      const endpoint = override ?? config.default_endpoint;
      // The V3 evaluation panel no longer offers an endpoint picker: the
      // connected Evaluate configuration decides which Guardrail endpoint runs.
      if (records && config.execution_mode !== "guardrail")
        return fail(409, "evaluation_provider_mismatch", "Select a Guardrail-mode evaluation configuration.");
      const datasetKey = requestedDataset ? `${requestedDataset.id}@${requestedDataset.version}` : "";
      const idempotencyKey = createHash("sha256").update(JSON.stringify(records ? [scope.workspace, ref, target, config.revision, datasetKey, key] : [scope.workspace, ref, key])).digest("hex");
      // A sole published dataset is already pinned by config_revision. Some Evaluate deployments
      // reject dataset override fields. Never drop an actual selection or retry a POST blindly.
      const pinnedDataset = requestedDataset && !requestedDataset.uploaded && configuredDatasets.length === 1 &&
        requestedDataset.id === configuredDatasets[0]!.id && requestedDataset.version === configuredDatasets[0]!.version;
      const run = await get(targetPath + "/runs", runSchema, {
        key: idempotencyKey, configRevision: config.revision,
        ...(override && { endpoint: override }),
        ...(requestedDataset && !pinnedDataset && { dataset: { id: requestedDataset.id, version: requestedDataset.version } }),
      });
      // The configuration document and its execution target have independent versions.
      if (records && run.execution_mode !== "guardrail")
        return fail(409, "evaluation_provider_mismatch", "The returned run is not a Guardrail evaluation.");
      if (records && run.config_revision && run.config_revision !== config.revision)
        return fail(409, "evaluation_changed", "Evaluate returned a run for a different configuration revision.");
      if (override && (run.guardrail_instance_id !== override.guardrail_id || !run.guardrail_provider ||
          normalizedProvider(run.guardrail_provider) !== normalizedProvider(override.provider)))
        return fail(409, "evaluation_endpoint_mismatch", "Evaluate returned a run for a different Guardrail endpoint. Check the run before retrying.");
      const targetVersion = records ? run.snapshot.target.version : config.version;
      const result = viewRun(run, targetVersion);
      if (!records) return json({ run: result }, 202);
      const entry = { ...(run.guardrail_bindings?.length && { bindings: run.guardrail_bindings }), benchmarks: config.benchmarks, id: result.id, status: result.status, createdAt: result.createdAt, target, experimentId: run.experiment_id,
        ...(run.guardrail_provider && run.guardrail_instance_id &&
          { endpoint: { provider: normalizedProvider(run.guardrail_provider), id: run.guardrail_instance_id } }),
        targetName: run.snapshot.target.name || config.name || target, targetVersion, configRevision: config.revision,
        ...(requestedDataset && { dataset: { ...requestedDataset } }),
        ...(scope.configurationRevision !== undefined && { configurationRevision: scope.configurationRevision }),
      };
      const saved = await records.remember(entry);
      return json({ run: { ...result, ...publicRun(saved) } }, 202);
    }
    const history = records ? null : await get(`/guardrail-reports?config_id=${encodeURIComponent(target)}&config_version=${input.version}`, historySchema);
    return json({
      setup: { ...(records && config.execution_mode === "guardrail" && { supportsEndpointSelection: true }),
        ...(records && input.includeEndpoints && config.execution_mode === "guardrail" ? await endpointOptions(get, config) : {}),
        revision: config.revision, target, demo: !!scope.demo, endpoint: config.default_endpoint?.guardrail_id ?? null,
        datasets: availableDatasets },
      history: records ? await records.recent() : history!.items.filter(row => row.config_id === target && row.config_version === input.version && providerMatches(row.provider))
        .slice(0, 12).map(row => ({ id: row.report_id, status: row.status, createdAt: row.created_at })),
    });
  } catch (error) { return failResponse(error); }
}

export function demoGuardrailEvaluation(request: Request, env = process.env, fetcher: typeof fetch = fetch) {
  return guardrailEvaluation(request, env, () => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (!allowDemo(env) || !loopback(url.hostname) || (origin && origin !== url.origin) ||
        (request.method === "POST" && !origin) || request.headers.get("sec-fetch-site") === "cross-site" ||
        request.headers.get("x-marketplace-role") !== "IT Admin")
      return fail(403, "evaluation_demo_access_denied", "Independent demo evaluation is only available to Tech on a loopback Marketplace.");
    return { demo: true, workspace: "marketplace-loopback-demo" };
  }, fetcher);
}
