import { indexBindings, upstreamKey } from "./nmgr-created-resources";
import { isTerminalStatus, retirementBlockers, retirementWait, type Entity } from "../src/features/nmgr/model";
import type { NmgrActor, NmgrDocument } from "./nmgr";
import { StoreError } from "./marketplace-db";

export type Tombstone = { unit: string; remoteIds: string[] };

export function managesTrash(doc: NmgrDocument, item: Entity, actor: NmgrActor) {
  return !(doc.purging && doc.purging.until > Date.now() && doc.purging.ids.includes(item.id)) && !item.imported && item.unit === actor.unit && isTerminalStatus(item.status) &&
    (item.status === "CANCELED" && item.deployed === null && !doc.approverCleanup?.[item.id] ? actor.role === "User" && doc.authors[item.id] === actor.id : actor.role === "User Admin");
}

export function checkTrash(doc: NmgrDocument, item: Entity, actor: NmgrActor, action: "restore" | "purge") {
  if (doc.purging && doc.purging.until > Date.now() && doc.purging.ids.includes(item.id))
    throw new StoreError(409, "Cleanup is in progress. Refresh Trash before retrying.");
  if (!managesTrash(doc, item, actor)) throw new StoreError(403, "Only the responsible author or approver can manage this backup.");
  const wait = retirementWait(doc.jobs[item.id]);
  if (wait) throw new StoreError(409, wait);
  if (action === "purge" && item.kind === "Guardrail" && retirementBlockers(doc.state, item.id).length)
    throw new StoreError(409, "Remove active Profile references first.");
}

// Restore locally. A fresh business version has no release binding or approval.
// Retain the old evidence under its original version for read-only review.
export function restoreDraft(doc: NmgrDocument, item: Entity) {
  const { id, version, name, description, unit, location, mandatory, attributes, threshold, refs, policies, config, provider } = item;
  // Restoring a previously approved resource must not transfer authority to
  // delete its upstream history to the new draft's author.
  if (item.status === "DECOMMISSIONED" || item.deployed !== null) (doc.approverCleanup ??= {})[id] = true;
  item.revisions = { ...item.revisions, [version]: { name, description, unit, location, mandatory, attributes, threshold,
    thresholdMetric: item.thresholdMetric, thresholdWindow: item.thresholdWindow, refs, policies,
    ...(config && { config }), ...(provider && { provider }) } };
  // The first provider to report is provisional. Restoring an unselected
  // draft must not lock a new evaluation to that provider.
  if (item.kind === "Guardrail" && item.deployed === null && doc.providerReviews?.[id + "@" + version]?.targets) {
    item.sourcePending = true;
    delete item.sourceInstanceId;
  }
  delete item.upgradeRefs;
  item.version++;
  item.configurationRevision = (item.configurationRevision ?? 0) + 1;
  item.status = "DRAFT";
  item.deployed = null;
  item.deployedRefs = [];
  item.mode = "Normal";
  item.updated = new Date().toISOString();
  delete item.deployedAt;
  delete item.signedBy;
  delete doc.jobs[id];
  delete doc.requestors[id];
}

export function suppressedImports(doc: NmgrDocument) {
  const keys = new Set([
    ...Object.values(doc.purged ?? {}).flatMap(entry => entry.remoteIds),
    ...Object.values(doc.creations ?? {}).flatMap(items => items.map(upstreamKey)),
  ]);
  // A resource can change providers. Every managed revision and candidate
  // belongs to the same Workspace record, even after another provider wins.
  const imported = new Set(doc.state.entities.filter(item => item.imported).map(item => item.id));
  for (const [owner, entry] of indexBindings(doc)) {
    if (!imported.has(owner)) for (const key of entry.keys) keys.add(key);
  }
  for (const [sourceId, projects] of Object.entries(doc.f5Sandboxes ?? {}))
    for (const id of projects) keys.add(sourceId + ":Profile:" + id);
  return keys;
}

export function purgeBackup(doc: NmgrDocument, item: Entity, bindings: ReturnType<typeof indexBindings>) {
  const id = item.id, entry = bindings.get(id);
  const remoteIds = new Set(entry?.keys);
  for (const resource of doc.creations?.[id] ?? []) remoteIds.add(upstreamKey(resource));
  if (doc.creations) delete doc.creations[id];
  if (doc.approverCleanup) delete doc.approverCleanup[id];
  for (const key of entry?.revisions ?? []) {
    delete doc.bindings[key];
    if (doc.providerReviews) delete doc.providerReviews[key];
  }
  (doc.purged ??= {})[id] = { unit: item.unit, remoteIds: [...remoteIds] };
  delete doc.jobs[id];
  delete doc.authors[id];
  delete doc.requestors[id];
  if (doc.acceptance) delete doc.acceptance[id];
}
