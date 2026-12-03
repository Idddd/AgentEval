import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { DeploymentError } from "./diagnostics";
import { StoreError } from "./marketplace-db";
import type { NmgrActor, NmgrDocument, NmgrPersistence, NmgrRemote } from "./nmgr";

const mode = z.enum(["enforce", "monitor", "bypass"]);
const count = z.number().int().nonnegative();
const uuid = z.string().uuid();
const reason = z.string().trim().min(1).max(450);
export const modeCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("propose"), requestId: uuid, mode, expectedGeneration: count, reason }).strict(),
  z.object({ action: z.enum(["approve", "reject"]), requestId: uuid, proposalId: uuid }).strict(),
]);
const settingsSchema = z.object({
  guardrailId: z.string(), mode, appliedMode: mode, generation: count, ready: z.boolean(),
  status: z.enum(["applied", "applying", "partial", "failed", "waiting"]), applied: count, total: count,
  runners: z.array(z.object({ runnerId: z.string(), modeApplied: z.boolean(), status: z.enum(["applied", "pending", "offline", "unsupported", "failed"]), reason: z.string().nullable() })),
  updatedAt: z.string().nullable(), updatedBy: z.string().nullable(), reason: z.string(),
});
const proposalSchema = z.object({
  id: uuid, mode, expectedGeneration: count, reason,
  status: z.enum(["pending", "applying", "submitted", "rejected", "stale", "uncertain"]),
  requestedBy: z.string(), requestedAt: z.string(), reviewedBy: z.string().optional(), reviewedAt: z.string().optional(),
});
export const profileModeResponseSchema = z.object({ profileId: z.string(), settings: settingsSchema, proposals: z.array(proposalSchema) });
type Settings = z.infer<typeof settingsSchema>;
type Proposal = z.infer<typeof proposalSchema> & { attempt?: { id: string; until: number } };
type Journal = { proposals: Proposal[]; requests: Record<string, string> };
type Target = { remoteId: string; journalKey: string };

function fail(status: number, message: string): never { throw new StoreError(status, message); }

async function resolveTarget(db: NmgrPersistence, workspace: string, actor: NmgrActor, profileId: string): Promise<Target> {
  const doc = await db.readDocument<NmgrDocument>(`nmgr:${workspace}`);
  const profile = doc?.state.entities.find(entity => entity.id === profileId && entity.kind === "Profile" && (actor.role === "IT Admin" || entity.unit === actor.unit));
  if (!profile) return fail(404, "Profile not found.");
  if (profile.provider === "F5" || profile.sourcePending || profile.deployed == null || profile.imported?.available === false)
    return fail(409, "Protection mode requires a deployed NeMo Profile.");
  const binding = doc!.bindings[`${profileId}@${profile.deployed}`];
  const remoteId = binding?.guardrailId;
  if (!binding?.released || !remoteId || [".", ".."].includes(remoteId) || profile.imported && profile.imported.remoteId !== remoteId)
    return fail(409, "The deployed Profile has no verified NeMo binding.");
  const key = createHash("sha256").update(JSON.stringify([workspace, profile.unit, profileId, remoteId])).digest("hex");
  return { remoteId, journalKey: `nmgr-mode:${key}` };
}

function readSettings(value: unknown, remoteId: string): Settings {
  const result = settingsSchema.safeParse(value);
  if (!result.success || result.data.guardrailId !== remoteId)
    throw new DeploymentError("nemo", "nemo_mode_response_invalid", "NeMo returned invalid protection settings or a mismatched Profile.", undefined, 502);
  return result.data;
}

const upstreamReason = (p: Proposal) => `${p.reason} [MP:${p.id}]`;
const matchesApproval = (settings: Settings, p: Proposal) =>
  settings.generation > p.expectedGeneration && settings.mode === p.mode && settings.reason === upstreamReason(p);

function reconcile(journal: Journal, settings: Settings) {
  let changed = false;
  for (const proposal of journal.proposals) {
    const previous = proposal.status;
    if (previous === "pending" && settings.generation > proposal.expectedGeneration) proposal.status = "stale";
    if (previous === "applying" || previous === "uncertain") {
      if (matchesApproval(settings, proposal)) proposal.status = "submitted";
      else if (settings.generation > proposal.expectedGeneration || (proposal.attempt?.until ?? 0) <= Date.now()) proposal.status = "uncertain";
    }
    if (previous !== proposal.status) {
      if (proposal.status === "submitted") delete proposal.attempt;
      changed = true;
    }
  }
  return changed;
}

/** The conditional NeMo write is issued only after a durable, scope-checked independent approval. */
export async function profileProtectionMode(db: NmgrPersistence, workspace: string, actor: NmgrActor, profileId: string, remote: NmgrRemote, raw?: unknown) {
  const command = raw === undefined ? undefined : modeCommandSchema.parse(raw);
  if (command && actor.role !== (command.action === "propose" ? "User" : "User Admin"))
    return fail(403, "Only Users can propose a mode change and only User Admins can review it.");
  const target = await resolveTarget(db, workspace, actor, profileId);
  const path = `/guardrails/${encodeURIComponent(target.remoteId)}/protection-mode`;
  let settings = readSettings(await remote.request(path, "GET"), target.remoteId);
  const load = async (): Promise<Journal> => await db.readDocument<Journal>(target.journalKey) ?? { proposals: [], requests: {} };
  const save = (journal: Journal) => db.writeDocument(target.journalKey, journal);
  const view = (journal: Journal) => profileModeResponseSchema.parse({ profileId, settings, proposals: journal.proposals });
  const checkBinding = async () => {
    const current = await resolveTarget(db, workspace, actor, profileId);
    if (current.journalKey !== target.journalKey) fail(409, "The deployed Profile binding changed. Reload before continuing.");
  };
  let dispatch: { proposal: Proposal; attemptId: string; retry: boolean } | undefined;
  const result = await db.exclusive(async () => {
    await checkBinding();
    const journal = await load();
    if (reconcile(journal, settings)) await save(journal);
    if (!command) return view(journal);
    const receipt = JSON.stringify([actor.id, command.requestId]);
    const fingerprint = JSON.stringify(command);
    const previous = journal.requests[receipt];
    if (previous && previous !== fingerprint) return fail(409, "The request ID was already used with different content.");
    if (command.action === "propose") {
      if (previous) return view(journal);
      if (!settings.ready || settings.generation !== command.expectedGeneration || settings.mode === command.mode)
        return fail(409, "Reload the released Profile and select a different desired mode.");
      if (journal.proposals.some(p => p.expectedGeneration === command.expectedGeneration && ["pending", "applying", "uncertain"].includes(p.status)))
        return fail(409, "A mode proposal already exists for this generation.");
      journal.proposals.unshift({ id: randomUUID(), mode: command.mode, reason: command.reason, expectedGeneration: command.expectedGeneration,
        status: "pending", requestedBy: actor.id, requestedAt: new Date().toISOString() });
    } else {
      const p = journal.proposals.find(item => item.id === command.proposalId);
      if (!p) return fail(404, "Mode proposal not found for this Profile.");
      if (p.requestedBy === actor.id) return fail(403, "An independent User Admin must review the proposal.");
      if (previous && (command.action === "reject" || p.status === "submitted")) return view(journal);
      const retry = command.action === "approve" && p.reviewedBy === actor.id && ["applying", "uncertain"].includes(p.status);
      if (p.status !== "pending" && !retry) return fail(409, "This mode proposal is no longer pending.");
      if (command.action === "approve" && (!settings.ready || settings.generation !== p.expectedGeneration))
        return fail(409, "NeMo protection settings changed. Review the current generation before proposing another change.");
      if (retry && p.attempt && p.attempt.until > Date.now()) return view(journal);
      p.reviewedBy = actor.id;
      p.reviewedAt ??= new Date().toISOString();
      if (command.action === "reject") p.status = "rejected";
      else {
        p.status = "applying";
        p.attempt = { id: randomUUID(), until: Date.now() + 30_000 };
        dispatch = { proposal: structuredClone(p), attemptId: p.attempt.id, retry };
      }
    }
    journal.requests[receipt] = fingerprint;
    await save(journal);
    return view(journal);
  });
  if (!dispatch) return result;
  const { proposal, attemptId, retry } = dispatch;
  // A crash between PATCH and the final save can be reconciled by the proposal marker.
  // Retrying the same approved generation is safe even if the previous response was lost.
  let failure: { error: unknown } | undefined;
  try {
    settings = readSettings(await remote.request(path, "PATCH", { mode: proposal.mode, expectedGeneration: proposal.expectedGeneration, reason: upstreamReason(proposal) }), target.remoteId);
    if (!matchesApproval(settings, proposal))
      throw new DeploymentError("nemo", "nemo_mode_unconfirmed", "NeMo did not confirm the approved protection-mode change. Reload to reconcile.", undefined, 502);
  } catch (error) { failure = { error }; }
  const completed = await db.exclusive(async () => {
    const journal = await load();
    const current = journal.proposals.find(item => item.id === proposal.id)!;
    if (current.attempt?.id === attemptId) {
      // NeMo rejects a first conditional write with HTTP 409 before changing its
      // state. A 409 during recovery may instead be evidence of the previous write.
      if (!failure) current.status = "submitted";
      else if (!retry && failure.error instanceof StoreError && failure.error.status === 409) current.status = "stale";
      else current.status = "uncertain";
      delete current.attempt;
      await save(journal);
    }
    await checkBinding();
    return view(journal);
  });
  if (failure) throw failure.error;
  return completed;
}
