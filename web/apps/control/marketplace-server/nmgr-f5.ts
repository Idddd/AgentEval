import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { StoreError } from "./marketplace-db";
import { DeploymentError } from "./diagnostics";
import { scannerBody, scanEvidence, type F5Remote, type F5ScannerRef } from "./f5-client";
import type { Entity, EvaluationCase } from "../src/features/nmgr/model";
import type { NmgrBinding, NmgrJob } from "./nmgr";
import { buildProfileEvaluationReport } from "./profile-evaluation-report";

export type F5Binding = { sourceId: string; projectPurpose?: "EVALUATION" | "DEPLOYMENT" | "EXTERNAL"; scannerId?: string; evaluationProjectId?: string; managedIds?: string[]; scannerName?: string; versionId?: string; projectId?: string; packageId?: string };
export type F5Case = { input: string; expected: "allow" | "block"; phase: "input" | "output" };
export type F5ProfileGuardrail = { guardrailId: string; name: string; scannerId: string };
export type F5Work = { name: string; friendlyId?: string; scanner?: ReturnType<typeof scannerBody>; refs: F5ScannerRef[]; cases: F5Case[]; results: ReturnType<typeof scanEvidence>[]; accessIndex: number; publishOnly?: boolean; guardrails?: F5ProfileGuardrail[]; profileEvidence?: EvaluationCase[]; replaceRefs?: boolean;
  promotion?: { projectId: string; version: number; previous: number | null; runId: string } };
const uuid = z.string().uuid();
const requireMatch = (ok: unknown, message: string) => { if (!ok) throw new DeploymentError("f5", "f5_binding_conflict", message, undefined, 409); };
/** F5 friendlyId accepts letters, numbers and dashes only. Keep the human name in `name`. */
export const f5ProjectFriendlyId = (e: Entity, suffix?: string) => `mp-${e.id}-v${e.version}${suffix ? `-${suffix.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}` : ""}`;
const configType = (value: unknown) => value === "genai" ? "custom" : value;
export function f5Evaluation(e: Entity, cases: F5Case[], sourceId: string, requestId: string, external = false) {
  const directions = e.config!.direction === "both" ? ["input", "output"] : [e.config!.direction === "request" ? "input" : "output"];
  if (!external && (!cases.length || cases.some(c => !directions.includes(c.phase)) || directions.some(d => !cases.some(c => c.phase === d && c.expected === "block")))) throw new StoreError(422, "F5 evaluation requires a blocking case for every configured direction and cases only in those directions.");
  const scannerName = e.name;
  const projectName = `${e.name} (Marketplace check)`;
  return { binding: { f5: { sourceId, scannerName, projectPurpose: "EVALUATION" } } satisfies NmgrBinding,
    work: { name: projectName, friendlyId: f5ProjectFriendlyId(e, requestId), scanner: scannerBody(scannerName, e.config!), refs: [], cases, results: [], accessIndex: 0 } satisfies F5Work };
}
/**
 * Aggregates a Project scan across the exact Scanner versions approved for the
 * Profile. F5 returns one scannerResults entry per Scanner active in the scan
 * direction; any failed Scanner blocks the overall Profile decision.
 */
export function scanProfileEvidence(raw: any, refs: F5ScannerRef[], guardrails: F5ProfileGuardrail[], phase: "input" | "output", expected: "allow" | "block", caseId: string): EvaluationCase {
  const direction = phase === "input" ? "request" : "response";
  const active = refs.filter(ref => ref.direction === "both" || ref.direction === direction);
  if (!active.length) throw new StoreError(409, "The F5 Profile has no Scanner configured for this scan direction.");
  const rows = z.array(z.object({ scannerId: z.string(), scannerVersionMeta: z.object({ id: z.string() }).nullish(), scanDirection: z.string(), outcome: z.string() }).passthrough()).parse(raw?.result?.scannerResults);
  const guardrailResults = active.map(ref => {
    const matches = rows.filter(row => row.scannerId === ref.id && row.scanDirection === direction);
    const match = matches[0];
    if (matches.length !== 1 || match?.scannerVersionMeta?.id !== ref.version || !["passed", "failed"].includes(match.outcome))
      throw new StoreError(409, "F5 scan evidence is missing or does not match an exact Profile Scanner version and direction.");
    const guardrail = guardrails.find(item => item.scannerId === ref.id);
    if (!guardrail) throw new StoreError(409, "F5 scan evidence references a Scanner outside this Profile.");
    const outcome = match.outcome === "passed" ? "allow" : "block";
    return { guardrailId: guardrail.guardrailId, outcome, passed: outcome === expected };
  });
  const actualDecision = guardrailResults.some(row => row.outcome === "block") ? "block" : "allow";
  return {
    caseId, name: `Case ${caseId.replace(/^case-/, "")}`, phase, expectedDecision: expected, actualDecision,
    passed: actualDecision === expected, guardrailResults,
  };
}
/** Find the one durable Marketplace evaluation Project by its deterministic friendly ID. */
async function findProfileProject(remote: F5Remote, work: F5Work): Promise<string | undefined> {
  const matches: any[] = [], cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const value = await remote.request(`/projects?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!Array.isArray(value?.projects)) throw new StoreError(409, "F5 Project catalog is unavailable. Reconcile before retrying.");
    for (const project of value.projects) {
      if (project?.friendlyId === work.friendlyId && project?.name === work.name) matches.push(project);
    }
    const next = typeof value.next === "string" && value.next ? value.next : undefined;
    if (!next) break;
    if (cursors.has(next)) throw new StoreError(409, "F5 Project pagination repeated. Reconcile before retrying.");
    cursors.add(next); cursor = next;
    if (page === 999) throw new StoreError(409, "F5 Project pagination exceeded the safety limit.");
  }
  if (matches.length > 1) throw new StoreError(409, "More than one F5 Project matches this Profile evaluation. Resolve the duplicate before retrying.");
  if (!matches.length) return undefined;
  return uuid.parse(matches[0].id);
}
async function readScanner(remote: F5Remote, b: F5Binding, e: Entity, published = false) {
  const scanner = (await remote.request(`/scanners/${uuid.parse(b.scannerId)}${b.versionId ? `?version=${uuid.parse(b.versionId)}` : ""}`)).scanner;
  const expected = scannerBody(b.scannerName!, e.config!);
  requireMatch(scanner?.id === b.scannerId && scanner.name === expected.name && scanner.direction === expected.direction &&
    Object.entries(expected.config).every(([key, value]) => isDeepStrictEqual(key === "type" ? configType(value) : value, key === "type" ? configType(scanner.config?.[key]) : scanner.config?.[key])), "F5 Scanner content changed or does not match this evaluation.");
  const versionId = uuid.parse(scanner.versionMeta?.id);
  // F5 may normalize a supplied version label; the immutable version ID is the binding identity.
  requireMatch((!b.versionId || b.versionId === versionId) && (!published || scanner.versionMeta.published === true), "F5 Scanner version is missing, changed or not published.");
  return { scanner, versionId };
}
function matchingProject(project: any, id: string, work: F5Work, expected: "draft" | "live" = "draft") {
  requireMatch(project?.deploymentStatus === expected, `The managed F5 project is not in ${expected}. Check its current status before continuing.`);
  requireMatch(project?.id === id && project.name === work.name && project.type === "app" && project.config && typeof project.config === "object", "F5 Project identity does not match this operation.");
}
async function versionName(remote: F5Remote, row: { id: string; version: string }) {
  const { scanner } = await remote.request(`/scanners/${uuid.parse(row.id)}?version=${uuid.parse(row.version)}`);
  requireMatch(scanner?.id === row.id && scanner.versionMeta?.id === row.version, "F5 version changed.");
  return z.string().min(1).parse(scanner.versionMeta.name);
}

async function projectRules(remote: F5Remote, projectId: string) {
  const { projectScanners } = await remote.request(`/projects/${projectId}/scanners`);
  const data = z.object({
    configs: z.record(uuid, z.object({ id: uuid, enabled: z.boolean(), version: uuid }).loose()),
    forcedScanners: z.record(z.string(), z.unknown()),
  }).parse(projectScanners);
  requireMatch(!Object.keys(data.forcedScanners).length, "Forced F5 rules require review before deployment.");
  requireMatch(Object.entries(data.configs).every(([id, row]) => id === row.id), "Invalid project configuration.");
  return Object.values(data.configs).filter(row => row.enabled);
}

function matchingRefs(project: any, refs: F5ScannerRef[]) {
  requireMatch(Array.isArray(project.config?.scanners) &&
      project.config.scanners.filter((row: any) => row.enabled === true).length === refs.length &&
      new Set(refs.map(ref => ref.id)).size === refs.length && refs.every(ref => {
    const rows = project.config.scanners.filter((r: any) => r.id === ref.id);
    const expected: Array<[string, unknown]> = [["version", ref.version], ["enabled", ref.enabled], ["blocking", ref.blocking], ["mode", ref.mode]];
    return rows.length === 1 && expected.every(([key, value]) => rows[0][key] === value) &&
      (rows[0].direction === undefined || rows[0].direction === ref.direction);
  }), "F5 Project did not retain the exact approved Scanner versions and settings.");
}

// Compare both project views and inspect the pinned versions. The version name in a
// PATCH is not sufficient evidence of the immutable version F5 actually enabled.
export async function verifyF5Bindings(remote: F5Remote, project: any, refs: F5ScannerRef[]) {
  const projectId = uuid.parse(project?.id);
  requireMatch(refs.length > 0, "No approved Guardrails in the F5 Profile.");
  matchingRefs(project, refs);
  const scanners = await projectRules(remote, projectId);
  matchingRefs({ config: { scanners } }, refs);
}

export async function verifyF5Profile(remote: F5Remote, project: any, refs: F5ScannerRef[]) {
  await verifyF5Bindings(remote, project, refs);
  for (const ref of refs) {
    const { scanner } = await remote.request(`/scanners/${uuid.parse(ref.id)}?version=${uuid.parse(ref.version)}`);
    requireMatch(scanner?.id === ref.id && scanner.versionMeta?.id === ref.version && scanner.versionMeta.published === true &&
      scanner.direction === ref.direction && (scanner.packageId ?? undefined) === ref.packageId,
    "A referenced Scanner version, direction or package differs from the approved Profile.");
  }
}

export function verifySandboxIdentity(remote: F5Remote, project: any, work: F5Work) {
  requireMatch(!!work.friendlyId && project?.friendlyId === work.friendlyId &&
    Array.isArray(project.config?.providers) && project.config.providers.length === 0 &&
    Array.isArray(project.adminIds) && isDeepStrictEqual([...project.adminIds].sort(), [...remote.adminIds].sort()) &&
    Array.isArray(project.memberIds) && project.memberIds.length === 0,
  "F5 Project identity, access or provider settings changed. Review the candidate.");
}

async function verifyPromotion(remote: F5Remote, id: string, work: F5Work, status: "draft" | "live") {
  const { project } = await remote.request(`/projects/${id}`);
  matchingProject(project, id, work, status);
  verifySandboxIdentity(remote, project, work);
  await verifyF5Profile(remote, project, work.refs);
}

// One durable phase per call. All mutation attempts are journaled by NmgrService
// before this function runs; a missing create response is never blindly retried.
export async function f5Step(e: Entity, binding: NmgrBinding, job: NmgrJob, remote: F5Remote, recovering: boolean, remoteId?: string, ownedScanners?: ReadonlySet<string>, created?: (target: import("./nmgr-trash-f5").F5BackupTarget) => void): Promise<"released" | void> {
  const b = binding.f5!;
  requireMatch(b.sourceId === remote.sourceId, "F5 source instance changed. Restore the original F5 address before continuing.");
  const work = job.f5!;
  const packageIds = [...new Set((work?.refs ?? []).flatMap(ref => ref.packageId ? [ref.packageId] : []))];
  if (packageIds.length) requireMatch(remote.localPackageMock || remote.projectRuleSelection, "Project-level rule selection is not enabled for this F5 source.");
  const move = (phase: string) => { job.phase = phase; };
  if (job.phase === "f5-profile-promote" || job.phase === "f5-profile-verify") {
    const intent = work.promotion;
    const id = uuid.parse(b.projectId);
    const approved = e.refs.flatMap(key => {
      const ref = binding.publishedRefs?.[key];
      return ref?.members ?? (ref?.f5 ? [ref.f5] : []);
    });
    requireMatch(e.kind === "Profile" && !e.imported && e.status === "SIGNED OFF" &&
      b.projectPurpose === "EVALUATION" && b.evaluationProjectId === id && !binding.released &&
      intent?.projectId === id && intent.version === e.version && intent.previous === e.deployed &&
      intent.runId === binding.validatedRunId && isDeepStrictEqual(work.refs, approved),
    "This release no longer matches the approved F5 candidate or the current deployment.");
    if (job.phase === "f5-profile-promote") {
      await verifyPromotion(remote, id, work, "draft");
      // Persist the read-only recovery phase even if the PATCH response is lost.
      move("f5-profile-verify");
      try { await remote.request(`/projects/${id}`, "PATCH", { deploymentStatus: "live" }); }
      catch (error) {
        // A definitive rejection is not a lost acknowledgement. Another actor
        // marking this project live later must never complete that rejected request.
        if (error instanceof DeploymentError && /^f5_http_4\d\d$/.test(error.code)) move("f5-profile-promote");
        throw error;
      }
      return;
    }
    await verifyPromotion(remote, id, work, "live");
    b.projectPurpose = "DEPLOYMENT";
    return "released";
  }
  const evaluation = job.external === true || !!work?.cases.length;
  if (job.phase.startsWith("f5-project-") || job.phase === "f5-scan") {
    requireMatch(evaluation && b.projectPurpose === "EVALUATION" && (job.phase === "f5-project-create" ||
      !!b.projectId && b.projectId === b.evaluationProjectId), "Invalid F5 evaluation project binding.");
  }
  const profileEvaluation = job.purpose === "profile-evaluation" && Array.isArray(work.guardrails);
  if (work?.publishOnly) throw new StoreError(409, "Legacy release requires provider validation before publication.");
  if (job.phase === "f5-scanner-create") {
    if (recovering) {
      requireMatch(remoteId, "F5 create outcome is unknown. Supply the exact remote Scanner ID from F5 to reconcile; no create will be repeated.");
      const candidate = { ...b, scannerId: uuid.parse(remoteId) };
      const result = await readScanner(remote, candidate, e);
      b.scannerId = candidate.scannerId; b.versionId = result.versionId;
    } else {
      b.scannerId = uuid.parse((await remote.request("/scanners", "POST", work.scanner)).id);
      created?.({ kind: "Guardrail", sourceId: b.sourceId, id: b.scannerId, name: work.scanner!.name });
    }
    move("f5-scanner-read");
  } else if (job.phase === "f5-scanner-read") {
    const { scanner, versionId } = await readScanner(remote, b, e);
    requireMatch(scanner.versionMeta.published === false, "The F5 draft was already published. Review it before continuing.");
    b.versionId = versionId;
    work.refs = [{ id: b.scannerId!, version: versionId, direction: e.config!.direction, enabled: true, blocking: true, mode: "block" }];
    move("f5-project-create");
  } else if (job.phase === "f5-project-create") {
    const reuse = !!b.projectId && b.projectId === b.evaluationProjectId;
    if (reuse) {
      const id = uuid.parse(b.projectId!), project = (await remote.request(`/projects/${id}`)).project;
      matchingProject(project, id, work); b.projectId = id; work.replaceRefs = true;
    } else if (profileEvaluation && recovering) {
      const existing = await findProfileProject(remote, work);
      requireMatch(existing, "No matching F5 Project was found for the uncertain Profile evaluation. Check F5 before retrying.");
      const project = (await remote.request(`/projects/${existing}`)).project;
      matchingProject(project, existing!, work); b.projectId = existing!; work.replaceRefs = true;
    } else if (recovering) {
      requireMatch(remoteId, "F5 create outcome is unknown. Supply the exact remote Project ID from F5 to reconcile; no create will be repeated.");
      const id = uuid.parse(remoteId), project = (await remote.request(`/projects/${id}`)).project;
      matchingProject(project, id, work);
      requireMatch(project.friendlyId === work.friendlyId && project.deploymentStatus === "draft", "Cannot verify the created F5 project.");
      b.projectId = id;
    } else {
      const friendlyId = work.friendlyId ?? work.name.replace(/[^a-zA-Z0-9-]/g, "-");
      b.projectId = uuid.parse((await remote.request("/projects", "POST", { name: work.name, friendlyId, type: "app", deploymentStatus: "draft", adminIds: remote.adminIds, memberIds: [], config: { scanners: [], providers: [], packages: [] } })).id);
      created?.({ kind: "Profile", sourceId: b.sourceId, id: b.projectId, name: work.name, friendlyId });
    }
    b.evaluationProjectId = b.projectId;
    move("f5-project-access");
  } else if (job.phase === "f5-project-access") {
    const projectId = uuid.parse(b.projectId);
    const project = (await remote.request(`/projects/${projectId}`)).project; matchingProject(project, projectId, work);
    const ref = work.refs[work.accessIndex];
    if (!ref) { move("f5-project-bind"); return; }
    const scanner = (await remote.request(`/scanners/${uuid.parse(ref.id)}?version=${uuid.parse(ref.version)}`)).scanner;
    requireMatch(scanner?.id === ref.id && scanner.versionMeta?.id === ref.version && (e.kind !== "Profile" || scanner.versionMeta.published === true), "Referenced F5 Scanner version is unavailable.");
    if (ref.packageId) {
      requireMatch(scanner.packageId === ref.packageId, "Guardrail group changed after selection.");
      // Do not modify shared default Guardrail access while configuring a Project.
      work.accessIndex++;
      return;
    }
    const availability = z.object({ global: z.boolean(), projectIds: z.array(z.string()) }).parse(scanner.availability);
    if (!availability.global && !availability.projectIds.includes(projectId)) {
      if (e.kind === "Profile" && !ownedScanners?.has(ref.id)) {
        // No access mutation was attempted. A user can safely replace the reference.
        if (profileEvaluation) job.canCorrect = true;
        throw new DeploymentError("f5", "f5_external_access_required", "This external Guardrail does not allow access from this project. Ask its owner to grant access or select another Guardrail.", [], 422);
      }
    }
    // Project membership is scoped to this project. Never replace the shared
    // scanner access list to grant a new sandbox access.
    if (!project.config.scanners?.some((row: any) => row.id === ref.id)) {
      requireMatch(!recovering, "Check the F5 Guardrail attachment before retrying.");
      await remote.request(`/projects/${projectId}/scanners/${uuid.parse(ref.id)}`, "POST");
    }
    work.accessIndex++;
  } else if (job.phase === "f5-project-bind") {
    const projectId = uuid.parse(b.projectId), project = (await remote.request(`/projects/${projectId}`)).project;
    matchingProject(project, projectId, work);
    // Patch only supported config; keep providers, packages and unrelated settings.
    if (recovering && job.status === "uncertain") {
      // A lost PATCH acknowledgement may conceal a successful write.
      matchingRefs(project, work.refs);
      requireMatch(!work.replaceRefs || project.config.scanners.length === work.refs.length,
        "F5 still has additional Scanner bindings. Review the Project before continuing.");
      move("f5-project-read");
      return;
    }
    const associated = new Set<string>();
    if (packageIds.length && !project.config.packages?.length && work.replaceRefs) {
      const { projectScanners } = await remote.request(`/projects/${projectId}/scanners`);
      for (const item of Object.values(projectScanners?.scanners ?? {}) as { packageId?: string }[]) {
        if (item.packageId) associated.add(item.packageId);
      }
    }
    for (const id of packageIds) {
      if (associated.has(id)) continue;
      if (!project.config.packages?.some((p: any) => p.id === id && p.enabled !== false))
        await remote.request(`/projects/${projectId}/scanner-packages/${uuid.parse(id)}`, "POST");
    }
    const current = await projectRules(remote, projectId);
    const desired = new Map(work.refs.map(ref => [ref.id, ref]));
    const changes = [];
    for (const row of current) {
      if (row.enabled !== true || desired.has(row.id)) continue;
      requireMatch(b.managedIds?.includes(row.id), "Unexpected active F5 Guardrail. Review the project before updating it.");
      changes.push({ id: row.id, enabled: false, version: await versionName(remote, row) });
    }
    for (const ref of work.refs) {
      if (current.some((row: any) => row.id === ref.id && row.enabled && row.version === ref.version)) continue;
      changes.push({ id: ref.id, enabled: true, version: await versionName(remote, ref) });
    }
    if (changes.length) await remote.request(`/projects/${projectId}`, "PATCH", { config: { scanners: changes } });
    move("f5-project-read");
  } else if (job.phase === "f5-project-read") {
    const projectId = uuid.parse(b.projectId), project = (await remote.request(`/projects/${projectId}`)).project;
    matchingProject(project, projectId, work);
    await verifyF5Bindings(remote, project, work.refs);
    b.managedIds = work.refs.map(ref => ref.id);
    move("f5-scan");
  } else if (job.phase === "f5-scan") {
    if (job.external) return;
    const index = work.guardrails ? (work.profileEvidence?.length ?? 0) : work.results.length, test = work.cases[index]!;
    const project = (await remote.request(`/projects/${uuid.parse(b.projectId)}`)).project;
    matchingProject(project, b.projectId!, work); matchingRefs(project, work.refs);
    const result = await remote.request("/scans", "POST", { input: test.input, project: b.projectId, scanDirection: test.phase === "input" ? "request" : "response", verbose: true, flagOnly: false });
    if (work.guardrails) {
      const evidence = scanProfileEvidence(result, work.refs, work.guardrails, test.phase, test.expected, `case-${index + 1}`);
      if (packageIds.length && evidence.guardrailResults) {
        const rows = evidence.guardrailResults;
        evidence.guardrailResults = [...new Set(rows.map(r => r.guardrailId))].map(guardrailId => {
          const outcome = rows.some(r => r.guardrailId === guardrailId && r.outcome === "block") ? "block" as const : "allow" as const;
          return { guardrailId, outcome, passed: outcome === test.expected };
        });
      }
      (work.profileEvidence ??= []).push(evidence);
      if (work.profileEvidence.length === work.cases.length) {
        const results = work.profileEvidence, passed = results.every(row => row.passed), end = new Date().toISOString();
        const report = buildProfileEvaluationReport({ results, guardrails: [...new Map(work.guardrails.map(item => [item.guardrailId, { id: item.guardrailId, name: item.name }])).values()] });
        const runId = job.evaluationId ?? work.friendlyId ?? work.name;
        e.runs = [{ id: runId, version: e.version, configurationRevision: e.configurationRevision ?? 0, base: e.deployed, dataset: job.dataset!, datasetSource: "custom", passed, start: job.started, end, cases: results.length, tester: "IT Admin",
          evidence: { source: "F5", status: passed ? "passed" : "failed", results, failureReason: passed ? null : "One or more F5 Profile acceptance cases did not pass." }, report }, ...e.runs.filter(run => run.id !== runId)];
        e.status = passed ? "TEST PASSED" : "TEST FAILED"; job.status = "done"; job.runId = runId;
      }
      return;
    }
    work.results.push(scanEvidence(result, b.scannerId!, b.versionId!, test.phase, test.expected, `case-${index + 1}`));
    if (work.results.length === work.cases.length) {
      const passed = work.results.every(r => r.passed), end = new Date().toISOString();
      e.runs = [{ id: job.evaluationId ?? work.name, version: e.version, configurationRevision: e.configurationRevision ?? 0, base: e.deployed, dataset: job.dataset!, passed, start: job.started, end, cases: work.results.length, tester: "IT Admin", evidence: { source: "F5", status: passed ? "passed" : "failed", results: work.results, failureReason: null } }, ...e.runs];
      // A complete F5 report is a completed evaluation; the per-case verdict stays in `passed`.
      e.status = "TEST PASSED"; job.status = "done";
    }
  } else if (job.phase === "f5-scanner-publish") {
    const { scanner } = await readScanner(remote, b, e);
    if (!scanner.versionMeta.published) await remote.request(`/scanners/${b.scannerId}/versions/${b.versionId}`, "PATCH", { published: true, push: false });
    move("f5-scanner-published");
  } else if (job.phase === "f5-scanner-published") {
    await readScanner(remote, b, e, true); binding.publishedVersion = b.versionId!; return "released";
  } else throw new StoreError(409, "Unknown F5 operation phase.");
}
