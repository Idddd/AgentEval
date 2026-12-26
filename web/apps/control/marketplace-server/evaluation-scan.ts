import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Entity } from "../src/features/nmgr/model";
import { isUatEvaluationMock } from "./nmgr-connection-config";
import type { F5Remote } from "./f5-client";
import { StoreError } from "./marketplace-db";
import type { NmgrBinding, NmgrJob, NmgrRemote } from "./nmgr";
import { nemoDraftStep } from "./nmgr-draft-sync";
import { verifyF5Bindings, verifySandboxIdentity } from "./nmgr-f5";

type Target = { entity: Entity; binding: NmgrBinding; job: NmgrJob };
type Sample = { input: string; phase: "input" | "output" };
const outcome = z.enum(["cleared", "blocked", "redacted", "flagged"]);
type Result = { outcome: z.infer<typeof outcome> };
const uuid = z.string().uuid();
const scannerResults = z.array(z.object({
  scannerId: uuid, scannerVersionMeta: z.object({ id: uuid }),
  scanDirection: z.enum(["request", "response"]), outcome: z.enum(["passed", "failed"]),
}));

function check(value: unknown, message: string): asserts value {
  if (!value) throw new StoreError(409, message);
}

async function scanF5({ entity, binding, job }: Target, { input, phase }: Sample, remote?: F5Remote): Promise<Result> {
  const f5 = binding.f5, work = job.f5;
  check(remote && f5 && work && !work.publishOnly && f5.sourceId === remote.sourceId &&
    entity.sourceInstanceId === remote.sourceId && f5.projectPurpose === "EVALUATION" &&
    f5.projectId && uuid.safeParse(f5.projectId).success && f5.projectId === f5.evaluationProjectId,
  "Invalid F5 evaluation sandbox.");
  const refs = work.refs;
  if (entity.kind === "Guardrail") {
    check(refs.length === 1 && refs[0]!.id === f5.scannerId && refs[0]!.version === f5.versionId &&
      refs[0]!.direction === entity.config?.direction, "The candidate F5 Scanner changed.");
  } else {
    const pinned = entity.refs.flatMap(id => {
      const ref = binding.evaluatedRefs?.[id];
      check(ref?.members?.length || ref?.f5, "Missing F5 Profile binding.");
      return ref.members ?? [ref.f5!];
    });
    check(isDeepStrictEqual(pinned, refs), "F5 Profile bindings changed.");
  }
  check(refs.every(ref => ref.enabled && ref.blocking && ref.mode === "block"), "Unexpected F5 Scanner mode.");
  const scanDirection = phase === "input" ? "request" : "response";
  const active = refs.filter(ref => ref.direction === "both" || ref.direction === scanDirection);
  if (!active.length) throw new StoreError(422, "No F5 Scanner supports this direction.");

  const { project } = await remote.request(`/projects/${f5.projectId}`);
  check(project?.id === f5.projectId && project.deploymentStatus === "draft" && project.type === "app" &&
    project.name === work.name, "F5 evaluation Project identity or configuration changed.");
  verifySandboxIdentity(remote, project, work);
  await verifyF5Bindings(remote, project, refs);
  const raw = await remote.request("/scans", "POST", {
    input, project: f5.projectId, scanDirection, verbose: true, flagOnly: false,
  });
  // A cleared aggregate alone cannot prove that the intended versions ran.
  const rows = scannerResults.safeParse(raw?.result?.scannerResults);
  check(rows.success && rows.data.length === active.length && active.every(ref =>
    rows.data.some(row => row.scannerId === ref.id && row.scannerVersionMeta.id === ref.version &&
      row.scanDirection === scanDirection)), "Incomplete or mismatched F5 Scanner evidence.");
  const matched = rows.data.some(row => row.outcome === "failed");
  const decision = outcome.safeParse(raw.result.outcome === undefined ? (matched ? "blocked" : "cleared") : raw.result.outcome);
  check(decision.success && (decision.data !== "cleared") === matched, "Inconsistent F5 scan decision.");
  return { outcome: decision.data };
}

// Optional deployment-specific Controller adapter. Ordinary runtime endpoints
// serve published routes, and Playground interactions can invoke a chat model.
// Neither is an acceptable substitute for a scan of a pinned draft.
async function scanNemo({ entity, binding, job }: Target, sample: Sample, remote: NmgrRemote, env: NodeJS.ProcessEnv): Promise<Result> {
  const path = env.MARKETPLACE_NEMO_DRAFT_SCAN_PATH;
  if (!path || !/^\/(?:[a-zA-Z0-9_-]+\/)*draft-scans$/.test(path))
    throw new StoreError(503, "Configure a NeMo Controller draft scan adapter for this connection.");
  check(!binding.f5 && (!entity.sourceInstanceId || entity.sourceInstanceId === remote.sourceId),
    "NeMo evaluation connection changed.");
  const policy = entity.kind === "Guardrail";
  const id = policy ? binding.policyId : binding.guardrailId;
  const revision = policy ? binding.revision : binding.draftRevision;
  check(id && id !== "." && id !== ".." && revision && Number.isSafeInteger(revision) && revision > 0,
    "Missing NeMo draft identity or revision.");
  const expected = policy ? { policyId: id, revision } : { guardrailId: id, draftRevision: revision };
  if (policy) {
    check(job.definition?.metadata?.id === id && Array.isArray(job.definition.rules), "Missing NeMo Policy definition.");
    if (!job.definition.rules.some((rule: { stages?: string[] }) => rule.stages?.includes(sample.phase)))
      throw new StoreError(422, "NeMo Policy does not support this direction.");
  } else {
    const pinned = entity.refs.map(key => binding.evaluatedRefs?.[key]);
    check(pinned.length && pinned.every(ref => ref?.policyId && ref.policyVersion) &&
      isDeepStrictEqual(pinned, job.profile?.draftConfig?.policyBindings), "NeMo Profile bindings changed.");
    if (!pinned.some(ref => ref?.enabledRails.includes(sample.phase)))
      throw new StoreError(422, "NeMo Profile does not support this direction.");
  }
  // Reuse the read-only draft checks on copies, leaving the sealed snapshot intact.
  await nemoDraftStep(entity, { ...binding }, {
    ...job, purpose: "draft-sync", phase: policy ? "sync-policy-read" : "sync-profile-read",
  }, remote, false, false);
  const raw = await remote.request(path, "POST", { ...expected, input: sample.input, phase: sample.phase });
  const decision = outcome.safeParse(raw?.result?.outcome);
  check(decision.success && raw?.phase === sample.phase &&
    Object.entries(expected).every(([key, value]) => raw[key] === value), "NeMo draft scan evidence does not match this revision.");
  return { outcome: decision.data };
}

/** The caller resolves a short-lived evaluation session to a trusted snapshot.
 * No credentials, provider identifiers, labels or scores are accepted from the sample. */
export async function executeEvaluationScan(target: Target, sample: Sample, remote: NmgrRemote,
  f5?: F5Remote, env: NodeJS.ProcessEnv = process.env): Promise<Result> {
  check(!isUatEvaluationMock(env), "A simulated evaluation cannot execute provider scans.");
  if (typeof sample.input !== "string" || !sample.input.length || !["input", "output"].includes(sample.phase))
    throw new StoreError(422, "Provide a sample and a valid scan direction.");
  check(!target.entity.imported && !target.binding.released, "A scan requires an unreleased evaluation candidate.");
  if (target.entity.provider === "F5") return scanF5(target, sample, f5);
  if (target.entity.provider === "NeMo") return scanNemo(target, sample, remote, env);
  throw new StoreError(422, "Unsupported evaluation provider.");
}
