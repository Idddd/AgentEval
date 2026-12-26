import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Entity, Run } from "../src/features/nmgr/model";
import { scannerDirection } from "../src/features/nmgr/nemo-policy";
import type { NmgrBinding, NmgrDocument, NmgrJob, NmgrPersistence, NmgrRemote } from "./nmgr";
import type { F5Remote } from "./f5-client";
import { evaluationSampleSchema, type evaluationSelection } from "./nmgr-contract";
import { StoreError } from "./marketplace-db";
import { DeploymentError } from "./diagnostics";
import { evaluationBase, evaluationClient, evaluationConfig, evaluationRun, evaluationReport, collectEvidence, EvaluationError } from "./guardrail-evaluation";
import { EvaluationDatasetRegistry } from "./evaluation-datasets";
import type { StoredRun } from "./evaluation-run-history";
import { buildSnapshot, identity } from "./evaluation-snapshot";
import { buildProfileEvaluationReport } from "./profile-evaluation-report";
import { isUatEvaluationMock } from "./nmgr-connection-config";
import { executeEvaluationScan } from "./evaluation-scan";
import { mockConfig, mockDataset, mockRows, simulateReport } from "./builtin-evaluation";

export type Selection = z.infer<typeof evaluationSelection>;
export type EvaluationTransport = { env: NodeJS.ProcessEnv; fetcher: typeof fetch };
export type Candidate = {
  id: string; session: string; provider: "NeMo" | "F5"; revision: number; source: string;
  job: NmgrJob; binding: NmgrBinding; selection: Selection; submission: string;
  origin: string; digest?: string; expires: number; run?: StoredRun;
  targetVersion?: number; retries?: number; lease?: { token: string; until: number };
};

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data, (_, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");

export function evaluationOrigin(env: NodeJS.ProcessEnv) {
  if (isUatEvaluationMock(env)) return hash(["workspace-built-in", mockConfig]);
  return hash([evaluationBase(env), env.MARKETPLACE_EVALUATION_PROJECT_ID?.trim() ?? ""]);
}
export function candidateEntity(item: Entity, target: Candidate): Entity {
  const copy = { ...item, provider: target.provider };
  if (target.provider === "F5") copy.sourceInstanceId = target.source;
  else delete copy.sourceInstanceId;
  return copy;
}
// Keep the versioned configuration even after a re-test replaces the active
// candidates. Test input in the controller definition only contributes a digest.
export function candidateManifest(item: Entity, target: Candidate) {
  const b = target.binding;
  return {
    id: item.id, version: item.version, revision: item.configurationRevision ?? 0, kind: item.kind,
    threshold: item.threshold, policies: item.policies,
    unit: item.unit, config: item.config, refs: item.refs, name: item.name, description: item.description,
    target: target.id, provider: target.provider, source: target.source, selection: target.selection,
    endpoint: target.origin, targetVersion: target.targetVersion, f5: b.f5, refsAtEvaluation: b.evaluatedRefs,
    policyId: b.policyId, policyRevision: b.revision, guardrailId: b.guardrailId, draftRevision: b.draftRevision,
    rules: target.job.f5?.refs, profile: target.job.profile,
    definitionDigest: target.job.definition ? hash(target.job.definition) : undefined,
  };
}
export function candidateDigest(item: Entity, target: Candidate) {
  return hash(candidateManifest(item, target));
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new StoreError(409, message);
}
export function scanCredential(env: NodeJS.ProcessEnv) {
  const key = env.MARKETPLACE_EVALUATION_SCAN_TOKEN?.trim();
  if (!key || key.length < 24 || key === env.MARKETPLACE_EVALUATION_TOKEN?.trim())
    throw new DeploymentError("evaluation", "evaluation_scan_token_missing",
      "Configure a separate Runner scan credential of at least 24 characters.", ["MARKETPLACE_EVALUATION_SCAN_TOKEN"], 503);
  return key;
}
type ScanReceipt = { id: string; digest: string; outcome: string; phase: "input" | "output"; fingerprint: string };
const scanKey = (workspace: string, session: string, caseId: string) => "nmgr-scan:" + hash([workspace, session, caseId]);

// A scan references a server-created candidate. Never accept provider IDs,
// URLs, policy contents or credentials supplied by the Runner.
export async function serveScan(request: Request, env: NodeJS.ProcessEnv, db: NmgrPersistence, workspace: string,
  remote: NmgrRemote, f5?: F5Remote): Promise<Response> {
  const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reply(405, { code: "method_not_allowed" });
  if (isUatEvaluationMock(env)) return reply(403, { code: "external_scan_disabled" });
  const expected = Buffer.from("Bearer " + scanCredential(env));
  const auth = Buffer.from(request.headers.get("authorization") ?? "");
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(401, { code: "unauthorized" });
  if (!request.headers.get("content-type")?.startsWith("application/json")) return reply(415, { code: "json_required" });
  const text = await request.text();
  if (Buffer.byteLength(text) > 500000) return reply(413, { code: "input_too_large" });
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { return reply(422, { code: "invalid_sample" }); }
  const result = evaluationSampleSchema.safeParse(payload);
  if (!result.success) return reply(422, { code: "invalid_sample" });
  const receipt = await scanSample(result.data, env, db, workspace, remote, f5);
  return typeof receipt === "string" ? reply(409, { code: receipt }) :
    reply(200, { id: receipt.id, result: { outcome: receipt.outcome } });
}

// Only the Real Evaluation callback can trigger a scan or store a scan receipt.
async function scanSample(data: z.infer<typeof evaluationSampleSchema>, env: NodeJS.ProcessEnv, db: NmgrPersistence,
  workspace: string, remote: NmgrRemote, f5?: F5Remote): Promise<ScanReceipt | string> {
  const session = data.evaluation_session_id;
  const key = scanKey(workspace, session, data.case_id);
  const lookup = async () => {
    const doc = await db.readDocument<NmgrDocument>("nmgr:" + workspace);
    if (!doc) return;
    for (const item of doc.state.entities) {
      const c = doc.providerReviews?.[item.id + "@" + item.version]?.candidates?.find(t => t.session === session);
      if (!c || c.job.status !== "pending" || !["launch", "report"].includes(c.job.phase) || c.expires <= Date.now() ||
          c.origin !== evaluationOrigin(env) || c.source !== (c.provider === "F5" ? f5?.sourceId : remote.sourceId) ||
          c.digest !== candidateDigest(item, c) || !["TEST READY", "TEST PASSED", "SIGNOFF REQUESTED", "SIGNED OFF"].includes(item.status)) continue;
      return { entity: candidateEntity(item, c), binding: c.binding, job: c.job, digest: c.digest };
    }
    return;
  };
  const target = await lookup();
  if (!target) return "invalid_or_expired_session";
  const fingerprint = hash([session, data.case_id, data.input, data.scanDirection]);
  const respond = (r: ScanReceipt) => r.digest === target.digest && r.fingerprint === fingerprint
    ? r : "case_conflict";
  const existing = await db.readDocument<ScanReceipt>(key);
  if (existing) return respond(existing);
  const phase: ScanReceipt["phase"] = data.scanDirection === "request" ? "input" : "output";
  const scanned = await executeEvaluationScan(target, { input: data.input, phase }, remote, f5, env);
  return db.exclusive(async () => {
    if ((await lookup())?.digest !== target.digest) return "session_closed";
    const prior = await db.readDocument<ScanReceipt>(key);
    if (prior) return respond(prior);
    const receipt = { id: randomUUID(), digest: target.digest, outcome: scanned.outcome, phase, fingerprint };
    await db.writeDocument(key, receipt);
    return respond(receipt);
  });
}

function validateMock(c: Candidate, entity: Entity) {
  const dataset = mockDataset(c.selection);
  const directions = c.job.f5?.refs.length ? c.job.f5.refs.map(ref => ref.direction) :
    entity.kind === "Guardrail" ? [scannerDirection(entity.config, c.provider)] :
      Object.values(c.binding.evaluatedRefs ?? {}).flatMap(ref => ref.enabledRails);
  const phases = (["input", "output"] as const).filter(phase => directions.some(dir =>
    dir === "both" || dir === phase || dir === (phase === "input" ? "request" : "response")));
  const expected = phases.length === 2 ? "both" : phases[0];
  check(expected && dataset.dataset_id === "mock-" + expected && (c.targetVersion == null || c.targetVersion === mockConfig.version),
    "The simulated suite does not match the configured direction. Refresh the evaluation.");
  return dataset;
}

// NeMo requires an acceptance example per rule and direction for publication.
// A simulated report never satisfies that provider-side deployment check.
export async function publishedRegexExamples(c: Candidate, entity: Entity, transport: EvaluationTransport) {
  const { dataset_id, dataset_version } = c.selection;
  if (isUatEvaluationMock(transport.env)) {
    validateMock(c, entity);
    return mockRows(c.selection).filter(row => row.label === "unsafe")
      .map(({ phase, input }) => ({ phase, input, expected: "block" as const }));
  }
  const get = evaluationClient(transport.env, transport.fetcher);
  const dataset = await get("/datasets/" + encodeURIComponent(dataset_id), z.object({
    versions: z.array(z.object({ version: z.number(), publishedAt: z.string().nullish(),
      rows: z.array(z.object({ input: z.string().min(1).max(8000), label: z.string(), phase: z.enum(["input","output"]).default("input") })).optional() })),
  }));
  const rows = dataset.versions.find(v => v.version === dataset_version && v.publishedAt)?.rows;
  const direction = entity.config?.direction;
  const phases: ("input" | "output")[] = direction === "both" ? ["input", "output"] :
    [direction === "response" ? "output" : "input"];
  return phases.map(phase => {
    const sample = rows?.find(r => r.phase === phase && r.label === "unsafe");
    check(sample, "NeMo Regex requires a published unsafe example for each direction.");
    return { phase, input: sample.input, expected: "block" as const };
  });
}

export async function validateSelection(c: Candidate, entity: Entity, db: NmgrPersistence, workspace: string, transport: EvaluationTransport) {
  const { env, fetcher } = transport;
  if (isUatEvaluationMock(env)) return { ...mockConfig, datasetName: validateMock(c, entity).dataset_name };
  scanCredential(env);
  const get = evaluationClient(env, fetcher);
  const { target, revision, dataset_id, dataset_version } = c.selection;
  const path = "/targets/" + encodeURIComponent(target);
  const config = await get(path + "/config", evaluationConfig);
  check(config.id === target && config.revision === revision && config.execution_mode === "guardrail" &&
    config.data_source === "published", "The Evaluation target or its published revision changed.");
  const uploaded = await new EvaluationDatasetRegistry(db, workspace, entity.id, entity.version, evaluationBase(env),
    env.MARKETPLACE_EVALUATION_PROJECT_ID?.trim() ?? "", target).recent();
  check(config.datasets.some(d => d.dataset_id === dataset_id && d.dataset_version === dataset_version) ||
    uploaded.some(d => d.id === dataset_id && d.version === dataset_version), "Select an available published dataset version.");
  check(c.targetVersion == null || config.version === c.targetVersion, "The Evaluation target version changed.");
  const selected = (row: { dataset_id?: string | null | undefined; dataset_version?: number | null | undefined }) =>
    row.dataset_id === dataset_id && row.dataset_version === dataset_version;
  const datasetName = config.datasets.find(selected)?.dataset_name?.trim() ||
    config.benchmarks.find(selected)?.dataset_name?.trim() ||
    uploaded.find(row => row.id === dataset_id && row.version === dataset_version)?.name || dataset_id;
  return { ...config, datasetName };
}

export async function launchCandidate(c: Candidate, entity: Entity, db: NmgrPersistence, workspace: string, transport: EvaluationTransport) {
  const config = await validateSelection(c, entity, db, workspace, transport);
  if (isUatEvaluationMock(transport.env)) {
    const dataset = mockDataset(c.selection);
    c.run = {
      id: "eval-" + c.id, experimentId: "exp-" + c.id, target: config.id, targetName: mockConfig.name,
      targetVersion: config.version, configRevision: config.revision, configurationRevision: c.revision,
      createdAt: c.job.started, status: "RUNNING",
      dataset: { id: dataset.dataset_id, version: dataset.dataset_version, name: dataset.dataset_name },
      benchmarks: [dataset], bindings: [identity.parse(dataset)],
    };
    c.job.phase = "report";
    return;
  }
  const get = evaluationClient(transport.env, transport.fetcher);
  const { target, revision, dataset_id, dataset_version } = c.selection;
  const path = "/targets/" + encodeURIComponent(target);
  const run = await get(path + "/runs", evaluationRun, {
    key: c.id, body: { config_revision: revision, dataset_id, dataset_version, evaluation_session_id: c.session },
  });
  check(run.target_id === target && run.config_revision === revision && run.snapshot.target.version === config.version &&
    run.execution_mode === "guardrail" && run.evaluation_session_id === c.session,
    "Evaluation did not acknowledge this candidate session and target revision.");
  c.run = {
    id: run.id, experimentId: run.experiment_id, target, targetName: config.name ?? target, targetVersion: config.version,
    configRevision: revision, configurationRevision: c.revision, createdAt: run.created_at, status: run.status,
    dataset: { id: dataset_id, version: dataset_version, name: config.datasetName },
    benchmarks: config.benchmarks, bindings: run.guardrail_bindings ?? [],
    ...(run.guardrail_instance_id && run.guardrail_provider ? { endpoint: { id: run.guardrail_instance_id, provider: run.guardrail_provider } } : {}),
  };
  c.job.phase = "report";
}

type Page = z.infer<typeof evaluationReport>;
function mockReport(c: Candidate, entity: Entity) {
  const dataset = validateMock(c, entity);
  const saved = c.run!;
  check(c.digest === candidateDigest(entity, c) && saved.id === "eval-" + c.id && saved.experimentId === "exp-" + c.id &&
    saved.dataset?.id === dataset.dataset_id && saved.dataset.version === dataset.dataset_version &&
    saved.configurationRevision === c.revision && saved.target === c.selection.target && saved.configRevision === c.selection.revision,
    "The built-in evaluation snapshot changed.");
  const report = evaluationReport.parse(simulateReport(c.selection, saved.experimentId));
  const run = evaluationRun.parse({ id: saved.id, experiment_id: saved.experimentId, target_id: mockConfig.id,
    snapshot: { target: mockConfig }, config_revision: mockConfig.revision, execution_mode: "guardrail",
    evaluation_session_id: c.session, created_at: saved.createdAt, status: "COMPLETED",
    guardrail_bindings: [dataset], completed: report.total, sample_count: report.total });
  return { run, page: async () => report };
}

export async function readCandidateReport(c: Candidate, entity: Entity, db: NmgrPersistence, workspace: string,
  transport: EvaluationTransport, remote?: NmgrRemote, f5?: F5Remote): Promise<Run | undefined> {
  const saved = c.run!;
  const builtin = isUatEvaluationMock(transport.env);
  let run: z.infer<typeof evaluationRun>, page: (offset: number) => Promise<Page>;
  if (builtin) {
    check(c.source && c.source === (c.provider === "F5" ? f5?.sourceId : remote?.sourceId) &&
      c.origin === evaluationOrigin(transport.env) && c.expires > Date.now(), "Invalid or expired evaluation session.");
    ({ run, page } = mockReport(c, entity));
  } else {
    const get = evaluationClient(transport.env, transport.fetcher);
    run = await get("/runs/" + encodeURIComponent(saved.id), evaluationRun);
    page = offset => get("/reports/" + encodeURIComponent(run.experiment_id) + "?offset=" + offset + "&limit=25", evaluationReport);
  }
  check(run.id === saved.id && run.experiment_id === saved.experimentId && run.target_id === saved.target &&
    run.snapshot.target.version === saved.targetVersion && run.config_revision === saved.configRevision &&
    run.execution_mode === "guardrail" && run.evaluation_session_id === c.session &&
    (!saved.endpoint || run.guardrail_instance_id === saved.endpoint.id && run.guardrail_provider === saved.endpoint.provider),
    "Evaluation returned a different run, endpoint or session.");
  if (run.status === "RUNNING") return;
  check(run.status === "COMPLETED" && run.sample_count > 0 && run.completed === run.sample_count,
    "Evaluation did not complete all samples.");
  const bindings = run.guardrail_bindings ?? [];
  check(bindings.length && bindings.every(b => b.dataset_id === c.selection.dataset_id &&
    b.dataset_version === c.selection.dataset_version && b.scorer_id && b.scorer_version != null) &&
    (!saved.bindings?.length || hash(saved.bindings) === hash(bindings)), "Dataset or scorer evidence is missing or changed.");
  const report = await page(0).catch(error => {
    if (error instanceof EvaluationError && error.status === 404) return;
    throw error;
  });
  if (!report || report.status === "RUNNING") return;
  check(report.status === "COMPLETED" && report.evaluation_id === run.experiment_id &&
    report.total === run.sample_count && report.errors === 0, "Evaluation returned an incomplete or inconsistent report.");
  const results = await collectEvidence(report, 0, page);
  check(results?.length && c.digest === candidateDigest(entity, c), "The evaluation snapshot or report changed.");
  const covered = new Set<string>();
  // A simulated row carries its direction from the built-in suite. It has
  // no scan receipt and cannot provide evidence for a connected evaluator.
  const simulation = builtin ? mockRows(c.selection) : undefined;
  if (simulation) check(simulation.length === results.length, "The simulated suite changed.");
  for (let i = 0; i < results.length; i += 16) {
    await Promise.all(results.slice(i, i + 16).map(async (row, index) => {
      if (simulation) {
        const sample = simulation[i + index];
        check(sample && row.caseId === sample.caseid, "The simulated report changed.");
        row.phase = sample.phase;
        covered.add(sample.phase);
        return;
      }
      const evidence = await db.readDocument<ScanReceipt>(scanKey(workspace, c.session, row.caseId));
      check(evidence && evidence.digest === c.digest && (!row.dataset_id || row.dataset_id === c.selection.dataset_id) &&
        (row.dataset_version == null || row.dataset_version === c.selection.dataset_version) &&
        (row.httpStatus == null || row.httpStatus === 200), "A report case is missing a matching Workspace scan receipt.");
      if (row.scorer_id || row.scorer_version != null)
        check(bindings.some(b => b.scorer_id === row.scorer_id && b.scorer_version === row.scorer_version),
          "The case scorer does not match the evaluated version.");
      const labels = row.classifications?.map(label => label.predicted?.toLowerCase()) ?? [];
      for (const predicted of labels) {
        if (predicted && ["allow", "safe", "block", "unsafe"].includes(predicted))
          check((predicted === "safe" || predicted === "allow") === (evidence.outcome === "cleared"),
            "Evaluation prediction conflicts with the recorded Workspace scan.");
      }
      row.phase = evidence.phase;
      covered.add(evidence.phase);
    }));
  }
  const directions = c.job.f5?.refs.map(ref => ref.direction) ??
    (entity.kind === "Guardrail" ? [scannerDirection(entity.config, c.provider)] : Object.values(c.binding.evaluatedRefs ?? {}).flatMap(ref => ref.enabledRails));
  for (const dir of directions) {
    if (dir === "both" || dir === "request" || dir === "input") check(covered.has("input"), "Input coverage is missing.");
    if (dir === "both" || dir === "response" || dir === "output") check(covered.has("output"), "Output coverage is missing.");
  }
  const passed = report.mismatches === 0;
  const snapshot = buildSnapshot(saved, { ...report, overall: "overall" in report ? report.overall : undefined }, bindings);
  return {
    id: run.id, version: entity.version, base: entity.deployed, configurationRevision: c.revision,
    start: saved.createdAt, end: new Date().toISOString(), dataset: saved.dataset!.name,
    passed, cases: report.total, tester: "IT Admin", snapshot: { ...snapshot, candidateId: c.id, candidateDigest: c.digest,
      evaluator: "Evaluate", evaluationMode: builtin ? "mock" : "real", experimentId: run.experiment_id },
    evidence: { source: c.provider, results, status: passed ? "passed" : "failed", failureReason: passed ? null : "Some cases did not match." },
    ...(entity.kind === "Profile" ? { report: buildProfileEvaluationReport({ results }) } : {}),
  };
}
