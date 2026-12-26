import { cleanupSummary, losingDrafts, deletionPlan, indexBindings, recordCreation, recordNemoWrite, removeCreation, updateCreation, upstreamKey, type Creation } from "./nmgr-created-resources";
import { checkTrash, managesTrash, purgeBackup, restoreDraft, type Tombstone } from "./nmgr-trash";
import { candidateEntity, candidateDigest, candidateManifest, evaluationOrigin, scanCredential, validateSelection, publishedRegexExamples, launchCandidate, readCandidateReport, type Candidate, type EvaluationTransport, type Selection } from "./evaluation-candidate";
import { EvaluationError } from "./guardrail-evaluation";
import { isUatEvaluationMock } from "./nmgr-connection-config";
import { benchmarkScores } from "./benchmark-scores";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { evaluationResults } from "./nmgr-evaluation-results";
import { currentProfileEvaluation, visibleEvaluation, addEntity, editEntity, reviseEntity, transition, isTerminalStatus, retirementBlockers, retirementWait, type Entity, type State, type Role, type EvaluationCase, type ProfileEvaluationReport } from "../src/features/nmgr/model";
import { commandSchema, nativeCommandSchema, caseSchema, type purgeSchema } from "./nmgr-contract";
import { StoreError } from "./marketplace-db";
import { DeploymentError, reportFailure } from "./diagnostics";
import { deleteF5Backup } from "./nmgr-trash-f5";
import { verifySandboxIdentity, verifyF5Bindings, f5Evaluation, f5ProjectFriendlyId, f5Step, type F5Binding, type F5Work } from "./nmgr-f5";
import { hasNativeValidation } from "../src/features/nmgr/release-check";
import { catalogStatus } from "../src/features/nmgr/status-label";
import { availableActions, blocksWorkflow, canCorrectJob, permissionError, readyToEvaluate } from "./nmgr-workflow";
import { type F5Remote, type F5ScannerRef } from "./f5-client";
import { observeResource } from "./nmgr-observation";
import { emptyNemoPolicy, nemoDraftStep } from "./nmgr-draft-sync";
import { discoverNemo, mergeNemo } from "./nmgr-import";
import { catalogFingerprint, discoverF5, mergeF5 } from "./nmgr-f5-import";
import { addRequestMetadata, nmgrRequestContext } from "./nmgr-request-context";
import { normalizeAttributes, normalizeLocation } from "../src/features/nmgr/locations";
import { f5Trace, logF5 } from "./f5-trace";
import { nemoPolicyError, parseNemoPolicy, scannerDirection } from "../src/features/nmgr/nemo-policy";
import { buildProfileEvaluationReport, normalizeEvaluationCase } from "./profile-evaluation-report";

export type NmgrActor = { id: string; name: string; role: Role; unit: string };
type PolicyBinding = { members?: F5ScannerRef[]; policyId: string; policyVersion: string; enabledRuleIds: string[]; enabledRails: string[]; f5?: F5ScannerRef };
export type NmgrBinding = { validationDigest?: string; validatedRunId?: string; evaluatedRefs?: Record<string, PolicyBinding>; draftSyncedAt?: string; f5?: F5Binding; policyId?: string; revision?: number; publishedVersion?: string; ruleIds?: string[]; rails?: string[]; guardrailId?: string; draftRevision?: number; version?: string; publishedRefs?: Record<string, PolicyBinding>; released?: boolean };
type ProfileEvaluationCaseInput = { input: string; expected: "allow" | "block"; phase: "input" | "output" };
export type NmgrJob = { external?: boolean; reviewRevision?: number; evaluationId?: string; traceId?: string; leaseUntil?: number; canCorrect?: boolean; canResume?: boolean; purpose?: "draft-sync" | "profile-evaluation"; expectedRevision?: number; profileEvaluationToken?: string; profileEvaluationCaseIds?: string[]; profileEvaluationCases?: ProfileEvaluationCaseInput[]; f5?: F5Work; actor: string; phase: string; status: "pending" | "failed" | "uncertain" | "done"; started: string; inflight?: boolean; message?: string; runId?: string; dataset?: string; definition?: any; profile?: any };
type Acceptance = {
  id: string; signature: string; actor: string; dataset: string; started: string;
  submissions: string[]; baseline: number; runId?: string; failure?: string;
  prepared?: { job: NmgrJob; binding: NmgrBinding };
};
type Provider = "NeMo" | "F5";
type ProviderDraft = {
  provider: Provider; config: Entity["config"]; revision: number; binding: NmgrBinding;
};
type ProviderReview = {
  candidates?: Candidate[];
  manifests?: Record<string, ReturnType<typeof candidateManifest>>;
  targets?: Provider[];
  alternate?: ProviderDraft;
  decisions?: Record<string, { selectedProvider: Provider } | { selectionFailure: string }>;
};
export type NmgrDocument = {
  creations?: Record<string, Creation[]>;
  approverCleanup?: Record<string, true>;
  purging?: { ids: string[]; token: string; until: number };
  purged?: Record<string, Tombstone>; providerReviews?: Record<string, ProviderReview>; f5Sandboxes?: Record<string, string[]>; schemaVersion?: number; acceptance?: Record<string, Acceptance[]>; revision: number; resourceRevisions?: { baseline: number; through: number; byId: Record<string, number> }; catalogRevisions?: Partial<Record<"NeMo" | "F5", number>>; state: State; requests: Record<string, string>; jobs: Record<string, NmgrJob>; bindings: Record<string, NmgrBinding>; authors: Record<string, string>; requestors: Record<string, string> };
export interface NmgrPersistence {
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  readDocument<T>(id: string): Promise<T | undefined>;
  writeDocument(id: string, value: unknown): Promise<void>;
}
export interface NmgrRemote { sourceId?: string; request(path: string, method?: string, body?: unknown): Promise<any> }
export function blocksEvaluation(job?: Pick<NmgrJob, "status" | "inflight" | "purpose">): boolean {
  return !!job && (job.status === "pending" || job.status === "uncertain" || !!job.inflight ||
    job.purpose === "draft-sync" && job.status !== "done");
}

function validCaseIds(rows: { caseId: string }[]): boolean {
  const ids = rows.map(row => row.caseId.trim());
  return ids.length > 0 && ids.every(id => id && id !== "unknown-case") && new Set(ids).size === ids.length;
}
function fail(status: number, message: string): never { throw new StoreError(status, message); }
const now = () => new Date().toISOString();
const workspaceSchema = 1;
const empty = (): NmgrDocument => ({ schemaVersion: workspaceSchema, revision: 0, state: { entities: [], audit: [] }, requests: {}, jobs: {}, bindings: {}, authors: {}, requestors: {} });
const scope = (entity: Entity, actor: NmgrActor) => actor.role === "IT Admin" || entity.unit === actor.unit;
const keyFor = (e: Entity) => `${e.id}@${e.version}`;
function subset(expected: any, actual: any): boolean {
  if (expected === null || typeof expected !== "object") return expected === actual;
  if (!actual || typeof actual !== "object") return false;
  if (Array.isArray(expected) && (!Array.isArray(actual) || expected.length !== actual.length)) return false;
  return Object.keys(expected).every(key => subset(expected[key], actual[key]));
}

function acceptanceView(entry: Acceptance, resourceId: string, active: NmgrJob | undefined, actor: NmgrActor) {
  // A NeMo in-flight journal visible after releasing the database lock, or an
  // expired F5 lease, may have reached the provider before the process stopped.
  const interrupted = !entry.runId && active?.inflight && (!active.leaseUntil || active.leaseUntil <= Date.now());
  const blocked = !entry.runId && (active?.status === "failed" || active?.status === "uncertain");
  const status: NmgrJob["status"] = entry.runId ? "done" : entry.failure ? "failed" : interrupted ? "uncertain" : blocked ? active.status : "pending";
  const error = entry.failure ?? (interrupted ? "Provider outcome needs reconciliation before evaluation can continue." : blocked ? active.message : undefined);
  return {
    id: entry.id, resourceId, actor: entry.actor, dataset: entry.dataset, started: entry.started,
    status, phase: status === "done" ? "complete" : status === "pending" ? "running" : "needs attention",
    canResume: !!active && !entry.failure && (blocked || !!interrupted) && actor.role === "IT Admin" && (active.purpose === "draft-sync" || active.actor === actor.id),
    ...(entry.runId ? { runId: entry.runId } : {}), ...(error ? { message: error } : {}),
  };
}

// Older NeMo policy-poll jobs already verified the provider revision before
// recording the run. Reuse only that exact completed job, never a score alone.
function attachExpected(results: EvaluationCase[], tests: unknown) {
  if (!Array.isArray(tests)) return;
  const expected = new Map(tests.map(t => [t?.id, t?.expected_decision]));
  if (expected.size !== tests.length) return;
  for (const row of results) {
    const label = expected.get(row.caseId);
    if (!row.expectedDecision && (label === "allow" || label === "block")) row.expectedDecision = label;
  }
}

function restorePolicyReceipt(doc: NmgrDocument, item: Entity) {
  if (item.imported || item.kind !== "Guardrail" || item.provider !== "NeMo" ||
      !["TEST PASSED", "SIGNOFF REQUESTED", "SIGNED OFF"].includes(item.status)) return;
  const binding = doc.bindings[keyFor(item)];
  const job = doc.jobs[item.id], run = item.runs?.[0];
  if (!binding?.policyId || binding.validatedRunId || !binding.revision ||
      !job || job.status !== "done" || job.phase !== "policy-poll" || job.inflight ||
      job.definition?.metadata?.id !== binding.policyId || job.expectedRevision === undefined ||
      ![job.expectedRevision, job.expectedRevision + 1].includes(binding.revision) ||
      !run?.id || job.runId !== run.id || job.started !== run.start ||
      !hasNativeValidation(item, { ...binding, validatedRunId: run.id })) return;
  const tests = job.definition.tests;
  const evidence = run.evidence;
  if (evidence?.status !== "passed" || !Array.isArray(evidence.results) ||
      !Array.isArray(tests) || !tests.length || tests.length !== run.cases ||
      evidence.results.some(row => typeof row?.caseId !== "string") ||
      tests.length !== evidence.results.length || !validCaseIds(evidence.results)) return;
  const tested = new Set(evidence.results.filter(row => row.passed === true).map(row => row.caseId));
  if (tests.every((test: { id: string }) => tested.delete(test?.id))) binding.validatedRunId = run.id;
}

// Called under the workspace lock, including after merging a deferred F5 result.
// Hash only the reviewed inputs, immutable native identities and the exact
// acceptance evidence. Deployment writes and later supplemental runs are independent.
export function receiptDigest(item: Entity, b: NmgrBinding) {
  const run = item.runs?.find(r => r.id === b.validatedRunId);
  const f = b.f5;
  const payload = {
    id: item.id, kind: item.kind, version: item.version, revision: item.configurationRevision ?? 0,
    provider: item.provider ?? "NeMo", source: item.sourceInstanceId, name: item.name,
    description: item.description, unit: item.unit, config: item.config, threshold: item.threshold,
    policies: item.policies, refs: item.refs, evaluatedRefs: b.evaluatedRefs,
    policy: b.policyId, policyRevision: b.revision, profile: b.guardrailId,
    sandbox: f?.evaluationProjectId ?? f?.projectId, scanner: f?.scannerId, versionId: f?.versionId,
    sourceId: f?.sourceId, run,
  };
  const canonical = JSON.stringify(payload, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

// A second implementation belongs to the same business revision. Its config,
// provider identity and receipt must move together, never just the label.
function reviewFor(doc: NmgrDocument, item: Entity) {
  return (doc.providerReviews ??= {})[keyFor(item)] ??= {};
}
function draftEntity(item: Entity, draft: ProviderDraft) {
  const restored = { ...item, provider: draft.provider, configurationRevision: draft.revision };
  if (draft.config) restored.config = draft.config;
  else delete restored.config;
  if (draft.binding.f5) restored.sourceInstanceId = draft.binding.f5.sourceId;
  else delete restored.sourceInstanceId;
  return restored;
}
function currentOptions(doc: NmgrDocument, item: Entity, sourceId?: string) {
  const key = keyFor(item), binding = doc.bindings[key];
  if (item.kind !== "Guardrail" || item.imported || item.sourcePending || item.status !== "TEST PASSED" ||
      !binding?.validatedRunId || binding.released || !hasNativeValidation(item, binding)) return [];
  const batch = doc.providerReviews?.[key]?.candidates;
  if (batch?.some(t => t.revision === (item.configurationRevision ?? 0))) {
    return batch.flatMap(t => {
      if (t.job.status !== "done" || !t.binding.validatedRunId || t.revision !== (item.configurationRevision ?? 0) ||
          (t.provider === "F5" && t.source !== sourceId) || t.digest !== candidateDigest(item, t)) return [];
      const candidate = candidateEntity(item, t);
      return hasNativeValidation(candidate, t.binding) && receiptDigest(candidate, t.binding) === t.binding.validationDigest
        ? [{ provider: t.provider, runId: t.binding.validatedRunId }] : [];
    });
  }
  const choices = [{ provider: item.provider ?? "NeMo", runId: binding.validatedRunId }];
  const other = doc.providerReviews?.[key]?.alternate;
  if (item.deployed == null && other?.binding.validatedRunId && other.provider !== choices[0]!.provider &&
      !other.binding.released && (other.provider !== "F5" || other.binding.f5?.sourceId === sourceId)) {
    const candidate = draftEntity(item, other);
    if (hasNativeValidation(candidate, other.binding) && receiptDigest(candidate, other.binding) === other.binding.validationDigest)
      choices.push({ provider: other.provider, runId: other.binding.validatedRunId });
  }
  return choices;
}
function swapProvider(doc: NmgrDocument, item: Entity) {
  const key = keyFor(item), review = reviewFor(doc, item), other = review.alternate;
  review.alternate = { provider: item.provider ?? "NeMo", config: item.config,
    revision: item.configurationRevision ?? 0, binding: doc.bindings[key] ?? {} };
  doc.bindings[key] = other?.binding ?? {};
  delete doc.jobs[item.id];
  return other;
}
function discardReceipt(binding?: NmgrBinding) {
  if (!binding) return;
  delete binding.validatedRunId;
  delete binding.validationDigest;
}

function promoteAcceptance(doc: NmgrDocument, id: string) {
  const entries = doc.acceptance?.[id];
  if (!entries?.length) return;
  const active = doc.jobs[id];
  if (active && active.status !== "done") return;
  const entity = doc.state.entities.find(item => item.id === id);
  if (!entity) return;
  const finished = active?.evaluationId && entries.find(entry => entry.id === active.evaluationId);
  if (finished && !finished.runId) {
    const result = entity.runs[0];
    if (!result) throw new StoreError(500, "Completed acceptance job is missing its result.");
    finished.runId = result.id;
  }
  const next = entries.find(entry => entry.prepared);
  if (!next?.prepared) return;
  const { job, binding } = next.prepared;
  delete next.prepared;
  const key = keyFor(entity);
  const provider = binding.f5 ? "F5" : "NeMo";
  if ((entity.provider ?? "NeMo") !== provider) {
    swapProvider(doc, entity);
    entity.provider = provider;
    if (binding.f5) entity.sourceInstanceId = binding.f5.sourceId;
    else delete entity.sourceInstanceId;
  }
  if (entity.provider === "F5") {
    const previous = doc.bindings[key];
    const sandbox = previous?.f5;
    if (previous?.validationDigest && previous.validatedRunId && !previous.released &&
        sandbox?.projectPurpose === "EVALUATION" && sandbox.sourceId === binding.f5?.sourceId &&
        sandbox.projectId && sandbox.projectId === sandbox.evaluationProjectId && sandbox.scannerId && sandbox.versionId &&
        receiptDigest(entity, previous) === previous.validationDigest) {
      // Another dataset for the very same candidate. Re-read the pinned version
      // before scanning. Never PATCH a scanner referenced by a released revision.
      binding.f5 = { ...sandbox };
      job.phase = "f5-scanner-read";
    }
    doc.bindings[key] = binding;
  }
  else {
    const latest = doc.bindings[key];
    job.expectedRevision = latest?.revision ?? 0;
    doc.bindings[key] = { ...latest, ...binding };
  }
  delete doc.bindings[key]!.validationDigest;
  delete doc.bindings[key]!.validatedRunId;
  entity.status = "TEST READY";
  entity.configurationRevision = (entity.configurationRevision ?? 0) + 1;
  doc.jobs[id] = job;
}

export class NmgrService {
  constructor(private db: NmgrPersistence, private workspace: string, private f5?: F5Remote, private sourceErrors?: Record<string, { code: string; component: string; message: string; requestId: string; settings: string[] }>, private evaluation?: EvaluationTransport, private nemo?: Pick<NmgrRemote, "sourceId">) {}
  private get documentId() { return `nmgr:${this.workspace}`; }
  private async load() {
    const doc = await this.db.readDocument<NmgrDocument>(this.documentId) ?? empty();
    if (doc.schemaVersion !== undefined && doc.schemaVersion !== workspaceSchema) fail(409, "This workspace requires a newer Marketplace version.");
    // A pre-upgrade writer only advances the workspace revision. Its affected
    // IDs are unknown, so use its snapshot as the baseline for every record.
    if (doc.resourceRevisions?.through !== doc.revision) {
      doc.resourceRevisions = { baseline: doc.revision, through: doc.revision, byId: {} };
      for (const job of Object.values(doc.jobs)) delete job.reviewRevision;
      for (const entries of Object.values(doc.acceptance ?? {}))
        for (const entry of entries) entry.baseline = doc.revision;
    }
    // Read-only requests never write. Persist the upgrade with the next normal save.
    if (doc.schemaVersion === undefined) {
      for (const item of doc.state.entities) restorePolicyReceipt(doc, item);
      doc.schemaVersion = workspaceSchema;
    }
    for (const item of doc.state.entities) {
      const binding = doc.bindings[keyFor(item)];
      if (!item.imported && binding?.validatedRunId && binding.validationDigest &&
          receiptDigest(item, binding) !== binding.validationDigest) {
        // A changed receipt cannot authorise approval, release or resumption.
        delete binding.validatedRunId;
      }
      if (item.imported || item.kind !== "Guardrail") continue;
      const job = doc.jobs[item.id], run = item.runs?.[0];
      if (run?.evidence?.source === "NeMo" && job?.phase === "policy-poll" && job.status === "done" &&
          job.runId === run.id && job.started === run.start && run.version === item.version)
        attachExpected(run.evidence.results, job.definition?.tests);
      if (item.status === "TEST PASSED" && run && !visibleEvaluation(run) &&
          !hasNativeValidation(item, doc.bindings[keyFor(item)]))
        item.status = "TEST READY";
    }
    return doc;
  }
  private async save(doc: NmgrDocument, changedId?: string) {
    if (changedId) promoteAcceptance(doc, changedId);
    const revisions = doc.resourceRevisions!;
    revisions.through = ++doc.revision;
    if (changedId !== undefined) revisions.byId[changedId] = doc.revision;
    await this.db.writeDocument(this.documentId, doc);
  }
  private view(doc: NmgrDocument, actor: NmgrActor, submission?: string, writable = true) {
    let trashBindings: ReturnType<typeof indexBindings> | undefined;
    const entities = doc.state.entities.filter(e => scope(e, actor) && (!e.imported || e.provider !== "F5" || e.sourceInstanceId === this.f5?.sourceId)).map(e => {
      const evidence = this.evidenceView(doc, e);
      // Keep old reports visible but filter by the state enforced by the approval gate.
      const effectiveStatus: Entity["status"] = e.status === "TEST PASSED" && evidence.evaluationCurrent === false ? "TEST READY" : catalogStatus(e);
      const candidates = doc.providerReviews?.[keyFor(e)]?.candidates;
      const running = !!candidates?.some(c => c.revision === (e.configurationRevision ?? 0) && c.job.status === "pending");
      const actions = writable ? availableActions(e, actor, {
        job: doc.jobs[e.id], author: doc.authors[e.id], requestor: doc.requestors[e.id],
        running, current: evidence.evaluationCurrent === true,
      }) : [];
      return { ...e, availableActions: actions,
        ...(evidence.providerCandidates && { canReviewProviders: actions.includes("request") }),
        ...(!e.sourcePending && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(e.status) && doc.providerReviews?.[keyFor(e)]?.targets
          ? { evaluationProviders: doc.providerReviews[keyFor(e)]!.targets } : {}),
        ...(actor.role === "User" && !e.imported && !isTerminalStatus(e.status) ? { canDeleteDraft: doc.authors[e.id] === actor.id && e.deployed === null } : {}),
        ...(isTerminalStatus(e.status) && !e.imported ? { canManageTrash: managesTrash(doc, e, actor), cleanup: cleanupSummary(doc, e.id, trashBindings ??= indexBindings(doc)) } : {}),
        effectiveStatus, ...evidence,
        runs: (e.runs ?? []).map(run => e.kind === "Guardrail" || run.snapshot ? { ...run,
          ...doc.providerReviews?.[e.id + "@" + run.version]?.decisions?.[run.id], scores: benchmarkScores(run) } : run),
        location: normalizeLocation(e.location), attributes: normalizeAttributes(e.attributes) };
    });
    const ids = new Set(entities.map(e => e.id));
    const archived = new Set(entities.filter(e => isTerminalStatus(e.status)).map(e => e.id));
    const entries = Object.entries(doc.acceptance ?? {}).filter(([id]) => ids.has(id));
    const evaluationJobs = Object.fromEntries(entries.flatMap(([id, list]) => list.map(entry => [entry.id, acceptanceView(entry, id, doc.jobs[id], actor)] as const)));
    let accepted = submission && entries.flatMap(([, list]) => list).find(entry => entry.submissions.includes(submission))?.id;
    for (const item of entities) {
      for (const c of doc.providerReviews?.[keyFor(item)]?.candidates ?? []) {
        if (c.revision !== (item.configurationRevision ?? 0)) continue;
        const { actor: owner, dataset, started, status, phase, message, runId } = c.job;
        Object.assign(evaluationJobs, { [c.id]: { id: c.id, resourceId: item.id, actor: owner, dataset, started, status,
          phase, provider: c.provider, external: true, canResume: false, message, runId } });
        if (submission === c.submission) accepted ??= c.id;
      }
    }
    return { ...(Object.keys(evaluationJobs).length ? { evaluationJobs } : {}), ...(accepted ? { acceptedEvaluation: accepted } : {}), revision: doc.revision, actor, ...(this.sourceErrors ? { sourceErrors: this.sourceErrors } : {}), sources: this.f5 ? ["NeMo", "F5"] : ["NeMo"], state: { entities, audit: doc.state.audit.filter(a => ids.has(a.entity) || doc.purged?.[a.entity] && (actor.role === "IT Admin" || doc.purged[a.entity]?.unit === actor.unit)) },
      jobs: Object.fromEntries(Object.entries(doc.jobs).filter(([id]) => ids.has(id)).map(([id, job]) => [id, { ...job, canResume: !archived.has(id) && (job.purpose === "draft-sync" ? actor.role === "IT Admin" || actor.role === "User" && doc.authors[id] === actor.id : actor.role === "IT Admin" && job.actor === actor.id), reviewRevision: undefined, definition: undefined, profile: undefined, f5: undefined, leaseUntil: undefined, profileEvaluationToken: undefined, profileEvaluationCaseIds: undefined, profileEvaluationCases: undefined }])),
      bindings: Object.fromEntries(Object.entries(doc.bindings).filter(([key]) => ids.has(key.split("@")[0]!))) };
  }
  async snapshot(actor: NmgrActor, writable = true) { return this.db.exclusive(async () => this.view(await this.load(), actor, undefined, writable)); }
  async importResources(actor: NmgrActor, remote: NmgrRemote, writable = true) {
    const fingerprint = await this.db.exclusive(async () => catalogFingerprint(await this.load(), "NeMo"));
    const resources = await discoverNemo(remote);
    return this.db.exclusive(async () => {
      const doc = await this.load();
      if (catalogFingerprint(doc, "NeMo") !== fingerprint) throw new DeploymentError("workspace", "nemo_import_conflict", "Workspace changed during import. Refresh again to read the latest NeMo resources.", [], 409);
      mergeNemo(doc, actor, resources);
      (doc.catalogRevisions ??= {}).NeMo = (doc.catalogRevisions.NeMo ?? 0) + 1;
      await this.save(doc); return this.view(doc, actor, undefined, writable);
    });
  }
  async importF5Resources(actor: NmgrActor, writable = true) {
    if (!this.f5) throw new DeploymentError("f5", "f5_not_configured", "Configure the F5 API URL and token before importing.");
    const remote = this.f5, operationId = randomUUID(), started = Date.now();
    addRequestMetadata({ operationReference: operationId });
    return f5Trace.run({ operationId, workspace: this.workspace, actorId: actor.id, resourceId: "catalog", phase: "catalog-import" }, async () => {
      logF5("f5_import_started", { sourceId: remote.sourceId, requestId: nmgrRequestContext.getStore()?.requestId });
      try {
        const fingerprint = await this.db.exclusive(async () => catalogFingerprint(await this.load(), "F5"));
        const resources = await discoverF5(remote);
        const result = await this.db.exclusive(async () => {
          const doc = await this.load();
          if (catalogFingerprint(doc, "F5") !== fingerprint) throw new DeploymentError("f5", "f5_import_conflict", "F5 state changed during import. Refresh again to read the latest F5 resources.", undefined, 409);
          mergeF5(doc, actor, remote.sourceId, resources);
          (doc.catalogRevisions ??= {}).F5 = (doc.catalogRevisions.F5 ?? 0) + 1;
          await this.save(doc); return this.view(doc, actor, undefined, writable);
        });
        logF5("f5_import_completed", { sourceId: remote.sourceId, count: resources.length, durationMs: Date.now() - started });
        return result;
      } catch (error) {
        const failure = error instanceof DeploymentError ? error : new DeploymentError("f5", "f5_import_failed", "F5 catalog import failed. Existing records were retained. Check the error reference and F5 connection.", undefined, 502, error);
        logF5("f5_import_failed", { sourceId: remote.sourceId, durationMs: Date.now() - started, code: failure.code, errorReference: failure.requestId, ...(failure.responseValidation ? { message: failure.message, endpoint: failure.responseValidation.endpoint } : {}) });
        throw failure;
      }
    });
  }
  async resourceStatus(actor: NmgrActor, id: string, remote: NmgrRemote) {
    const view = await this.snapshot(actor);
    const entity = view.state.entities.find(e => e.id === id);
    if (!entity) fail(404, "Record not found.");
    return observeResource(entity, view.bindings[keyFor(entity)], view.revision, remote, this.f5);
  }
  // All ACLs, dependencies and reviewed revisions are checked before any delete.
  // The lease excludes restore and competing purges, without holding a database
  // transaction over network calls. Checkpoint each verified removal for retry.
  private async purge(actor: NmgrActor, cmd: z.infer<typeof purgeSchema>, remote: NmgrRemote) {
    const ids = new Set(cmd.ids), token = randomUUID();
    if (ids.size !== cmd.ids.length) fail(422, "Each backup must appear only once.");
    const requestKey = actor.id + ":" + cmd.requestId;
    const fingerprint = createHash("sha256").update(JSON.stringify(cmd)).digest("hex");
    const finish = async (doc: NmgrDocument) => {
      const bindings = indexBindings(doc);
      for (const item of doc.state.entities.filter(e => ids.has(e.id))) {
        this.audit(doc, item, actor, "Permanently cleared Marketplace backup");
        purgeBackup(doc, item, bindings);
        delete doc.resourceRevisions!.byId[item.id];
      }
      doc.state.entities = doc.state.entities.filter(item => !ids.has(item.id));
      doc.requests[requestKey] = fingerprint;
      await this.save(doc);
      return this.view(doc, actor);
    };
    const prepare = await this.db.exclusive(async () => {
      const doc = await this.load();
      if (doc.requests[requestKey]) {
        if (doc.requests[requestKey] !== fingerprint) fail(409, "Idempotency key was already used for different content.");
        return { done: this.view(doc, actor) };
      }
      if (doc.purging && doc.purging.until > Date.now()) fail(409, "Another cleanup is in progress. Refresh Trash shortly.");
      const targets = doc.state.entities.filter(item => ids.has(item.id) && scope(item, actor));
      if (targets.length !== ids.size) fail(404, "Trash record not found.");
      for (const item of targets) {
        checkTrash(doc, item, actor, "purge");
        const revisions = doc.resourceRevisions!;
        if (cmd.expectedRevision > doc.revision || cmd.expectedRevision < (revisions.byId[item.id] ?? revisions.baseline))
          fail(409, "The backup changed. Review the trash again.");
      }
      const plan = deletionPlan(doc, ids, !!cmd.deleteUpstream, remote, this.f5);
      if (!plan.length) return { done: await finish(doc) };
      const leaseKey = plan.some(row => row.target.provider === "F5") ? "nmgr-f5-lease:" + this.f5!.sourceId : undefined;
      const until = Date.now() + 120_000;
      if (leaseKey) {
        const lease = await this.db.readDocument<{ until: number }>(leaseKey);
        if (lease && lease.until > Date.now()) fail(409, "An F5 operation is in progress. Retry after it finishes.");
        await this.db.writeDocument(leaseKey, { traceId: token, until });
      }
      doc.purging = { token, ids: cmd.ids, until };
      await this.save(doc);
      return { plan, leaseKey, until };
    });
    if (prepare.done) return prepare.done;
    const { plan, leaseKey } = prepare;
    const checkpoint = async (row: typeof plan[number], failed: boolean) => this.db.exclusive(async () => {
      const doc = await this.load();
      if (doc.purging?.token !== token) throw new StoreError(409, "Cleanup ownership changed. Refresh Trash.");
      const { owner, target } = row;
      const entity = doc.state.entities.find(entry => entry.id === owner)!;
      const key = upstreamKey(target);
      const receipt = doc.creations?.[owner]?.find(t => upstreamKey(t) === key);
      if (!receipt || !isTerminalStatus(entity.status)) throw new StoreError(409, "Backup changed during cleanup.");
      if (!failed) receipt.removed = true;
      this.audit(doc, entity, actor, (failed ? "Cleanup unconfirmed" : "Removal verified") + " · " + target.provider + " " + target.kind + " · " + target.id);
      const last = failed || row === plan[plan.length - 1];
      prepare.until = Date.now() + 120_000;
      if (leaseKey) {
        const lease = await this.db.readDocument<{ traceId: string }>(leaseKey);
        if (lease?.traceId !== token) throw new StoreError(409, "F5 cleanup lease expired. Review Trash.");
        await this.db.writeDocument(leaseKey, { traceId: token, until: last ? 0 : prepare.until });
      }
      if (last) delete doc.purging;
      else doc.purging.until = prepare.until;
      if (last && !failed) return finish(doc);
      doc.resourceRevisions!.byId[owner] = doc.revision + 1;
      await this.save(doc);
    });
    for (const row of plan) {
      try {
        if (Date.now() >= prepare.until) throw new StoreError(409, "Cleanup lease expired. Review Trash.");
        await removeCreation(row.target, remote, this.f5);
      } catch (error) {
        await checkpoint(row, true);
        throw error;
      }
      const saved = await checkpoint(row, false);
      if (saved) return saved;
    }
    throw new StoreError(409, "Cleanup incomplete. Review Trash before retrying.");
  }
  private requireEvaluator() {
    if (this.evaluation && !isUatEvaluationMock(this.evaluation.env) && !this.evaluation.env.MARKETPLACE_EVALUATION_URL?.trim())
      throw new DeploymentError("evaluation", "evaluation_not_configured",
        "Configure the Evaluation service in Connections before evaluating, approving or deploying.", ["MARKETPLACE_EVALUATION_URL"], 503);
  }

  // Use the same checks when presenting the next step and when handling it.
  // A stored run ID alone cannot prove which evaluator or provider handled it.
  private matchesCandidate(doc: NmgrDocument, item: Entity, remote = this.nemo, verifyOnly = false,
    receipt = doc.bindings[keyFor(item)]?.validatedRunId) {
    const approved = item.runs.find(run => run.id === receipt)?.snapshot;
    if (!this.evaluation && approved?.evaluator !== "Evaluate") return true;
    const pinned = doc.providerReviews?.[keyFor(item)]?.candidates?.find(c => c.id === approved?.candidateId);
    if (!pinned || pinned.job.status !== "done" || pinned.job.runId !== receipt ||
        !pinned.binding.validationDigest || pinned.binding.validatedRunId !== receipt ||
        (pinned.provider === "F5" ? pinned.source !== this.f5?.sourceId : remote && pinned.source !== remote.sourceId) ||
        approved?.evaluator !== "Evaluate" || pinned.provider !== item.provider ||
        pinned.revision !== (item.configurationRevision ?? 0) ||
        pinned.digest !== approved.candidateDigest || pinned.digest !== candidateDigest(item, pinned)) return false;
    // Read-back after an issued F5 write is safe even if Evaluation is offline.
    if (verifyOnly) return true;
    try { return !!this.evaluation && pinned.origin === evaluationOrigin(this.evaluation.env); }
    catch (error) {
      if (error instanceof EvaluationError) return false;
      throw error;
    }
  }
  private currentEvidence(doc: NmgrDocument, item: Entity, remote = this.nemo) {
    const binding = doc.bindings[keyFor(item)];
    return hasNativeValidation(item, binding) && this.matchesCandidate(doc, item, remote)
      && (item.status !== "SIGNED OFF" || !!item.signedBy && !!doc.requestors[item.id]);
  }
  private evidenceView(doc: NmgrDocument, item: Entity) {
    if (item.imported || !["TEST PASSED", "SIGNOFF REQUESTED", "SIGNED OFF"].includes(item.status)) return {};
    if (item.kind === "Guardrail" && item.status === "TEST PASSED") {
      const providerCandidates = currentOptions(doc, item, this.f5?.sourceId).filter(option =>
        this.matchesCandidate(doc, { ...item, provider: option.provider }, this.nemo, false, option.runId));
      return { evaluationCurrent: providerCandidates.length > 0, providerCandidates };
    }
    return { evaluationCurrent: this.currentEvidence(doc, item) };
  }
  private checkCandidate(doc: NmgrDocument, item: Entity, remote: NmgrRemote, verifyOnly = false) {
    if (!verifyOnly) this.requireEvaluator();
    if (!this.matchesCandidate(doc, item, remote, verifyOnly))
      fail(409, "Evaluate this exact revision with the connected service before approval or release.");
  }

  private startCandidates(doc: NmgrDocument, item: Entity, actor: NmgrActor, remote: NmgrRemote,
    submission: string, selection: Selection, dataset: string) {
    if (!readyToEvaluate(item) || blocksEvaluation(doc.jobs[item.id]))
      fail(409, "Finish the draft configuration before evaluating this revision.");
    const transport = this.evaluation!;
    if (!isUatEvaluationMock(transport.env)) scanCredential(transport.env);
    const review = reviewFor(doc, item), key = keyFor(item);
    const targets = item.kind === "Guardrail" && item.deployed == null && review.targets?.length
      ? review.targets : [item.provider ?? "NeMo"];
    const bindings = item.kind === "Profile" ? this.profileBindings(doc, item) : [];
    const frozen = Object.fromEntries(item.refs.map((ref, i) => [ref, bindings[i]!]));
    const previous = doc.bindings[key];
    if (previous?.released) fail(409, "Create a revision before evaluating a release.");
    const origin = evaluationOrigin(transport.env);
    const revision = item.configurationRevision ?? 0;
    const prepare = (provider: Provider): Candidate => {
      const prior = review.candidates?.find(t => t.provider === provider);
      // Never retry an interrupted creation blindly. Other providers can still run.
      if (prior?.job.status === "uncertain") return { ...prior, revision, submission };
      const last = prior?.binding ?? (provider === item.provider ? previous : review.alternate?.binding);
      const id = randomUUID();
      const job: NmgrJob = { external: true, evaluationId: id, actor: actor.id, phase: "prepare", status: "pending", started: now(), dataset };
      const c: Candidate = { id, provider, job, binding: {}, revision, submission, selection, session: randomUUID(),
        expires: Date.now() + 4 * 3600_000, origin, source: (provider === "F5" ? this.f5?.sourceId : remote.sourceId) ?? "" };
      try {
        if (!c.source) fail(503, provider + " is unavailable.");
        if (provider === "F5") {
          if (last?.f5?.sourceId && last.f5.sourceId !== c.source) fail(409, "F5 source changed. Restore the original connection.");
          if (item.kind === "Guardrail") {
            const prepared = f5Evaluation(candidateEntity(item, c), [], c.source, id, true);
            c.binding = prepared.binding;
            job.f5 = prepared.work;
            job.phase = "f5-scanner-create";
            if (prior?.revision === revision && prior.binding.f5?.scannerId && prior.binding.f5.versionId &&
                prior.binding.f5.projectPurpose === "EVALUATION" && prior.digest === candidateDigest(item, prior)) {
              c.binding = { f5: structuredClone(prior.binding.f5) };
              if (prior.job.f5?.friendlyId) job.f5.friendlyId = prior.job.f5.friendlyId;
              job.phase = "f5-scanner-read";
            }
          } else {
            const refs = bindings.flatMap(b => b.members ?? (b.f5 ? [b.f5] : []));
            const guardrails = item.refs.flatMap((guardrailId, i) => (bindings[i]?.members ?? [bindings[i]!.f5!]).map(ref =>
              ({ guardrailId, name: doc.state.entities.find(g => g.id === guardrailId)?.name ?? guardrailId, scannerId: ref.id })));
            c.binding = { f5: { sourceId: c.source, projectPurpose: "EVALUATION" }, evaluatedRefs: frozen };
            job.purpose = "profile-evaluation";
            job.phase = "f5-project-create";
            job.f5 = { name: item.name, friendlyId: f5ProjectFriendlyId(item, id), refs, cases: [], results: [], accessIndex: 0, guardrails };
          }
        } else {
          if (!isUatEvaluationMock(transport.env) && !transport.env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH)
            fail(503, "NeMo draft scanning is not configured.");
          if (item.kind === "Guardrail") {
            const policyId = last?.policyId ?? `mp-${this.workspace}-${item.id}-v${item.version}`;
            c.binding = { policyId };
            job.expectedRevision = last?.revision ?? 0;
            const config = item.config!;
            const directions: ("input" | "output")[] = config.direction === "both" ? ["input", "output"] :
              [config.direction === "response" ? "output" : "input"];
            const literal = config.content.split(/[\n,]/).map(term => term.trim()).find(Boolean);
            if (config.scannerType === "regex") job.phase = "policy-examples";
            else {
              const checks = config.scannerType === "keyword" && literal
                ? directions.map(phase => ({ phase, input: literal, expected: "block" as const })) : [];
              job.definition = policyDefinition(item, policyId, checks);
              job.phase = "policy-save";
            }
          } else {
            if (!last?.guardrailId || !last.draftRevision) fail(409, "Sync this NeMo Profile draft first.");
            c.binding = { guardrailId: last.guardrailId, draftRevision: last.draftRevision, evaluatedRefs: frozen };
            job.profile = this.profileDraft(item, bindings);
            job.phase = "sync-profile-read";
          }
        }
      } catch (error) {
        job.status = "failed";
        job.message = error instanceof StoreError ? error.message : "Incompatible provider configuration.";
      }
      return c;
    };
    // The REST Location must point to an accepted job, even when the first
    // provider was rejected during preparation. Preserve that order on replay.
    review.candidates = targets.map(prepare).sort((a, b) =>
      Number(b.job.status === "pending") - Number(a.job.status === "pending"));
    if (!review.candidates.some(c => c.job.status === "pending")) fail(422, review.candidates.map(c => c.job.message).join(" "));
    discardReceipt(previous);
    delete doc.jobs[item.id];
    item.status = "TEST READY";
    this.audit(doc, item, actor, "Evaluation requested · " + targets.join(" / ") + " · " + selection.dataset_id);
  }

  // Claim only one candidate. The network call runs outside the workspace lock.
  async advanceCandidate(actor: NmgrActor, resource: string, id: string, remote: NmgrRemote) {
    if (actor.role !== "IT Admin" || !this.evaluation) return false;
    const transport = this.evaluation, token = randomUUID();
    const work = await this.db.exclusive(async () => {
      const doc = await this.load();
      const entity = doc.state.entities.find(e => e.id === resource);
      if (!entity) return;
      const c = doc.providerReviews?.[keyFor(entity)]?.candidates?.find(t => t.id === id);
      if (!c || c.job.status !== "pending" || c.job.actor !== actor.id || c.revision !== (entity.configurationRevision ?? 0)) return;
      if (c.lease && c.lease.until > Date.now()) return "wait";
      const preparing = !["launch", "report"].includes(c.job.phase);
      if (c.lease && preparing && ["f5-project-create", "f5-scanner-create", "policy-save"].includes(c.job.phase)) {
        c.job.status = "uncertain"; c.job.message = "An upstream write was interrupted. Verify the resource before retrying.";
        await this.save(doc, resource);
        return;
      }
      const leaseKey = preparing && c.provider === "F5" ? "nmgr-f5-lease:" + c.source : undefined;
      const until = Date.now() + 120000;
      if (leaseKey) {
        const lease = await this.db.readDocument<{until:number}>(leaseKey);
        if (lease && lease.until > Date.now()) return "wait";
        await this.db.writeDocument(leaseKey, { traceId: token, until });
      }
      c.lease = { token, until };
      await this.db.writeDocument(this.documentId, doc);
      return structuredClone({ doc, c, entity: candidateEntity(entity, c), leaseKey });
    });
    if (!work) return false;
    if (work === "wait") return true;
    const { doc, c, entity, leaseKey } = work;
    const { job, binding } = c, phase = job.phase;
    // Apply only this step's writes to the latest document. A re-evaluation
    // can update the digest of an existing NeMo draft without creating an ID.
    const writes: ((latest: NmgrDocument) => void)[] = [];
    let run: Entity["runs"][number] | undefined;
    try {
      if (c.expires <= Date.now() || c.origin !== evaluationOrigin(transport.env) ||
          c.source !== (c.provider === "F5" ? this.f5?.sourceId : remote.sourceId))
        fail(409, "The evaluation session expired or a connection changed.");
      if (c.targetVersion == null) {
        const config = await validateSelection(c, entity, this.db, this.workspace, transport);
        c.targetVersion = config.version;
      }
      if (phase === "launch") await launchCandidate(c, entity, this.db, this.workspace, transport);
      else if (phase === "report") run = await readCandidateReport(c, entity, this.db, this.workspace, transport, remote, this.f5);
      else if (phase === "policy-examples") {
        const checks = await publishedRegexExamples(c, entity, transport);
        job.definition = policyDefinition(entity, binding.policyId!, checks);
        job.phase = "policy-save";
      } else if (c.provider === "F5") {
        const owned = new Set(entity.refs.flatMap(ref => {
          const scanner = binding.evaluatedRefs?.[ref]?.f5;
          return scanner && doc.state.entities.some(e => e.id === ref && !e.imported) ? [scanner.id] : [];
        }));
        await f5Step(entity, binding, job, this.f5!, false, undefined, owned,
          target => writes.push(latest => recordCreation(latest, entity, { ...target, provider: "F5" })));
        if (job.phase === "f5-scan") job.phase = "launch";
      } else {
        await nemoDraftStep(entity, binding, job, remote, false, false, undefined,
          (saved, created) => writes.push(latest => recordNemoWrite(latest, entity, remote.sourceId, saved, created)));
        if (job.phase === "policy-start" || phase === "sync-profile-read") {
          job.status = "pending"; job.phase = "launch";
        }
      }
      if (job.phase === "launch") c.digest = candidateDigest(entity, c);
      c.retries = 0;
    } catch (error) {
      const transient = error instanceof EvaluationError && error.status >= 500 && ["launch", "report"].includes(phase);
      c.retries = (c.retries ?? 0) + 1;
      if (!transient || c.retries > 3) {
        job.status = c.targetVersion != null && ["f5-scanner-create", "f5-project-create", "policy-save"].includes(phase) &&
          !(error instanceof StoreError && error.status < 500) ? "uncertain" : "failed";
        job.message = error instanceof StoreError || error instanceof EvaluationError ? error.message :
          "Could not verify " + c.provider + " during " + phase + ".";
      }
    }
    let lateCandidate = false;
    const pending = await this.db.exclusive(async () => {
      const latest = await this.load();
      const item = latest.state.entities.find(row => row.id === resource);
      const targets = latest.providerReviews?.[keyFor(entity)]?.candidates;
      const original = targets?.find(t => t.id === id);
      if (leaseKey) {
        const lock = await this.db.readDocument<{traceId:string}>(leaseKey);
        if (lock?.traceId !== token) return false;
        await this.db.writeDocument(leaseKey, { traceId: token, until: 0 });
      }
      if (!item || !original || original.lease?.token !== token || !targets) return false;
      delete original.lease;
      if (original.job.status !== "pending") return false;
      for (const write of writes) write(latest);
      updateCreation(latest, entity, binding, job, remote.sourceId);
      const f5 = binding.f5;
      if (f5?.evaluationProjectId) {
        const ids = ((latest.f5Sandboxes ??= {})[f5.sourceId] ??= []);
        if (!ids.includes(f5.evaluationProjectId)) ids.push(f5.evaluationProjectId);
      }
      if (item.version !== entity.version || (item.configurationRevision ?? 0) !== c.revision || isTerminalStatus(item.status) ||
          (c.digest && c.digest !== candidateDigest(item, c))) {
        run = undefined; job.status = "failed"; job.message = "Revision changed during evaluation.";
      }
      if (run && item.runs.some(old => old.id === run!.id)) {
        job.status = "failed"; job.message = "Evaluation reused a run ID."; run = undefined;
      }
      const editable = ["TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status);
      if (run) {
        const manifests = reviewFor(latest, item).manifests ??= {};
        manifests[c.id] = structuredClone(candidateManifest(item, c));
        if (c.run) { c.run.status = "COMPLETED"; c.run.evidenceRecorded = true; }
        job.runId = run.id; job.status = "done"; job.phase = "complete";
        if (editable) item.runs.unshift(run); else item.runs.push(run);
        // Only verified reports reach this branch. TEST PASSED is the stored
        // completion stage, while run.passed records actual case agreement.
        if (editable) {
          binding.validatedRunId = run.id;
          binding.validationDigest = receiptDigest(candidateEntity(item, c), binding);
          if (item.status !== "TEST PASSED") {
            item.provider = c.provider;
            if (f5) item.sourceInstanceId = c.source; else delete item.sourceInstanceId;
            latest.bindings[keyFor(item)] = structuredClone(binding);
            item.status = "TEST PASSED";
          }
        }
      }
      delete c.lease;
      Object.assign(original, c);
      if (job.status !== "pending") {
        if (editable && item.status !== "TEST PASSED" && targets.every(t => t.job.status !== "pending")) item.status = "TEST FAILED";
        this.audit(latest, item, actor, c.provider + " evaluation " + job.status + " · " + c.id);
      }
      lateCandidate = item.status === "DEPLOYED" && job.status === "done" && item.provider !== c.provider;
      if (job.status === "pending" && phase === job.phase) await this.db.writeDocument(this.documentId, latest);
      else await this.save(latest, resource);
      return job.status === "pending";
    });
    if (lateCandidate) await this.cleanupAfterRelease(resource, actor, remote);
    return pending;
  }

  // Only after the winning release is durably committed. An unreachable losing
  // provider must never roll back the release or trigger another publish.
  private async cleanupAfterRelease(id: string, actor: NmgrActor, remote: NmgrRemote) {
    const token = randomUUID();
    const plan = await this.db.exclusive(async () => {
      const doc = await this.load();
      const item = doc.state.entities.find(e => e.id === id);
      if (!item || (doc.purging && doc.purging.until > Date.now())) return;
      const targets = losingDrafts(doc, item);
      if (!targets.length) return;
      const work = doc.providerReviews?.[keyFor(item)]?.candidates?.find(c => c.provider === "F5")?.job.f5;
      doc.purging = { ids: [id], token, until: Date.now() + 120_000 };
      await this.db.writeDocument(this.documentId, doc);
      return { targets, work };
    });
    if (!plan) return;
    const removed = new Set<string>();
    const first = plan.targets[0]!;
    try {
      if (first.provider === "F5") {
        const f5 = this.f5, work = plan.work;
        if (!f5 || f5.sourceId !== first.sourceId || !work || work.refs.length !== 1 ||
            work.refs[0]!.id !== plan.targets[1]?.id) throw new Error("Unverified evaluation project");
        const { project } = await f5.request("/projects/" + first.id);
        verifySandboxIdentity(f5, project, work);
        await verifyF5Bindings(f5, project, work.refs);
        const { scanner } = await f5.request("/scanners/" + work.refs[0]!.id);
        if (scanner?.versionMeta?.published !== false || scanner.versionMeta.id !== work.refs[0]!.version ||
            scanner.vendored !== false || scanner.availability?.global !== false) throw new Error("Not an isolated draft");
      }
      for (const target of plan.targets) {
        if (target.provider === "F5") await deleteF5Backup(this.f5!, target, true);
        else {
          if (remote.sourceId !== target.sourceId) throw new Error("NeMo connection changed");
          await removeCreation(target, remote);
        }
        removed.add(upstreamKey(target));
      }
    } catch {
      // Retain unconfirmed receipts for an explicit retry in Trash.
    }
    return this.db.exclusive(async () => {
      const doc = await this.load();
      if (doc.purging?.token !== token) return;
      delete doc.purging;
      for (const row of doc.creations?.[id] ?? [])
        if (removed.has(upstreamKey(row))) row.removed = "unselected";
      const item = doc.state.entities.find(e => e.id === id)!;
      this.audit(doc, item, actor, first.provider + (removed.size === plan.targets.length
        ? " unselected draft removed" : " unselected draft cleanup incomplete. Retained for review in Trash."));
      await this.save(doc, id);
      return this.view(doc, actor);
    });
  }

  async command(actor: NmgrActor, raw: unknown, remote: NmgrRemote) {
    const cmd: z.infer<typeof nativeCommandSchema> = (this.evaluation ? commandSchema : nativeCommandSchema).parse(raw);
    let releasedId: string | undefined;
    if (cmd.type === "purge") return this.purge(actor, cmd, remote);
    let deferred: { doc: NmgrDocument; id: string; traceId: string; leaseKey: string; recovering: boolean; remoteId?: string | undefined } | undefined;
    const result = await this.db.exclusive(async () => {
      const doc = await this.load(), requestKey = `${actor.id}:${cmd.requestId}`, fingerprint = createHash("sha256").update(JSON.stringify(cmd)).digest("hex"), priorAudit = [...doc.state.audit];
      if (doc.requests[requestKey]) {
        if (doc.requests[requestKey] !== fingerprint) fail(409, "Idempotency key was already used for different content.");
        return this.view(doc, actor, requestKey);
      }
      const id = "draft" in cmd ? cmd.draft.id : cmd.id;
      let e = doc.state.entities.find(e => e.id === id && scope(e, actor));
      if (cmd.type !== "create" && !e) fail(404, "Record not found.");
      if (e?.imported) fail(403, `This resource is managed in ${e.provider ?? "NeMo"}. Refresh to import its latest changes.`);
      const step = cmd.type === "action" ? cmd.action : cmd.type === "evaluate" ? "evaluate" : undefined;
      if (step && step !== "cancel" && step !== "decommission" && step !== "return-to-tech") {
        const denied = permissionError(step, actor, { author: doc.authors[id], requestor: doc.requestors[id] });
        if (denied) fail(403, denied);
      }
      if (cmd.type !== "create") {
        const { baseline, byId } = doc.resourceRevisions!;
        const lastChange = Object.hasOwn(byId, id) ? byId[id]! : baseline;
        const active = doc.jobs[id];
        const evaluation = cmd.type === "evaluate" && active?.evaluationId
          ? doc.acceptance?.[id]?.find(entry => entry.id === active.evaluationId) : undefined;
        const reviewed = evaluation?.baseline ?? active?.reviewRevision;
        const minimum = cmd.type === "evaluate" && active?.status === "pending" && reviewed !== undefined ? reviewed : lastChange;
        if (cmd.expectedRevision < minimum || cmd.expectedRevision > doc.revision)
          throw new DeploymentError("workspace", "workspace_revision_changed", "This record changed or the supplied revision is newer than the workspace. Refresh the record and review before retrying.", [], 409);
      }
      const job = doc.jobs[id];
      const terminalAction = cmd.type === "action" && (cmd.action === "cancel" || cmd.action === "decommission");
      let syncAfterSave = false;
      if (cmd.type === "restore") {
        checkTrash(doc, e!, actor, "restore");
        if (doc.purging && doc.purging.until > Date.now() && e!.refs.some(ref => doc.purging!.ids.includes(ref)))
          fail(409, "A referenced Guardrail is being removed. Refresh Trash first.");
        restoreDraft(doc, e!);
        this.audit(doc, e!, actor, "Restored as draft v" + e!.version);
        doc.requests[requestKey] = fingerprint;
      } else if (cmd.type === "advance" || cmd.type === "reconcile") {
        if (isTerminalStatus(e!.status)) fail(409, "Archived records cannot resume backend operations.");
        if (!job || (job.purpose === "draft-sync" ? actor.role !== "IT Admin" && (actor.role !== "User" || doc.authors[id] !== actor.id) : actor.role !== "IT Admin" || job.actor !== actor.id)) fail(403, "Only the author or Tech can recover draft sync; other operations require the initiating Tech account.");
        if (job.status === "done") fail(409, "Operation is already complete.");
        if (e!.status === "SIGNED OFF") {
          // Read back an already issued F5 write even if the evaluator is offline.
          const verifyOnly = e!.provider === "F5" && ["f5-profile-verify", "f5-scanner-published"].includes(job.phase);
          if (!verifyOnly && (!e!.signedBy || !doc.requestors[id])) fail(409, "Approval evidence is incomplete. Reconcile the deployment before continuing.");
          this.checkCandidate(doc, e!, remote, verifyOnly);
        }
        if (job.purpose === "profile-evaluation" && job.canCorrect)
          fail(409, "Edit and save the Profile before requesting a new evaluation.");
        if (cmd.type === "advance" && (job.inflight || job.status === "uncertain")) fail(409, "Remote outcome is uncertain. Reconcile before retrying.");
        if (cmd.type === "advance" && job.status === "failed") fail(409, "Resolve the error and reconcile before continuing.");
        if (e!.provider === "F5") {
          if (job.inflight && (job.leaseUntil ?? 0) > Date.now()) fail(409, "F5 operation is still in flight. Wait before reconciling.");
          // Scanner access lists are shared by Projects, including across workspaces.
          // Serialize F5 phases per source without holding the NeMo workspace lock.
          const leaseKey = `nmgr-f5-lease:${e!.sourceInstanceId}`;
          const lease = await this.db.readDocument<{ traceId: string; until: number }>(leaseKey);
          if (lease && lease.until > Date.now()) fail(409, "Another F5 operation is in flight. Retry after it completes.");
          // A process may have stopped after PATCH live but before committing its
          // response. Reconcile only that ID, never repeat the write automatically.
          if (cmd.type === "reconcile" && job.inflight && job.phase === "f5-profile-promote")
            job.phase = "f5-profile-verify";
          job.traceId = randomUUID(); job.leaseUntil = Date.now() + 120_000; job.inflight = true;
          await this.db.writeDocument(leaseKey, { traceId: job.traceId, until: job.leaseUntil });
          doc.requests[requestKey] = fingerprint;
          this.audit(doc, e!, actor, `${job.phase}: started · Reference: ${job.traceId}`);
          await this.save(doc, id);
          deferred = { doc: structuredClone(doc), id, traceId: job.traceId, leaseKey, recovering: cmd.type === "reconcile", remoteId: cmd.remoteId };
          return this.view(doc, actor);
        }
        doc.requests[requestKey] = fingerprint;
        await this.runJob(doc, e!, job, actor, remote, cmd.type === "reconcile", cmd.remoteId);
        if (e!.kind === "Guardrail" && e!.status === "DEPLOYED") releasedId = id;
      } else {
        const pending = e && doc.providerReviews?.[keyFor(e)]?.candidates?.filter(c => c.job.status === "pending");
        if (pending?.length && !(cmd.type === "action" && ["request", "approve", "deploy"].includes(cmd.action))) {
          if (!(terminalAction || cmd.type === "action" && ["return-to-tech", "reject"].includes(cmd.action)) ||
              pending.some(c => !["launch", "report"].includes(c.job.phase)))
            fail(409, "An evaluation is still running for this revision.");
          for (const c of pending) {
            c.job.status = "failed";
            c.job.message = "The revision was withdrawn.";
          }
        }
        if (!terminalAction && e?.provider === "F5" && !e.sourcePending && e.sourceInstanceId !== this.f5?.sourceId &&
            !(cmd.type === "action" && cmd.action === "request" && cmd.provider === "NeMo" && cmd.reviewRunId) &&
            !(cmd.type === "evaluate" && cmd.evaluation && doc.providerReviews?.[keyFor(e)]?.targets?.includes("NeMo"))) fail(409, "F5 source instance changed or is unavailable. Restore the original F5 configuration.");
        const correcting = canCorrectJob(job) && (cmd.type === "edit" || step === "implement");
        const canQueue = cmd.type === "evaluate" && !cmd.evaluation && job?.status === "pending" && (job.purpose === "draft-sync" || !!job.dataset);
        if (terminalAction ? retirementWait(job) : !canQueue && !correcting && blocksWorkflow(job)) fail(409, "Finish or reconcile the pending backend operation first.");
        if (cmd.type !== "evaluate" && job && job.status !== "done" && doc.acceptance?.[id]) {
          for (const entry of doc.acceptance[id]!) {
            if (entry.runId || entry.failure) continue;
            entry.failure = job.message ?? "Guardrail configuration changed before evaluation completed.";
            delete entry.prepared;
          }
        }
        if ("draft" in cmd) {
          if (actor.role !== "User") fail(403, "Only User can create or edit requirements.");
          if (cmd.type === "create" && (Object.hasOwn(doc.purged ?? {}, id) || doc.state.entities.some(e => e.id === id)))
            fail(409, "This record ID is already used. Use a new ID or omit draft.id on REST create. You may reuse the display name.");
          if (e && doc.authors[e.id] !== actor.id) fail(403, "Only the original author can change this request.");
          if (e && cmd.draft.kind !== e.kind) fail(422, "Record type cannot change.");
          if (cmd.draft.provider !== undefined) fail(403, "Only Tech can configure rules. Omit the provider when submitting requirements.");
          const upgrades = cmd.draft.upgradeRefs ?? [];
          if (new Set(upgrades).size !== upgrades.length || upgrades.some(ref =>
              cmd.draft.kind !== "Profile" || !cmd.draft.refs.includes(ref) || !e?.deployedRefs.includes(ref)))
            fail(422, "Only retained Guardrails in a deployed Profile can be upgraded.");
          for (const ref of cmd.draft.refs) if (!doc.state.entities.some(g => g.id === ref && scope(g, actor))) fail(422, "Referenced Guardrail is outside this control unit.");
          const provider = e?.provider ?? (cmd.draft.kind === "Profile" ? doc.state.entities.find(g => g.id === cmd.draft.refs[0])?.provider ?? "NeMo" : "NeMo");
          const sourcePending = e ? e.sourcePending === true : cmd.draft.kind === "Guardrail";
          if (provider === "F5" && !this.f5) fail(503, "F5 is not configured.");
          if (cmd.draft.kind === "Profile") for (const ref of cmd.draft.refs) {
            const guard = doc.state.entities.find(g => g.id === ref)!;
            if (guard.sourcePending || (guard.provider ?? "NeMo") !== provider) fail(422, "Choose deployed Guardrails from the same source provider.");
          }
          const item: Entity = { ...cmd.draft, location: normalizeLocation(cmd.draft.location), attributes: normalizeAttributes(cmd.draft.attributes), provider, sourcePending, ...(provider === "F5" ? { sourceInstanceId: this.f5!.sourceId } : {}), unit: actor.unit, custodian: actor.name, approver: cmd.draft.approver?.trim() || "Control Unit Approver", status: "DRAFT", version: 1, configurationRevision: 0, deployed: null, updated: now(), policies: [], deployedRefs: [], runs: [], mode: "Normal" };
          this.changeUnit(doc, actor.unit, state => cmd.type === "create" ? addEntity(state, item, actor.role) : cmd.type === "edit" ? editEntity(state, item, actor.role) : reviseEntity(state, item, actor.role, actor.name), item.provider);
          if (cmd.type === "edit" && e) {
            discardReceipt(doc.providerReviews?.[keyFor(e)]?.alternate?.binding);
            discardReceipt(doc.bindings[keyFor(e)]);
          }
          doc.authors[id] = actor.id;
          delete doc.jobs[id];
          if (provider === "F5") { if (cmd.type !== "revise") delete doc.bindings[`${id}@${e?.version ?? 1}`]; }
          else if (!sourcePending) {
            e = doc.state.entities.find(item => item.id === id)!;
            if (doc.providerReviews?.[keyFor(e)]?.targets?.length !== 2) {
              this.queueDraftSync(doc, e, actor);
              syncAfterSave = true;
            }
          }
        } else if (cmd.type === "evaluate") {
          this.requireEvaluator();
          // Evaluating an older approval invalidates that approval, never the deployed version.
          if ((e!.status === "SIGNED OFF" || e!.kind === "Profile" && e!.status === "TEST PASSED") &&
              !this.currentEvidence(doc, e!, remote)) {
            if (job?.inflight || job?.status === "pending" || job?.status === "uncertain") fail(409, "Reconcile the previous operation first.");
            if (doc.bindings[keyFor(e!)]?.released) fail(409, "Create a revision before evaluating a release.");
            discardReceipt(doc.bindings[keyFor(e!)]);
            e!.status = "TEST READY";
            delete e!.signedBy;
            delete doc.requestors[id];
            this.audit(doc, e!, actor, "prior evidence invalidated for provider validation");
          }
          if (cmd.evaluation) {
            if (cmd.cases || !this.evaluation) fail(422, "Select one published dataset from the connected Evaluation service.");
            this.startCandidates(doc, e!, actor, remote, requestKey, cmd.evaluation, cmd.dataset);
          } else if (this.evaluation) {
            fail(422, "Select a published dataset from the connected Evaluation service.");
          } else if (e!.kind === "Profile") {
            if (!["TEST READY", "TEST FAILED"].includes(e!.status)) fail(403, "Profile evaluation requires a Profile submitted for evaluation.");
            if (job && (job.status === "pending" || job.status === "failed" || job.status === "uncertain" || job.inflight || job.purpose === "draft-sync" && job.status !== "done"))
              fail(409, "Finish or reconcile the pending backend operation first.");
            const bindings = this.profileBindings(doc, e!);
            const frozen = structuredClone(Object.fromEntries(e!.refs.map((ref, i) => [ref, bindings[i]!])));
            const cases = cmd.cases?.length ? cmd.cases : undefined;
            if (e!.provider === "F5") {
              if (!this.f5) fail(503, "F5 is not configured. Restore the F5 connection before evaluating this Profile.");
              if (!cases) fail(422, "F5 Profile evaluation requires uploaded custom cases; F5 does not expose a native Profile acceptance suite.");
              const refs = bindings.flatMap(binding => binding.members ?? (binding.f5 ? [binding.f5] : []));
              if (bindings.some(b => !b.members?.length && !b.f5) || new Set(refs.map(r => r.id)).size !== refs.length) fail(409, "F5 Profile Scanner bindings are incomplete. Refresh the Guardrail versions and retry.");
              const directions = new Set<"input" | "output">();
              for (const ref of refs) {
                if (ref.direction === "request" || ref.direction === "both") directions.add("input");
                if (ref.direction === "response" || ref.direction === "both") directions.add("output");
              }
              if (cases.some(entry => !directions.has(entry.phase))) fail(422, "F5 Profile evaluation accepts cases only for the configured Scanner directions.");
              if ([...directions].some(direction => !cases.some(entry => entry.phase === direction && entry.expected === "block")))
                fail(422, "Include a blocking F5 Profile acceptance case for every configured direction.");
              const binding = doc.bindings[keyFor(e!)] ?? (doc.bindings[keyFor(e!)] = {});
              if (binding.released || binding.f5?.projectPurpose === "DEPLOYMENT" || binding.f5?.projectPurpose === "EXTERNAL")
                fail(409, "Create a revision before evaluating a deployed Profile.");
              binding.f5 = { ...binding.f5, sourceId: this.f5.sourceId, projectPurpose: "EVALUATION" };
              const guardrails = e!.refs.flatMap((ref, index) => (bindings[index]!.members ?? [bindings[index]!.f5!]).map(scanner => ({
                guardrailId: ref, name: doc.state.entities.find(item => item.id === ref)?.name ?? ref, scannerId: scanner.id,
              })));
              doc.jobs[id] = {
                actor: actor.id, phase: "f5-project-create", status: "pending", started: now(), dataset: cmd.dataset, purpose: "profile-evaluation", evaluationId: randomUUID(),
                f5: { name: e!.name, friendlyId: f5ProjectFriendlyId(e!, cmd.requestId), refs, cases, results: [], accessIndex: 0, guardrails },
              };
              this.audit(doc, e!, actor, `profile evaluation requested with custom dataset: ${cmd.dataset}`);
            } else {
              const profileBinding = doc.bindings[keyFor(e!)];
              if (!profileBinding?.guardrailId || !profileBinding.draftSyncedAt) fail(409, "Sync the Profile draft before running an evaluation.");
              doc.jobs[id] = {
                actor: actor.id, phase: cases ? "profile-evaluation-cases" : "profile-evaluation-start", status: "pending", started: now(),
                dataset: cmd.dataset, purpose: "profile-evaluation",
                ...(cases ? { profileEvaluationToken: randomUUID(), profileEvaluationCaseIds: [], profileEvaluationCases: cases } : {}),
              };
              this.audit(doc, e!, actor, cases ? `profile evaluation requested with custom dataset: ${cmd.dataset}` : "profile evaluation requested");
            }
            const candidate = doc.bindings[keyFor(e!)]!;
            candidate.evaluatedRefs = frozen;
            delete candidate.validationDigest;
            delete candidate.validatedRunId;
            delete candidate.publishedRefs;
          } else {
            if (!["TEST READY", "TEST FAILED", "TEST PASSED"].includes(e!.status)) fail(403, "Tech evaluation requires an implemented Guardrail.");
            const guardCases = cmd.cases ?? [];
            if (!guardCases.length && !(e!.provider !== "F5" && e!.config?.scannerType === "custom")) fail(422, "Add at least one acceptance case.");
            const key = keyFor(e!);
            const review = doc.providerReviews?.[key];
            const targets = review?.targets ?? [e!.provider ?? "NeMo"];
            if (targets.includes("F5") && !this.f5) fail(503, "F5 is not configured.");
            const entries = (doc.acceptance ??= {})[id] ??= [];
            const signature = createHash("sha256").update(JSON.stringify([e!.version, targets,
              targets.includes("F5") ? this.f5?.sourceId : null, e!.config, guardCases])).digest("hex");
            // A definitive failed acceptance could already be replaced by a fresh
            // evaluation. Retain its receipt before handing the slot to the FIFO.
            if (job?.status === "failed" && !job.inflight && job.purpose !== "draft-sync") {
              const failed = entries.find(entry => entry.id === job.evaluationId);
              if (failed) failed.failure = job.message ?? "Provider evaluation failed.";
              delete doc.jobs[id];
            }
            // One submission completes only after the last native report. Persist the
            // entire batch atomically, so a restart cannot lose the second target.
            const shared = entries.find(entry => entry.signature === signature && !entry.runId && !entry.failure &&
              (entry.prepared || job?.evaluationId === entry.id && job.status === "pending"));
            if (shared) shared.submissions.push(requestKey);
            else for (const provider of targets) {
              const prior = provider === (e!.provider ?? "NeMo") ? doc.bindings[key] : review?.alternate?.binding;
              const policyId = prior?.policyId ?? `mp-${this.workspace}-${e!.id}-v${e!.version}`;
              const f5 = provider === "F5" ? f5Evaluation({ ...e!, provider, sourceInstanceId: this.f5!.sourceId }, guardCases, this.f5!.sourceId, cmd.requestId) : undefined;
              const definition = f5 ? undefined : policyDefinition(e!, policyId, guardCases);
              const evaluationId = randomUUID(), started = now();
              const task: NmgrJob = { evaluationId, actor: actor.id, phase: f5 ? "f5-scanner-create" : "policy-save", status: "pending", started, dataset: cmd.dataset,
                ...(f5 ? { f5: f5.work } : { definition }) };
              const last = provider === targets.at(-1);
              entries.push({ id: evaluationId, signature: last ? signature : signature + ":" + provider, actor: actor.id,
                started, dataset: cmd.dataset, submissions: last ? [requestKey] : [],
                baseline: cmd.expectedRevision, prepared: { job: task, binding: f5?.binding ?? { policyId } } });
              this.audit(doc, e!, actor, "evaluation requested · " + provider);
            }
          }
        } else if (cmd.type === "action") {
          if (cmd.reviewRunId && (e!.kind !== "Guardrail" || !["request", "return-to-tech"].includes(cmd.action)))
            fail(422, "Unexpected provider review.");
          if (terminalAction) {
            if (cmd.action === "cancel" && e!.deployed !== null) fail(409, "This record has a deployed revision. An approver must decommission it.");
            if (cmd.action === "cancel" && actor.role !== "User") fail(403, "Only a Control Unit User can cancel an unsigned request.");
            if (cmd.action === "cancel" && doc.authors[id] !== actor.id) fail(403, "Only the original author can cancel this request.");
            if (cmd.action === "decommission" && actor.role !== "User Admin") fail(403, "Only a Control Unit Approver can decommission a signed-off or deployed record.");
            if (isTerminalStatus(e!.status)) fail(409, "This record is already canceled or decommissioned.");
            if (cmd.action === "cancel" && !["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED", "SIGNOFF REQUESTED"].includes(e!.status)) fail(409, "Cancel is only available before sign-off. Use Decommission after sign-off.");
            if (cmd.action === "decommission" && e!.deployed === null && !["SIGNED OFF", "DEPLOYED"].includes(e!.status)) fail(409, "Decommission is only available after sign-off. Use Cancel before sign-off.");
            if (e!.kind === "Guardrail") {
              const users = retirementBlockers(doc.state, id);
              if (users.length) fail(409, `This Guardrail is still referenced by active Profile(s): ${users.map(profile => profile.name).join(", ")}. Remove those references before decommissioning.`);
            }
          }
          if (cmd.provider !== undefined && !(cmd.action === "request" && cmd.reviewRunId) &&
              (actor.role !== "IT Admin" || cmd.action !== "implement" || e!.kind !== "Guardrail")) fail(403, "Only Tech can configure a rule. Authors select the provider when reviewing its results.");
          if (cmd.action === "implement" && e!.kind === "Guardrail") {
            // A pre-upgrade signed record can lack the executable configuration.
            // Tech may repair it only by invalidating its approval and starting over.
            if (e!.status === "SIGNED OFF" && (!e!.config || e!.sourcePending) && !this.currentEvidence(doc, e!, remote)) {
              if (doc.bindings[keyFor(e!)]?.released) fail(409, "Create a revision before editing a release.");
              e!.status = "DRAFT";
              e!.sourcePending = e!.deployed == null;
              delete e!.signedBy;
              delete doc.requestors[id];
              this.audit(doc, e!, actor, "prior approval invalidated for missing configuration");
            }
            const review = reviewFor(doc, e!);
            const automatic = !cmd.provider && (e!.sourcePending || review.targets);
            if (automatic) {
              // Only rules with identical input semantics can share a test suite.
              // A native JSON policy and a free-form prompt are not interchangeable.
              if (!cmd.config) fail(422, "Enter the Guardrail configuration.");
              review.targets = cmd.config.scannerType === "custom"
                ? [cmd.config.content.trimStart().startsWith("{") ? "NeMo" : "F5"]
                : this.f5 ? ["NeMo", "F5"] : ["NeMo"];
            }
            const provider = review.targets?.[0] ?? cmd.provider ?? e!.provider ?? "NeMo";
            if (cmd.config && provider === "NeMo" && cmd.config.scannerType === "custom") {
              const direction = scannerDirection(cmd.config, provider);
              if (!direction) fail(422, nemoPolicyError(cmd.config.content) ?? "Specify input or output in the Policy rule stages.");
              cmd.config.direction = direction!;
            }
            if (cmd.provider && review.targets) fail(422, "Choose the provider when reviewing the results.");
            const changing = provider !== (e!.provider ?? "NeMo");
            if (changing && !e!.sourcePending && !automatic) fail(422, "The source provider cannot change after assignment. Create a separate request.");
            if (changing && (doc.bindings[keyFor(e!)] || review.alternate)) swapProvider(doc, e!);
            discardReceipt(review.alternate?.binding);
            discardReceipt(doc.bindings[keyFor(e!)]);
            if (provider === "NeMo") delete e!.sourceInstanceId;
            if (provider === "F5" && !this.f5) fail(503, "F5 is not configured.");
            e!.provider = provider;
            if (provider === "F5") e!.sourceInstanceId = this.f5!.sourceId;
          }
          if (["request", "approve", "deploy"].includes(cmd.action)) this.requireEvaluator();
          if (cmd.action === "request" && e!.kind === "Guardrail") {
            const options = currentOptions(doc, e!, this.f5?.sourceId);
            if (cmd.reviewRunId || options.length > 1 || this.evaluation) {
              const choice = options.find(o => o.provider === cmd.provider && o.runId === cmd.reviewRunId);
              if (!choice) fail(409, "Select a provider evaluated for this revision.");
              const selected = doc.providerReviews?.[keyFor(e!)]?.candidates?.find(t => t.binding.validatedRunId === choice.runId && t.provider === choice.provider);
              if (selected) {
                e!.provider = selected.provider;
                if (selected.provider === "F5") e!.sourceInstanceId = selected.source;
                else delete e!.sourceInstanceId;
                doc.bindings[keyFor(e!)] = structuredClone(selected.binding);
              } else if (choice.provider !== (e!.provider ?? "NeMo")) {
                const other = swapProvider(doc, e!)!;
                const restored = draftEntity(e!, other);
                Object.assign(e!, restored);
                if (!restored.sourceInstanceId) delete e!.sourceInstanceId;
              }
            }
          }
          const gate = cmd.action === "request" && (e!.status === "TEST PASSED" ||
            e!.status === "TEST READY" && e!.runs[0]?.passed === true) ||
            cmd.action === "approve" && e!.status === "SIGNOFF REQUESTED" ||
            cmd.action === "deploy" && e!.status === "SIGNED OFF";
          if (gate) this.checkCandidate(doc, e!, remote);
          if (gate && !hasNativeValidation(e!, doc.bindings[keyFor(e!)]))
            fail(409, "Run provider validation for this revision before sign-off or release. Independent results alone cannot verify the draft.");
          if (cmd.action === "return-to-tech") {
            if (actor.role !== "User" || doc.authors[id] !== actor.id) fail(403, "Only the original author can return a Guardrail to Tech.");
            const reason = cmd.reason?.trim();
            if (!reason || reason.length > 500 || cmd.provider || cmd.config) fail(422, "Provide a reason of up to 500 characters.");
            const active = currentOptions(doc, e!, this.f5?.sourceId).find(option => option.runId === cmd.reviewRunId);
            if (!active) fail(409, "Review the current Guardrail results before returning them.");
            const review = reviewFor(doc, e!);
            (review.decisions ??= {})[active.runId] = { selectionFailure: reason };
            discardReceipt(doc.bindings[keyFor(e!)]);
            discardReceipt(review.alternate?.binding);
            delete doc.jobs[id];
            delete doc.requestors[id];
            delete e!.signedBy;
            e!.status = "DRAFT";
            e!.sourcePending = e!.deployed == null;
            if (e!.sourcePending) delete e!.config;
            e!.configurationRevision = (e!.configurationRevision ?? 0) + 1;
            e!.updated = now();
            this.audit(doc, e!, actor, "No suitable provider · " + active.runId + " · " + reason);
          } else if (cmd.action === "deploy") {
            if (job?.status === "failed") fail(409, "Reconcile this release or create a new revision before starting another release.");
            if (e!.status !== "SIGNED OFF") fail(403, "Deployment requires an approved revision.");
            if (!e!.signedBy || !doc.requestors[id]) fail(409, "Approval evidence is incomplete. Evaluate the revision again and request a new sign-off.");
            if (e!.kind === "Guardrail") {
              const binding = doc.bindings[keyFor(e!)];
              const run = e!.runs.find(candidate => candidate.id === binding?.validatedRunId) ?? e!.runs[0];
              if (!run || run.version !== e!.version || run.configurationRevision !== (e!.configurationRevision ?? 0)) fail(409, "Missing current backend evaluation evidence.");
              if (e!.provider === "F5") {
                if (!binding?.f5?.versionId || binding.f5.sourceId !== this.f5?.sourceId)
                  fail(409, "The evaluated F5 version is unavailable. Restore the original connection and validate the draft.");
                doc.jobs[id] = { actor: actor.id, phase: "f5-scanner-publish", status: "pending", started: now() };
              } else {
                if (!binding?.revision) fail(409, "Missing current backend evaluation evidence.");
                doc.jobs[id] = { actor: actor.id, phase: run.snapshot?.evaluator === "Evaluate" ? "policy-preflight" : "policy-publish", status: "pending", started: now() };
              }
            } else {
              const bindings = this.profileBindings(doc, e!, true);
              if (e!.provider === "F5") {
                const current = doc.bindings[keyFor(e!)]!;
                const evaluated = current.f5!;
                const previous = e!.deployed == null ? undefined : doc.bindings[`${id}@${e!.deployed}`];
                const target = previous?.f5;
                const candidate = evaluated.evaluationProjectId;
                if (!candidate || evaluated.projectPurpose !== "EVALUATION" || evaluated.projectId !== candidate ||
                    candidate === target?.projectId || current.released || !current.validatedRunId)
                  throw new StoreError(409, "Missing isolated F5 Profile candidate. Evaluate this revision again.");
                if (e!.deployed != null && (!previous?.released || !target?.projectId || target.sourceId !== evaluated.sourceId ||
                    target.projectPurpose === "EXTERNAL" || target.projectPurpose === "EVALUATION"))
                  throw new StoreError(409, "Cannot verify the previous F5 deployment project.");
                const receipt = doc.creations?.[id]?.find(row => row.provider === "F5" && row.kind === "Profile" &&
                  !row.removed && row.sourceId === evaluated.sourceId && row.id === candidate);
                if (receipt?.provider !== "F5" || !receipt.friendlyId || receipt.name !== e!.name)
                  throw new StoreError(409, "Cannot verify the F5 candidate creation record. Evaluate a new revision.");
                doc.jobs[id] = { actor: actor.id, phase: "f5-profile-promote", status: "pending", started: now(),
                  f5: { name: e!.name, friendlyId: receipt.friendlyId, refs: bindings.flatMap(b => b.members ?? [b.f5!]), cases: [], results: [], accessIndex: 0,
                    promotion: { projectId: candidate, version: e!.version, previous: e!.deployed, runId: current.validatedRunId } } };
              } else doc.jobs[id] = { actor: actor.id, phase: doc.bindings[keyFor(e!)]?.guardrailId ? "profile-check" : "profile-create", status: "pending", started: now(), profile: this.profileDraft(e!, bindings) };
              doc.bindings[keyFor(e!)] = { ...doc.bindings[keyFor(e!)], publishedRefs: Object.fromEntries(e!.refs.map((ref, i) => [ref, bindings[i]!])) };
            }
            this.audit(doc, e!, actor, "release requested");
          } else {
            const action = cmd.action;
            if (e!.kind === "Profile" && cmd.action === "request") {
              if (!currentProfileEvaluation(e!)) {
                fail(409, "A complete Profile evaluation for the current revision is required before requesting sign-off.");
              }
              const validated = doc.bindings[keyFor(e!)]!;
              validated.publishedRefs = structuredClone(validated.evaluatedRefs!);
              this.profileBindings(doc, e!, true);
            }
            if (e!.kind === "Profile" && cmd.action === "approve") this.profileBindings(doc, e!, true);
            const previous = { deployed: e!.deployed, deployedAt: e!.deployedAt, deployedRefs: e!.deployedRefs };
            this.changeUnit(doc, e!.unit, state => {
              const validationState = e!.kind === "Profile" && e!.provider === "F5" && cmd.action === "approve" ? this.profileReferenceState(doc, e!, true) : state;
              // The shared transition checks the first run. Review the pinned
              // native run even if a later supplemental report exists.
              const runId = cmd.action === "request" && e!.kind === "Guardrail" ? doc.bindings[keyFor(e!)]?.validatedRunId : undefined;
              const selected = runId && e!.runs.find(run => run.id === runId);
              const reviewed = selected ? { ...validationState, entities: validationState.entities.map(item =>
                item.id === id ? { ...item, runs: [selected] } : item) } : validationState;
              const changed = transition(reviewed, id, action, actor.role, { deferRegexValidation: true, retireActiveRevision: true, actorName: actor.name, ...(cmd.reason ? { reason: cmd.reason } : {}), ...(cmd.config ? { config: cmd.config } : {}), policies: [e!.description], provider: e!.provider ?? "NeMo" });
              if (selected) changed.entities.find(item => item.id === id)!.runs = e!.runs;
              // Historical-version availability is a validation view only, never a new Scanner publication.
              return { ...changed, entities: state.entities.map(item => item.id === id ? changed.entities.find(value => value.id === id)! : item) };
            }, e!.provider);
            e = doc.state.entities.find(e => e.id === id)!;
            if (cmd.action === "implement") e.sourcePending = false;
            // Demo profiles activate on approval; live profiles require actual
            // compile, frozen-version tests and release, performed by Tech.
            if (e.kind === "Profile" && cmd.action === "approve") Object.assign(e, previous);
            if (cmd.action === "request") {
              doc.requestors[id] = actor.id;
              if (e.kind === "Guardrail" && cmd.reviewRunId) {
                const provider = e.provider ?? "NeMo";
                (reviewFor(doc, e).decisions ??= {})[cmd.reviewRunId] = { selectedProvider: provider };
                this.audit(doc, e, actor, "Selected provider · " + provider + " · " + cmd.reviewRunId);
              }
            }
            if (cmd.action === "request-evaluation" && e.kind === "Profile" && e.version > 1 && e.revisions?.[e.version - 1] && e.provider !== "F5" && !doc.bindings[keyFor(e)]) {
              this.queueDraftSync(doc, e, actor);
              syncAfterSave = true;
            }
            if (cmd.action === "reject") discardReceipt(doc.providerReviews?.[keyFor(e)]?.alternate?.binding);
            if (["implement", "reject"].includes(cmd.action)) delete doc.jobs[id];
            if (e.provider !== "F5" && cmd.action === "implement" && doc.providerReviews?.[keyFor(e)]?.targets?.length !== 2) { this.queueDraftSync(doc, e, actor); syncAfterSave = true; }
          }
        }
        doc.requests[requestKey] = fingerprint;
      }
      const priorIds = new Set(priorAudit.map(a => a.id));
      doc.state.audit = [...doc.state.audit.filter(a => !priorIds.has(a.id)), ...priorAudit];
      await this.save(doc, id);
      if (syncAfterSave) {
        for (let step = 0; step < 2 && doc.jobs[id]?.purpose === "draft-sync" && doc.jobs[id]?.status === "pending"; step++) await this.runJob(doc, doc.state.entities.find(item => item.id === id)!, doc.jobs[id]!, actor, remote, false);
      }
      return this.view(doc, actor, cmd.type === "evaluate" ? requestKey : undefined);
    });
    if (!deferred) return releasedId ? await this.cleanupAfterRelease(releasedId, actor, remote) ?? result : result;
    const work = deferred;
    const entity = work.doc.state.entities.find(e => e.id === work.id)!;
    const job = work.doc.jobs[work.id]!;
    const phase = job.phase, priorAudit = new Set(work.doc.state.audit.map(a => a.id));
    // F5 network I/O must never hold the shared workspace lock.
    await f5Trace.run({ operationId: work.traceId, workspace: this.workspace, actorId: actor.id, resourceId: entity.id, phase }, async () => {
      logF5("f5_phase_started", { sourceId: this.f5?.sourceId });
      await this.runJob(work.doc, entity, job, actor, remote, work.recovering, work.remoteId, async () => {});
      this.audit(work.doc, entity, actor, `${phase}: ${job.status === "pending" ? "completed" : job.status} · Reference: ${work.traceId}`);
      logF5("f5_phase_remote_completed", { sourceId: this.f5?.sourceId, outcome: job.status, nextPhase: job.phase });
    });
    const committed = await this.db.exclusive(async () => {
      const latest = await this.load();
      const lease = await this.db.readDocument<{ traceId: string; until: number }>(work.leaseKey);
      if (lease?.traceId !== work.traceId || latest.jobs[work.id]?.traceId !== work.traceId || !latest.jobs[work.id]?.inflight) fail(409, "A newer F5 recovery owns this operation. Refresh the workspace.");
      const intent = job.f5?.promotion;
      if (intent) {
        const before = latest.state.entities.find(item => item.id === work.id);
        const candidate = latest.bindings[keyFor(entity)];
        if (before?.status !== "SIGNED OFF" || before.version !== intent.version || before.deployed !== intent.previous ||
            candidate?.f5?.projectId !== intent.projectId || candidate.validatedRunId !== intent.runId ||
            !isDeepStrictEqual(candidate.publishedRefs, work.doc.bindings[keyFor(entity)]?.publishedRefs))
          fail(409, "The deployment baseline changed. Check the project before continuing.");
      }
      // Publishing a Scanner never creates drafts or changes reports. A second
      // provider can finish while F5 is outside the lock. Keep that commit.
      const publishingScanner = phase === "f5-scanner-publish" || phase === "f5-scanner-published";
      if (publishingScanner) {
        const current = latest.state.entities.find(e => e.id === work.id);
        if (!current || current.version !== entity.version || current.status !== "SIGNED OFF")
          throw new StoreError(409, "The approved revision changed during publication.");
        entity.runs = current.runs;
      }
      latest.state.entities = latest.state.entities.map(e => e.id === work.id ? entity : e);
      delete job.leaseUntil;
      latest.jobs[work.id] = job;
      latest.bindings[keyFor(entity)] = work.doc.bindings[keyFor(entity)]!;
      const owned = work.doc.creations?.[work.id];
      if (owned && !publishingScanner) (latest.creations ??= {})[work.id] = owned;
      // Retain sandbox identities across edits, retries and replaced version bindings.
      const f5 = latest.bindings[keyFor(entity)]?.f5;
      if (f5?.evaluationProjectId) {
        const ids = ((latest.f5Sandboxes ??= {})[f5.sourceId] ??= []);
        if (f5.projectPurpose === "DEPLOYMENT" && f5.projectId === f5.evaluationProjectId)
          latest.f5Sandboxes[f5.sourceId] = ids.filter(id => id !== f5.projectId);
        else if (!ids.includes(f5.evaluationProjectId)) ids.push(f5.evaluationProjectId);
      }
      latest.state.audit = [...work.doc.state.audit.filter(a => !priorAudit.has(a.id)), ...latest.state.audit];
      await this.save(latest, work.id);
      await this.db.writeDocument(work.leaseKey, { traceId: work.traceId, until: 0 });
      logF5("f5_phase_persisted", { operationId: work.traceId, workspace: this.workspace, actorId: actor.id, resourceId: entity.id, phase, outcome: job.status });
      return this.view(latest, actor);
    });
    if (entity.kind === "Guardrail" && entity.status === "DEPLOYED")
      return await this.cleanupAfterRelease(entity.id, actor, remote) ?? committed;
    return committed;
  }
  private profileDraft(e: Entity, bindings: PolicyBinding[]) { return { name: `MP ${this.workspace} ${e.id} v${e.version} ${e.name}`.slice(0, 160), draftConfig: { policyBindings: bindings }, runtimeProfile: "auto" }; }
  private queueDraftSync(doc: NmgrDocument, e: Entity, actor: NmgrActor, pinned = false) {
    const binding = doc.bindings[keyFor(e)] ??= {};
    delete binding.draftSyncedAt;
    delete binding.validatedRunId;
    delete binding.evaluatedRefs;
    delete binding.publishedRefs;
    const job: NmgrJob = { actor: actor.id, reviewRevision: doc.revision + 1, purpose: "draft-sync", phase: e.kind === "Guardrail" ? "sync-policy-save" : "sync-profile-save", status: "pending", started: now() };
    if (e.kind === "Guardrail") {
      binding.policyId ??= `mp-${this.workspace}-${e.id}-v${e.version}`;
      job.expectedRevision = binding.revision ?? 0;
      job.definition = e.config ? policyDefinition(e, binding.policyId, [], true) : emptyNemoPolicy(e, binding.policyId);
    } else { job.expectedRevision = binding.draftRevision ?? 0; job.profile = this.profileDraft(e, this.profileBindings(doc, e, pinned)); }
    doc.jobs[e.id] = job;
  }
  private async runJob(doc: NmgrDocument, e: Entity, job: NmgrJob, actor: NmgrActor, remote: NmgrRemote, recovering: boolean, remoteId?: string, persist = (value: NmgrDocument) => this.save(value, e.id)) {
    const unresolved = !!job.inflight || job.status === "uncertain";
    job.inflight = true; delete job.canCorrect; await persist(doc);
    try {
      const binding = doc.bindings[keyFor(e)]!;
      if (e.status === "SIGNED OFF" && (!hasNativeValidation(e, binding) ||
          e.kind === "Profile" && !isDeepStrictEqual(binding.publishedRefs, binding.evaluatedRefs)))
        fail(409, "This release has no matching provider validation. Validate the revision and request a new sign-off.");
      if (e.provider === "F5") {
        if (!this.f5) fail(503, "F5 is not configured. Restore the connection before continuing.");
        const source = this.f5;
        const bounded: F5Remote = { ...source, request: (path, method, body) => {
          if (job.leaseUntil && Date.now() >= job.leaseUntil) throw new DeploymentError("f5", "f5_attempt_expired", "F5 operation lease expired. Reconcile before continuing.", undefined, 503);
          return source.request(path, method, body);
        } };
        if (recovering && remoteId && doc.state.entities.some(other => other.imported?.remoteId === remoteId &&
            other.provider === "F5" && other.sourceInstanceId === source.sourceId))
          fail(409, "An external resource cannot be used to recover a managed operation.");
        const ownedScanners = new Set<string>();
        if (job.phase === "f5-project-access" && e.kind === "Profile") {
          for (const id of e.refs) {
            const guard = doc.state.entities.find(g => g.id === id);
            const scanner = binding.evaluatedRefs?.[id]?.f5;
            if (guard && !guard.imported && scanner) ownedScanners.add(scanner.id);
          }
        }
        if (await f5Step(e, binding, job, bounded, recovering, remoteId, ownedScanners,
          target => recordCreation(doc, e, { ...target, provider: "F5" })) === "released") this.released(doc, e, job, binding);
      } else if (job.purpose === "draft-sync" || ["policy-save", "policy-read"].includes(job.phase)) {
        await nemoDraftStep(e, binding, job, remote, recovering, unresolved, remoteId,
          (saved, created) => recordNemoWrite(doc, e, remote.sourceId, saved, created));
      } else if (job.purpose === "profile-evaluation") await this.profileEvaluationStep(doc, e, job, remote, recovering);
      else await this.step(doc, e, job, remote, recovering);
      updateCreation(doc, e, binding, job, remote.sourceId);
      const run = e.runs[0];
      if (job.status === "done" && e.status === "TEST PASSED" && run &&
          run.evidence?.source === (e.provider ?? "NeMo") &&
          (job.purpose === "profile-evaluation" || job.phase === "policy-poll" || job.phase === "f5-scan")) {
        binding.validatedRunId = run.id;
        binding.validationDigest = receiptDigest(e, binding);
      }
      job.inflight = false; delete job.message;
      if (job.status !== "done") job.status = "pending";
    } catch (error) {
      job.inflight = false;
      job.status = recovering && unresolved && !(job.phase === "f5-project-access" && job.canCorrect) ? "uncertain" : error instanceof StoreError && error.status >= 400 && error.status < 500 ? "failed" : "uncertain";
      // A read-only preflight failure or an explicit write rejection is correctable.
      // A write with an unknown outcome must be reconciled first.
      if (job.status === "failed" && (job.purpose === "profile-evaluation" && job.canCorrect ||
          job.purpose === "draft-sync" && ["sync-policy-save", "sync-profile-save"].includes(job.phase) && error instanceof StoreError && [400, 422].includes(error.status))) {
        job.canCorrect = true; e.status = "DRAFT"; delete e.signedBy;
      }
      const failure = reportFailure(error, e.provider === "F5" ? "f5" : "nemo", `job.${job.phase}`, "Connection lost or incompatible backend response. Reconcile the remote result before retrying.");
      job.message = `[${failure.code}] ${failure.message}${failure.settings.length ? ` Check: ${failure.settings.join(", ")}.` : ""} Reference: ${failure.requestId}${failure.details ? `\n${JSON.stringify(failure.details, null, 2)}` : ""}`;
      this.audit(doc, e, actor, `${job.phase}: ${job.status}`);
    }
    await persist(doc);
  }
  private audit(doc: NmgrDocument, e: Entity, actor: NmgrActor, action: string) {
    e.updated = now();
    doc.state.audit.unshift({ id: crypto.randomUUID(), time: e.updated, entity: e.id, actor: actor.name, action });
  }
  private changeUnit(doc: NmgrDocument, unit: string, change: (state: State) => State, provider = "NeMo") {
    const included = (e: Entity) => e.unit === unit && (e.provider ?? "NeMo") === provider;
    const others = doc.state.entities.filter(e => !included(e));
    try {
      const changed = change({ ...doc.state, entities: doc.state.entities.filter(included) });
      doc.state = { ...changed, entities: [...changed.entities, ...others] };
    } catch (error) { if (error instanceof StoreError) throw error; fail(422, error instanceof Error ? error.message : "Invalid lifecycle change."); }
  }
  private profileReferenceState(doc: NmgrDocument, e: Entity, pinned = false): State {
    const entities = doc.state.entities.filter(g => g.unit === e.unit && (g.provider ?? "NeMo") === (e.provider ?? "NeMo"));
    if (!pinned || e.provider !== "F5") return { ...doc.state, entities };
    const saved = doc.bindings[keyFor(e)]?.publishedRefs;
    return { ...doc.state, entities: entities.map(g => {
      if (!g.imported || g.kind !== "Guardrail" || !e.refs.includes(g.id)) return g;
      if (g.imported.f5?.package) {
        const frozen = saved?.[g.id]?.members;
        const members = this.packageMembers(g);
        if (!frozen || frozen.length !== members.length ||
            members.some(m => !isDeepStrictEqual(m, frozen.find(ref => ref.id === m.id))))
          fail(409, "F5 package membership or versions changed. Evaluate again.");
        return g;
      }
      const ref = saved?.[g.id]?.f5;
      const version = g.imported.f5?.versions.find(v => v.id === ref?.version);
      if (!ref || (g.imported.f5?.packageId ?? undefined) !== ref.packageId || g.sourceInstanceId !== this.f5?.sourceId || !g.imported.available || g.imported.remoteId !== ref.id || !version?.published || version.direction && version.direction !== ref.direction)
        fail(409, "The frozen F5 Scanner version is unavailable, unpublished or changed. Refresh and review the Profile bindings.");
      return { ...g, deployed: g.version };
    }) };
  }
  private packageMembers(g: Entity): F5ScannerRef[] {
    const info = g.imported?.f5;
    if (!this.f5?.localPackageMock || !g.imported?.available || !g.imported.bindable ||
        g.sourceInstanceId !== this.f5.sourceId || !info?.package?.members.length ||
        info.versions.length !== info.package.members.length) fail(409, "F5 package versions unavailable.");
    return info.package.members.map((m, i) => ({ id: m.id, version: info.versions[i]!.id,
      packageId: g.imported!.remoteId, direction: "request", enabled: true, blocking: true, mode: "block" }));
  }
  private profileBindings(doc: NmgrDocument, e: Entity, pinned = false): PolicyBinding[] {
    // Re-run mandatory/jurisdiction and released-reference validation at release.
    if (e.provider === "F5" && !this.f5) fail(503, "F5 is not configured.");
    const validationState = this.profileReferenceState(doc, e, pinned);
    try { addEntity({ ...validationState, entities: validationState.entities.filter(g => g.id !== e.id) }, e); }
    catch (error) { fail(422, error instanceof Error ? error.message : "Invalid profile bindings."); }
    if (pinned) {
      const saved = doc.bindings[keyFor(e)]?.publishedRefs;
      if (!isDeepStrictEqual(saved, doc.bindings[keyFor(e)]?.evaluatedRefs)) fail(409, "The approved Guardrails differ from the evaluated versions. Evaluate the Profile again.");
      if (!saved || e.refs.some(id => !saved[id]?.policyVersion)) fail(409, "Approved policy versions are missing. Create a new revision and request approval again.");
      if (e.provider === "F5" && (doc.bindings[keyFor(e)]?.f5?.sourceId !== this.f5!.sourceId || e.refs.some(id => !saved[id]?.f5 && !saved[id]?.members?.length))) fail(409, "F5 source instance changed or approved Scanner versions are missing.");
      return e.refs.map(id => saved[id]!);
    }
    // A membership edit must not silently upgrade unrelated Guardrails.
    const base = e.deployed != null && e.deployed !== e.version ? doc.bindings[e.id + "@" + e.deployed] : undefined;
    return e.refs.map<PolicyBinding>(id => {
      const guardrail = doc.state.entities.find(g => g.id === id)!;
      if (e.deployed != null && e.deployed !== e.version && e.deployedRefs.includes(id) && !e.upgradeRefs?.includes(id)) {
        const prior = base?.publishedRefs?.[id];
        if (!base?.released || !prior?.policyVersion ||
            (e.provider === "F5" && (base.f5?.sourceId !== this.f5?.sourceId || (!prior.f5 && !prior.members?.length))) ||
            (e.provider !== "F5" && (prior.f5 || prior.members)))
          fail(409, "The original Guardrail version cannot be verified. Review the Profile and explicitly select an upgrade.");
        return structuredClone(prior!);
      }
      const binding = doc.bindings[`${id}@${guardrail.deployed}`];
      if (e.provider === "F5") {
        if (guardrail.imported?.f5?.package) {
          const members = this.packageMembers(guardrail);
          return { policyId: guardrail.imported.remoteId, policyVersion: members.map(m => m.version).join(","), members, enabledRails: [], enabledRuleIds: [] };
        }
        if (!binding?.released || !binding.f5?.scannerId || !binding.f5.versionId || binding.f5.sourceId !== this.f5!.sourceId) fail(409, "Referenced Guardrails require a published version in this F5 source instance.");
        const version = guardrail.revisions?.[guardrail.deployed!] ?? guardrail;
        const direction = guardrail.imported ? guardrail.imported.f5?.direction : version.config?.direction;
        if (guardrail.imported && (!guardrail.imported.available || !guardrail.imported.bindable) || direction !== "request" && direction !== "response" && direction !== "both") fail(409, "Referenced F5 Scanner requires an available published version and supported direction.");
        return { policyId: binding.f5.scannerId, policyVersion: binding.f5.versionId, enabledRuleIds: [], enabledRails: [], f5: { ...(binding.f5.packageId ? { packageId: binding.f5.packageId } : {}), id: binding.f5.scannerId, version: binding.f5.versionId, direction, enabled: true as const, blocking: true as const, mode: "block" as const } };
      }
      if (!binding?.policyId || !binding.publishedVersion || !binding.released) fail(409, "Referenced Guardrails must have a published NeMo version.");
      if (!binding.ruleIds?.length || !binding.rails?.length) fail(409, "Published policy rules and directions are missing. Evaluate and publish a new revision.");
      return { policyId: binding.policyId!, policyVersion: binding.publishedVersion!, enabledRuleIds: binding.ruleIds, enabledRails: binding.rails };
    });
  }
  private async step(doc: NmgrDocument, e: Entity, job: NmgrJob, remote: NmgrRemote, recovering: boolean) {
    const b = doc.bindings[keyFor(e)]!, policy = `/policies/${b.policyId}/definition`, profile = `/guardrails/${b.guardrailId}`;
    const request = remote.request.bind(remote);
    const expect = (condition: unknown, message: string) => { if (!condition) fail(409, message); };
    const move = (phase: string) => { job.phase = phase; };
    if (job.phase === "policy-start") {
      const run = await request(`${policy}/test-runs${recovering ? "/latest" : ""}`, recovering ? "GET" : "POST", recovering ? undefined : {});
      expect(run?.id && run.policyId === b.policyId && run.revision === b.revision, "Matching policy test run not found. Check NeMo before continuing.");
      job.runId = run.id; move("policy-poll");
    } else if (job.phase === "policy-poll") {
      const run = await request(`${policy}/test-runs/${job.runId}`);
      expect(run.id === job.runId && run.policyId === b.policyId && run.revision === b.revision, "Policy test evidence does not match this revision.");
      if (["queued", "running"].includes(run.status)) return;
      const policyCases = run.results === undefined ? await this.caseResults(request, job.runId!) : undefined;
      const reportComplete = this.recordRun(e, job, policyCases?.length ? { ...run, results: policyCases } : run);
      e.status = reportComplete ? "TEST PASSED" : "TEST FAILED";
      job.status = "done";
    } else if (job.phase === "policy-preflight") {
      // Controller enforces a per-revision test receipt on Policy publication.
      // Never overwrite the Evaluation report or its approval with this check.
      let latest;
      try { latest = await request(policy + "/test-runs/latest"); }
      catch (error) {
        if (!(error instanceof StoreError && error.status === 404)) throw error;
      }
      if (latest?.policyId === b.policyId && latest.revision === b.revision && latest.status === "passed") {
        move("policy-publish");
      } else {
        const run = latest?.policyId === b.policyId && latest.revision === b.revision && ["running","queued"].includes(latest.status)
          ? latest : await request(policy + "/test-runs", "POST", {});
        expect(run?.id && run.policyId === b.policyId && run.revision === b.revision, "NeMo preflight revision mismatch.");
        job.runId = run.id;
        move("policy-preflight-poll");
      }
    } else if (job.phase === "policy-preflight-poll") {
      const run = await request(policy + "/test-runs/" + encodeURIComponent(job.runId!));
      expect(run?.id === job.runId && run.policyId === b.policyId && run.revision === b.revision, "NeMo preflight revision mismatch.");
      if (["running", "queued"].includes(run.status)) return;
      expect(run.status === "passed", "NeMo declined publication. Check the required rule tests for this revision.");
      move("policy-publish");
    } else if (job.phase === "policy-publish") {
      // NeMo publication is idempotent for the exact definition revision.
      const result = await request(`${policy}/publish`, "POST", { expectedRevision: b.revision });
      expect(result.id === b.policyId && typeof result.version === "string", "Unexpected published policy response.");
      b.publishedVersion = result.version; this.released(doc, e, job, b);
    } else if (job.phase === "profile-check") {
      const current = await request(profile);
      expect(current?.id === b.guardrailId && current.draftRevision === b.draftRevision && subset(job.profile, current), "NeMo Profile changed after approval. Reconcile the approved draft before release.");
      move(e.runs.find(r => r.id === b.validatedRunId)?.snapshot?.evaluator === "Evaluate" ? "profile-publish" : "profile-start");
    } else if (job.phase === "profile-create") {
      let result;
      if (recovering) {
        const found = (await request("/guardrails")).items.filter((g: any) => g.name === job.profile.name);
        expect(found.length === 1 && subset(job.profile.draftConfig, found[0].draftConfig), "A unique matching NeMo profile was not found. Check NeMo before continuing.");
        result = found[0];
      } else result = await request("/guardrails", "POST", job.profile);
      expect(typeof result.id === "string" && Number.isSafeInteger(result.draftRevision), "Unexpected created profile response.");
      if (!recovering) recordNemoWrite(doc, e, remote.sourceId, result, true);
      b.guardrailId = result.id; b.draftRevision = result.draftRevision; move("profile-start");
    } else if (job.phase === "profile-start" || job.phase === "profile-version-start") {
      const versionRun = job.phase === "profile-version-start";
      let run;
      if (recovering) {
        const rows = (await request(`/test-runs?guardrailId=${encodeURIComponent(b.guardrailId!)}`)).items;
        run = rows.find((r: any) => r.guardrailId === b.guardrailId && r.sourceDraftRevision === b.draftRevision && (versionRun ? r.subject === "version" && r.guardrailVersion === b.version : r.subject === "draft"));
      } else run = await request(`${profile}${versionRun ? `/versions/${b.version}` : ""}/test-runs`, "POST", { testModelRules: true });
      expect(run?.id && run.guardrailId === b.guardrailId && run.sourceDraftRevision === b.draftRevision, "Matching profile test run not found. Check NeMo before continuing.");
      job.runId = run.id; move(versionRun ? "profile-version-poll" : "profile-poll");
    } else if (job.phase === "profile-poll" || job.phase === "profile-version-poll") {
      const run = await request(`/test-runs/${job.runId}`), versionRun = job.phase === "profile-version-poll";
      expect(run.id === job.runId && run.guardrailId === b.guardrailId && run.sourceDraftRevision === b.draftRevision && run.testModelRules === true && (!versionRun || run.subject === "version" && run.guardrailVersion === b.version), "Profile test evidence does not match this revision.");
      if (["queued", "running"].includes(run.status)) return;
      const profileCases = run.results === undefined ? await this.caseResults(request, job.runId!) : undefined;
      this.recordRun(e, job, profileCases?.length ? { ...run, results: profileCases } : run);
      expect(e.runs[0]!.passed, "NeMo profile tests failed. Review the recorded results.");
      move(versionRun ? "profile-release" : "profile-publish");
    } else if (job.phase === "profile-publish") {
      // NeMo freezes at most one version for an unchanged source draft.
      const result = await request(`${profile}/publish`, "POST", { expectedDraftRevision: b.draftRevision });
      expect(result.guardrailId === b.guardrailId && typeof result.version === "string", "Unexpected profile publication response.");
      b.version = result.version;
      move(e.runs.find(r => r.id === b.validatedRunId)?.snapshot?.evaluator === "Evaluate" ? "profile-release" : "profile-version-start");
    } else if (job.phase === "profile-release") {
      const result = await request(`${profile}/versions/${b.version}/release`, "POST", {});
      expect(result.version === b.version && result.status === "ready", "NeMo version is not ready.");
      this.released(doc, e, job, b);
    } else fail(409, "Unknown pending operation.");
  }
  /**
   * A Profile evaluation compiles the selected published Guardrails into the
   * existing NeMo draft Guardrail and runs its real acceptance suite. Custom
   * datasets are attached only to this draft for the duration of the run and
   * removed before the result is finalized, so they never leak into release.
   * Every remote write is idempotent or discoverable by its unique case name,
   * allowing `reconcile` to resume an interrupted evaluation safely.
   */
  private async profileEvaluationStep(doc: NmgrDocument, e: Entity, job: NmgrJob, remote: NmgrRemote, recovering: boolean) {
    const binding = doc.bindings[keyFor(e)];
    if (!binding?.guardrailId) fail(409, "Sync the Profile draft before running an evaluation.");
    const profilePath = `/guardrails/${encodeURIComponent(binding.guardrailId)}`;
    const request = remote.request.bind(remote);
    const expect = (condition: unknown, message: string) => { if (!condition) fail(409, message); };
    const move = (phase: string) => { job.phase = phase; };

    const verifyDependencies = (current: any) => {
      const frozen = binding.evaluatedRefs;
      expect(frozen && current?.id === binding.guardrailId &&
        subset(e.refs.map(ref => frozen[ref]), current.draftConfig?.policyBindings),
        "The NeMo draft does not contain the selected Guardrail versions. Review the draft and sync it again.");
    };
    if ((!recovering || !job.profileEvaluationToken && !job.runId) &&
        (job.phase === "profile-evaluation-cases" || job.phase === "profile-evaluation-start")) {
      const current = await request(profilePath);
      // Before any writes a stale draft can safely be returned for correction.
      job.canCorrect = true;
      verifyDependencies(current);
      expect(current.draftRevision === binding.draftRevision, "The NeMo draft changed before validation. Review it before continuing.");
      delete job.canCorrect;
    }
    if (job.phase === "profile-evaluation-cases") {
      const cases = job.profileEvaluationCases ?? [];
      const token = job.profileEvaluationToken;
      if (!token) fail(409, "Custom Profile evaluation is missing its case-set identity.");
      const prefix = `Marketplace evaluation ${token} case `;
      const listing = await request(`${profilePath}/test-cases`);
      expect(Array.isArray(listing?.items), "Profile test cases are unavailable. Reconcile before retrying.");
      const existing = new Map<string, string>();
      for (const item of listing.items) {
        if (typeof item?.name === "string" && item.name.startsWith(prefix) && typeof item.id === "string") existing.set(item.name, item.id);
      }
      job.profileEvaluationCaseIds = [...existing.values()];
      for (let index = 0; index < cases.length; index++) {
        const name = `${prefix}${index + 1}`;
        if (existing.has(name)) continue;
        const entry = cases[index]!;
        const created = await request(`${profilePath}/test-cases`, "POST", {
          name, policyId: "custom", phase: entry.phase, content: entry.input, expectedDecision: entry.expected,
          trustedInstruction: "", targetSource: entry.phase === "output" ? "model_output" : "user_input",
          query: "", groundingSources: [], expectedReasoningResult: null,
        });
        expect(typeof created?.id === "string" && created.id.length > 0, "NeMo did not return an ID for the custom test case.");
        existing.set(name, created.id);
        job.profileEvaluationCaseIds = [...existing.values()];
      }
      const current = await request(profilePath);
      expect(current?.id === binding.guardrailId && Number.isSafeInteger(current.draftRevision), "The Profile draft changed while attaching custom cases. Reconcile before retrying.");
      verifyDependencies(current);
      binding.draftRevision = current.draftRevision;
      move("profile-evaluation-start");
    }

    if (job.phase === "profile-evaluation-start") {
      let run: any;
      if (recovering) {
        if (job.runId) run = await request(`/test-runs/${encodeURIComponent(job.runId)}`);
        else {
          const listing = await request(`/test-runs?guardrailId=${encodeURIComponent(binding.guardrailId)}`);
          expect(Array.isArray(listing?.items), "Profile test runs are unavailable. Reconcile before retrying.");
          run = listing.items.find((candidate: any) =>
            candidate?.guardrailId === binding.guardrailId &&
            candidate.sourceDraftRevision === binding.draftRevision &&
            (candidate.subject ?? "draft") === "draft" &&
            ["queued", "running", "passed", "failed", "cancelled", "incomplete"].includes(candidate.status));
        }
      } else run = await request(`${profilePath}/test-runs`, "POST", { testModelRules: true });
      expect(run?.id && run.guardrailId === binding.guardrailId && run.sourceDraftRevision === binding.draftRevision && (run.subject ?? "draft") === "draft",
        "Matching Profile test run not found. Check NeMo before continuing.");
      job.runId = String(run.id);
      move("profile-evaluation-poll");
    }

    if (job.phase === "profile-evaluation-poll") {
      expect(job.runId, "Profile evaluation is missing its provider run ID.");
      const run = await request(`/test-runs/${encodeURIComponent(job.runId!)}`);
      expect(run?.id === job.runId && run.guardrailId === binding.guardrailId && run.sourceDraftRevision === binding.draftRevision && (run.subject ?? "draft") === "draft",
        "Profile test evidence does not match this draft revision.");
      if (["queued", "running", "pending"].includes(String(run.status))) return;
      move("profile-evaluation-cleanup");
    }

    if (job.phase === "profile-evaluation-cleanup") {
      const testedRevision = binding.draftRevision;
      let cleanedRevision: number | undefined;
      for (const caseId of job.profileEvaluationCaseIds ?? []) {
        try { await request(`${profilePath}/test-cases/${encodeURIComponent(caseId)}`, "DELETE"); }
        catch (error) { if (!(error instanceof StoreError && error.status === 404)) throw error; }
      }
      if (job.profileEvaluationCaseIds?.length) {
        const current = await request(profilePath);
        expect(current?.id === binding.guardrailId && Number.isSafeInteger(current.draftRevision), "The Profile draft changed while removing custom cases. Reconcile before retrying.");
        verifyDependencies(current);
        cleanedRevision = current.draftRevision;
      }
      expect(job.runId, "Profile evaluation is missing its provider run ID.");
      const run = await request(`/test-runs/${encodeURIComponent(job.runId!)}`);
      expect(run?.id === job.runId && run.guardrailId === binding.guardrailId &&
        run.sourceDraftRevision === testedRevision && (run.subject ?? "draft") === "draft",
        "Profile test evidence does not match this Profile.");
      const inline: EvaluationCase[] = Array.isArray(run.results) ? run.results.map(normalizeEvaluationCase) : [];
      const cases = inline.length ? inline : await this.caseResults(request, job.runId!);
      const providerStatus = String(run.status);
      const uploaded = job.profileEvaluationCaseIds ?? [];
      const observed = new Set(cases.map(item => item.caseId));
      const covered = new Set(uploaded).size === (job.profileEvaluationCases?.length ?? 0) &&
        uploaded.every(id => observed.has(id));
      const complete = covered && validCaseIds(cases) && (run.total == null || run.total === cases.length);
      const passed = providerStatus === "passed" && complete && cases.every(item => item.passed);
      const guardrails = e.refs.map(ref => {
        const guardrail = doc.state.entities.find(candidate => candidate.id === ref);
        const published = binding.evaluatedRefs?.[ref];
        return { id: ref, name: guardrail?.name ?? ref, policyId: published?.policyId };
      });
      const report: ProfileEvaluationReport = buildProfileEvaluationReport({ results: cases, run, guardrails });
      const failureReason = typeof run.failureReason === "string" ? run.failureReason : typeof run.failure_reason === "string" ? run.failure_reason : typeof run.reason === "string" ? run.reason : null;
      const datasetSource = job.profileEvaluationCases?.length ? "custom" : "acceptance-suite";
      e.runs = [{
        id: job.runId!, version: e.version, configurationRevision: e.configurationRevision ?? 0, base: e.deployed,
        dataset: job.dataset ?? "Profile acceptance suite", datasetSource, passed, start: job.started, end: now(), cases: cases.length, tester: "IT Admin",
        evidence: { source: "NeMo", status: providerStatus, results: cases, failureReason: !complete
          ? "Profile results are missing, duplicated or incomplete. Check the uploaded cases and rerun."
          : failureReason ?? (passed ? null : "One or more Profile acceptance cases did not pass.") },
        report,
      }, ...e.runs.filter(candidate => candidate.id !== job.runId)];
      e.status = passed ? "TEST PASSED" : "TEST FAILED";
      job.status = "done";
      if (cleanedRevision !== undefined) binding.draftRevision = cleanedRevision;
      delete job.profileEvaluationToken;
      delete job.profileEvaluationCaseIds;
      delete job.profileEvaluationCases;
      const auditor: NmgrActor = { id: job.actor, name: job.actor, role: "IT Admin", unit: e.unit };
      this.audit(doc, e, auditor, `profile evaluation ${passed ? "passed" : "failed"} · Dataset: ${job.dataset ?? "Profile acceptance suite"}`);
      return;
    }
    fail(409, "Unknown pending Profile evaluation operation.");
  }

  // Providers may expose a run summary without per-case evidence. Read the
  // case list as a second, paginated call and project it onto the evidence shape.
  private async caseResults(request: NmgrRemote["request"], runId: string): Promise<EvaluationCase[]> {
    const results: EvaluationCase[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const query = `limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await request(`/test-runs/${encodeURIComponent(runId)}/cases?${query}`);
      // The first lookup can return only run metadata. Let the caller diagnose missing results
      // with the original run status. A missing continuation must never return the partial list.
      if (page === 0 && body?.items === undefined) return [];
      if (!Array.isArray(body?.items)) fail(409, "Provider case page is missing results.");
      for (const item of body.items) results.push(normalizeEvaluationCase(item));
      if (body.nextCursor == null || body.nextCursor === "") return results;
      if (typeof body.nextCursor !== "string" || seen.has(body.nextCursor)) fail(409, "Invalid or repeated provider case cursor.");
      cursor = body.nextCursor;
      seen.add(body.nextCursor);
    }
    fail(409, "Provider case pagination exceeded 50 pages. Review the full report before retrying.");
  }
  private recordRun(e: Entity, job: NmgrJob, run: any): boolean {
    const results = evaluationResults(run, job.phase);
    if (job.phase === "policy-poll") attachExpected(results, job.definition?.tests);
    const complete = !job.definition || job.definition.tests.length === results.length && job.definition.tests.every((t: any) => results.some(r => r.caseId === t.id));
    const valid = ["passed", "failed", "completed"].includes(run.status) && complete && validCaseIds(results);
    const passed = run.status === "passed" && valid && results.every(r => r.passed);
    e.runs = [{ id: run.id, version: e.version, configurationRevision: e.configurationRevision ?? 0, base: e.deployed, dataset: job.dataset ?? `NeMo ${job.phase}`, passed, start: job.started, end: now(), cases: results.length, tester: "IT Admin", evidence: { source: "NeMo", status: run.status, results, failureReason: run.failureReason ?? null } }, ...e.runs.filter(r => r.id !== run.id)];
    return valid;
  }
  async recordExternalEvaluation(actor: NmgrActor, input: {
    snapshot?: import("./evaluation-snapshot").ReportSnapshot;
    guardrail: string; version: number; configurationRevision: number; runId: string;
    dataset: string; passed: boolean; status: string; cases: number;
    results: Array<{ caseId: string; passed: boolean; expectedDecision?: string | undefined; actualDecision?: string | undefined; reason?: string | undefined }>;
    startedAt?: string | undefined; endedAt?: string | undefined;
  }): Promise<{ recorded: boolean; reason?: string }> {
    if (actor.role !== "IT Admin") return { recorded: false, reason: "role" };
    return this.db.exclusive(async () => {
      const doc = await this.load();
      const e = doc.state.entities.find(item => item.id === input.guardrail && item.version === input.version && item.kind === "Guardrail" && !item.imported);
      if (!e) return { recorded: false, reason: "missing" };
      if ((e.configurationRevision ?? 0) !== input.configurationRevision) return { recorded: false, reason: "configuration_changed" };
      if (!["TEST READY", "TEST FAILED", "TEST PASSED"].includes(e.status)) return { recorded: false, reason: "status" };
      const existing = e.runs.find(run => run.id === input.runId);
      if (existing) return existing.evidence?.source === "Evaluate" && existing.version === input.version &&
        existing.configurationRevision === input.configurationRevision ? { recorded: true } : { recorded: false, reason: "run_conflict" };
      // The upstream read happened outside this lock. Recheck the current workspace before applying it.
      if (e.sourcePending || blocksEvaluation(doc.jobs[e.id])) return { recorded: false, reason: "pending" };
      if (input.status !== "COMPLETED" || input.cases !== input.results.length || !validCaseIds(input.results) ||
          input.passed !== input.results.every(row => row.passed === true)) return { recorded: false, reason: "inconsistent_report" };
      const started = Date.parse(input.startedAt ?? "");
      if (input.startedAt !== undefined && !Number.isFinite(started)) return { recorded: false, reason: "inconsistent_report" };
      if (e.runs.some(run => run.version === input.version &&
        run.configurationRevision === input.configurationRevision && (!Number.isFinite(started) || Date.parse(run.start) > started)))
        return { recorded: false, reason: "superseded" };
      const passed = input.passed;
      e.runs = [{
        id: input.runId,
        ...(input.snapshot && { snapshot: structuredClone(input.snapshot) }),
        version: e.version,
        configurationRevision: e.configurationRevision ?? 0,
        base: e.deployed,
        dataset: input.dataset.slice(0, 160),
        passed,
        start: input.startedAt ?? now(),
        end: input.endedAt ?? now(),
        cases: input.cases,
        tester: "IT Admin",
        evidence: {
          source: "Evaluate",
          status: input.status,
          results: structuredClone(input.results),
          failureReason: passed ? null : "One or more cases did not match.",
        },
      }, ...e.runs.filter(run => run.id !== input.runId)];
      // Independent Evaluate measures a connected target, not this draft. Its
      // result is supplemental and never changes the native validation lifecycle.
      this.audit(doc, e, actor, `evaluation ${passed ? "passed" : "failed"} via Evaluate · Dataset: ${input.dataset}`.slice(0, 500));
      await this.save(doc, e.id);
      return { recorded: true };
    });
  }
  private released(doc: NmgrDocument, e: Entity, job: NmgrJob, b: NmgrBinding) {
    e.deployed = e.version; e.deployedAt = now(); e.deployedRefs = [...e.refs]; e.status = "DEPLOYED";
    b.released = true; job.status = "done";
    this.audit(doc, e, { id: job.actor, name: job.actor, role: "IT Admin", unit: e.unit }, `released to ${e.provider ?? "NeMo"}; application traffic integration managed separately`);
  }
}

function policyDefinition(e: Entity, id: string, cases: z.infer<typeof caseSchema>[], draftOnly = false) {
  const config = e.config!;
  if (config.scannerType === "custom") {
    let definition: any;
    try { definition = parseNemoPolicy(config.content, !draftOnly); }
    catch (error) { fail(422, (error as Error).message); }
    return { ...definition, metadata: { ...definition.metadata, id, name: e.name, description: e.description, version: "0" } };
  }
  const stages = config.direction === "both" ? ["input", "output"] : [config.direction === "request" ? "input" : "output"];
  if (!draftOnly && (cases.some(c => !stages.includes(c.phase)) || stages.some(s => !cases.some(c => c.phase === s && c.expected === "block")))) fail(422, "Include a blocking acceptance case for every configured direction; remove cases outside that direction.");
  return { schema_version: 1, kind: "Policy", metadata: { id, name: e.name, description: e.description, version: "0", tags: [{ namespace: "protection", value: "content_filters", label: "Content filters", source: "declared" }], safety_level: "balanced", output_delivery: "full_buffered" }, parameters: [],
    rules: [{ id: "control", name: e.name, description: e.description, stages, detector: { ref: config.scannerType === "keyword" ? "text/keyword" : "text/regex", version: "1.0.0", parameters: config.scannerType === "keyword" ? { detector_options: { terms: config.content.split(/[\n,]/).map(s => s.trim()).filter(Boolean) } } : { expression: config.content } }, on_match: { action: "block" }, risk_level: "medium", metadata: { taxonomy_ids: ["TALI-BUSINESS-POLICY"] } }],
    tests: cases.map((c, i) => ({ id: `case-${i + 1}`, name: `Case ${i + 1}`, description: "", phase: c.phase, content: c.input, expected_decision: c.expected, covered_rule_ids: c.expected === "block" ? ["control"] : [], kind: c.expected === "block" ? "rule_acceptance" : "scenario", scope: c.expected === "block" ? "rule" : "policy", required: true, group: "Marketplace acceptance", parameter_names: [] })), execution: { mode: "sequential", input: "previous_output", stop_on: "block" } };
}
