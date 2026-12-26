import type { Entity } from "../src/features/nmgr/model";
import type { NmgrBinding, NmgrDocument, NmgrJob, NmgrRemote } from "./nmgr";
import type { F5Remote } from "./f5-client";
import { StoreError } from "./marketplace-db";
import { deleteF5Backup, type F5BackupTarget } from "./nmgr-trash-f5";
import { deleteNemoBackup, nemoDefinitionDigest } from "./nmgr-trash-nemo";

export type Creation = ((
  { provider: "NeMo"; kind: Entity["kind"]; id: string; sourceId: string; name: string; revision: number; version?: string; createdAt?: string; projectId?: string; definitionDigest?: string }
  | ({ provider: "F5" } & F5BackupTarget)
) & { removed?: boolean | "unselected" });

export const upstreamKey = (target: Creation) =>
  (target.provider === "NeMo" ? "NeMo" : target.sourceId) + ":" + target.kind + ":" + target.id;

// Bindings can be replaced by a newer evaluation. Keep every successful create
// separately, including a losing provider's candidate and old sandbox projects.
// Only a verified create response grants ownership. Reconciliation never does.
export function recordCreation(doc: NmgrDocument, item: Entity, target: Creation) {
  if (item.imported) return;
  const owned = ((doc.creations ??= {})[item.id] ??= []);
  if (!owned.some(row => upstreamKey(row) === upstreamKey(target))) owned.push(target);
}

export function recordNemoWrite(doc: NmgrDocument, item: Entity, sourceId: string | undefined,
  saved: any, created: boolean) {
  if (!sourceId || item.imported) return;
  const policy = item.kind === "Guardrail";
  const id = policy ? saved.definition?.metadata?.id : saved.id;
  const revision = policy ? saved.revision : saved.draftRevision;
  const name = policy ? saved.definition?.metadata?.name : saved.name;
  if (!id || !name || !Number.isSafeInteger(revision) || revision < 1 || (policy && saved.id && saved.id !== id)) return;
  if (created) recordCreation(doc, item, { provider: "NeMo", kind: item.kind, sourceId, id, name, revision,
    ...(typeof saved.createdAt === "string" && { createdAt: saved.createdAt }),
    ...(typeof saved.projectId === "string" && { projectId: saved.projectId }) });
  const row = doc.creations?.[item.id]?.find(r => r.provider === "NeMo" && r.sourceId === sourceId && r.id === id && !r.removed);
  if (policy && row?.provider === "NeMo") row.definitionDigest = nemoDefinitionDigest(saved.definition);
}

export function updateCreation(doc: NmgrDocument, item: Entity, binding: NmgrBinding, job: NmgrJob, sourceId?: string) {
  for (const row of doc.creations?.[item.id] ?? []) {
    if (row.removed) continue;
    if (row.provider === "F5") {
      const f5 = binding.f5;
      if (row.kind === "Guardrail" && row.sourceId === f5?.sourceId && row.id === f5.scannerId && f5.versionId)
        row.version = f5.versionId;
    } else if (row.sourceId === sourceId) {
      if (row.kind === "Guardrail" && row.id === binding.policyId && binding.revision) {
        row.revision = binding.revision;
        if (job.definition?.metadata?.name) row.name = job.definition.metadata.name;
        if (binding.publishedVersion) row.version = binding.publishedVersion;
      }
      if (row.kind === "Profile" && row.id === binding.guardrailId && binding.draftRevision) {
        row.revision = binding.draftRevision;
        if (job.profile?.name) row.name = job.profile.name;
        if (binding.version) row.version = binding.version;
      }
    }
  }
}

// Old bindings suppress reimport, but they are not create receipts.
export function indexBindings(doc: NmgrDocument) {
  const byOwner = new Map<string, { revisions: Set<string>; keys: Set<string> }>();
  function remember(key: string, binding?: NmgrBinding) {
    const id = key.split("@", 1)[0]!;
    const entry = byOwner.get(id) ?? { revisions: new Set<string>(), keys: new Set<string>() };
    entry.revisions.add(key);
    byOwner.set(id, entry);
    const { keys } = entry;
    if (binding?.policyId) keys.add("NeMo:Guardrail:" + binding.policyId);
    if (binding?.guardrailId) keys.add("NeMo:Profile:" + binding.guardrailId);
    const f5 = binding?.f5;
    if (f5?.scannerId) keys.add(f5.sourceId + ":Guardrail:" + f5.scannerId);
    if (f5?.projectId) keys.add(f5.sourceId + ":Profile:" + f5.projectId);
    if (f5?.evaluationProjectId) keys.add(f5.sourceId + ":Profile:" + f5.evaluationProjectId);
  }
  for (const [key, binding] of Object.entries(doc.bindings)) remember(key, binding);
  for (const [key, review] of Object.entries(doc.providerReviews ?? {})) {
    remember(key, review.alternate?.binding);
    for (const c of review.candidates ?? []) remember(key, c.binding);
    // A retest replaces candidates. Preserve the old remote identities for
    // catalog deduplication and Trash tombstones, never as proof of creation.
    for (const m of Object.values(review.manifests ?? {})) remember(key, {
      ...(m.f5 && { f5: m.f5 }), ...(m.policyId && { policyId: m.policyId }),
      ...(m.guardrailId && { guardrailId: m.guardrailId }),
    });
  }
  return byOwner;
}

export function cleanupSummary(doc: NmgrDocument, id: string, bindings: ReturnType<typeof indexBindings>) {
  const owned = doc.creations?.[id] ?? [];
  const keys = new Set(bindings.get(id)?.keys);
  for (const target of owned) keys.delete(upstreamKey(target));
  return {
    nemo: owned.filter(t => !t.removed && t.provider === "NeMo").length,
    f5: owned.filter(t => !t.removed && t.provider === "F5").length,
    unverified: keys.size > 0,
    partial: owned.some(t => t.removed === true),
    busy: !!doc.purging && doc.purging.until > Date.now() && doc.purging.ids.includes(id),
  };
}

// Release cleanup is narrower than a confirmed Trash purge. Keep the winning
// version and its audit history, and never act on an imported or shared ID.
export function losingDrafts(doc: NmgrDocument, item: Entity): Creation[] {
  if (item.kind !== "Guardrail" || item.imported || item.deployed !== item.version || item.status !== "DEPLOYED") return [];
  const key = item.id + "@" + item.version;
  const winner = doc.bindings[key];
  const review = doc.providerReviews?.[key];
  if (!winner?.released || !winner.validatedRunId) return [];
  const decision = review?.decisions?.[winner.validatedRunId];
  if (!decision || !("selectedProvider" in decision) || decision.selectedProvider !== item.provider) return [];
  // Late reports are recorded but cannot replace the approved validation.
  const losing = review?.candidates?.find(c => c.provider !== item.provider &&
    c.job.status === "done" && !c.binding.released && c.revision === (item.configurationRevision ?? 0) &&
    item.runs.some(r => r.id === c.job.runId && r.version === item.version &&
      r.snapshot?.candidateId === c.id && r.snapshot.candidateDigest === c.digest));
  if (!losing) return [];
  const owned = (doc.creations?.[item.id] ?? []).filter(row =>
    !row.removed && row.provider === losing.provider && row.sourceId === losing.source);
  const binding = losing.binding;
  let targets: Creation[];
  if (losing.provider === "NeMo") {
    targets = owned.filter(row => row.provider === "NeMo" && row.kind === "Guardrail" &&
      row.id === binding.policyId && row.revision === binding.revision && !row.version && row.definitionDigest);
  } else {
    const f = binding.f5;
    if (!f?.versionId || f.projectPurpose !== "EVALUATION" || !f.projectId || f.projectId !== f.evaluationProjectId) return [];
    const project = owned.find(row => row.provider === "F5" && row.kind === "Profile" &&
      row.id === f.projectId && row.friendlyId && row.friendlyId === losing.job.f5?.friendlyId);
    const scanner = owned.find(row => row.kind === "Guardrail" && row.id === f.scannerId && row.version === f.versionId);
    if (!project || !scanner) return [];
    targets = [project, scanner];
  }
  const keys = new Set(targets.map(upstreamKey));
  if ([...indexBindings(doc)].some(([owner, entry]) => owner !== item.id && [...entry.keys].some(k => keys.has(k))) ||
      Object.entries(doc.creations ?? {}).some(([owner, rows]) => owner !== item.id && rows.some(row => keys.has(upstreamKey(row)))) ||
      Object.values(doc.bindings).some(b => b.released && targets.some(t => t.provider === "NeMo"
        ? t.id === b.policyId : b.f5?.sourceId === t.sourceId && [b.f5.scannerId, b.f5.projectId, b.f5.evaluationProjectId].includes(t.id)))) return [];
  return targets;
}

export function deletionPlan(doc: NmgrDocument, ids: Set<string>, confirm: boolean, nemo: NmgrRemote, f5?: F5Remote) {
  const plan = [...ids].flatMap(owner => (doc.creations?.[owner] ?? []).filter(t => !t.removed).map(target => ({ owner, target })));
  if (!plan.length) return plan;
  if (!confirm) throw new StoreError(409, "Review the upstream resources first. Confirm cleanup with deleteUpstream=true.");
  const seen = new Set<string>();
  for (const { target } of plan) {
    const key = upstreamKey(target);
    if (seen.has(key)) throw new StoreError(409, "An upstream resource has multiple owners. Review the bindings.");
    seen.add(key);
    if (!target.sourceId || target.sourceId !== (target.provider === "F5" ? f5?.sourceId : nemo.sourceId))
      throw new StoreError(409, "Reconnect the original " + target.provider + " instance before emptying Trash.");
  }
  const shared = [...indexBindings(doc)].some(([owner, entry]) =>
    !ids.has(owner) && [...entry.keys].some(key => seen.has(key))) ||
    Object.entries(doc.creations ?? {}).some(([owner, entries]) =>
      !ids.has(owner) && entries.some(t => seen.has(upstreamKey(t))));
  if (shared) throw new StoreError(409, "An upstream resource also belongs to another record. Review its bindings.");
  // A Project, including an evaluation sandbox, can reference several rules.
  return plan.sort((a, b) => Number(a.target.kind === "Guardrail") - Number(b.target.kind === "Guardrail"));
}

export async function removeCreation(target: Creation, nemo: NmgrRemote, f5?: F5Remote) {
  if (target.provider === "NeMo") return deleteNemoBackup(nemo, target);
  if (!f5) throw new StoreError(409, "Reconnect the original F5 instance before emptying Trash.");
  return deleteF5Backup(f5, target);
}
