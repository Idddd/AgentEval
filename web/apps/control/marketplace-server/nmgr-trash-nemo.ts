import { createHash } from "node:crypto";
import { z } from "zod";
import { DeploymentError } from "./diagnostics";
import { StoreError } from "./marketplace-db";
import type { NmgrRemote } from "./nmgr";

type NemoTarget = {
  kind: "Guardrail" | "Profile"; id: string; revision: number; name?: string; version?: string;
  createdAt?: string; projectId?: string; definitionDigest?: string;
};

// Both the provider and the Workspace may store JSON in a different key order.
// Preserve rule/test order, and sort even digit-only object keys lexicographically.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key => JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
  }
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))
    return JSON.stringify(value);
  throw new StoreError(409, "NeMo did not return a valid policy definition. Refresh the record before retrying.");
}

export function nemoDefinitionDigest(definition: unknown) {
  return createHash("sha256").update(canonical(definition)).digest("hex");
}

const identity = {
  createdAt: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
};

const custom = z.literal("custom").optional();
const policyDefinition = z.object({
  ...identity, id: z.string(), revision: z.number(), source: custom, published_version: z.string().nullable(),
  // Retain every field, including unknown metadata, for the receipt digest.
  definition: z.looseObject({ metadata: z.looseObject({ id: z.string(), name: z.string(), source: custom }) }),
});
const profileDetail = z.object({
  ...identity, id: z.string(), name: z.string(), draftRevision: z.number(), origin: z.literal("local").optional(),
  versions: z.array(z.object({ version: z.string(), status: z.string(), sourceDraftRevision: z.number() })),
});
const safeImpact = z.object({
  resourceId: z.string(), activeRouterCount: z.literal(0), telemetryFresh: z.literal(true),
  incomingRequestCount: z.literal(0), requiresSecondConfirmation: z.literal(false),
});

// NeMo also returns 404 for missing API routes. Only a controller NotFoundError
// naming this exact object is evidence of a completed delete.
function missing(error: unknown, resource: string, id: string) {
  return error instanceof DeploymentError && error.component === "nemo" && error.status === 404 &&
    error.upstream?.httpStatus === 404 && error.upstream.code === "not_found" &&
    error.upstream.message === resource + " " + id + " was not found.";
}

function rejected(error: unknown): never {
  const code = error instanceof DeploymentError ? error.upstream?.code : undefined;
  if (code === "policy_in_use")
    throw new StoreError(409, "NeMo still references this Guardrail. Check Profile drafts, versions and templates before retrying.");
  if (code === "policy_validation_in_progress")
    throw new StoreError(409, "Wait for NeMo evaluation to finish before deleting this Guardrail.");
  if (code === "telemetry_stale" || code === "recent_traffic_confirmation_required")
    throw new StoreError(409, "Review routing and recent traffic in NeMo before deleting this Profile.");
  if (error instanceof DeploymentError) throw error;
  throw new DeploymentError("nemo", "nemo_cleanup_unverified",
    "Could not confirm cleanup. Check the NeMo connection and resource before retrying.", [], 502);
}

function sameIdentity(data: { id: string; createdAt?: string | undefined; projectId?: string | undefined }, target: NemoTarget) {
  return data.id === target.id &&
    (target.createdAt === undefined || data.createdAt === target.createdAt) &&
    (target.projectId === undefined || data.projectId === target.projectId);
}

function matchesReceipt(detail: unknown, target: NemoTarget) {
  if (target.kind === "Guardrail") {
    const { data } = policyDefinition.safeParse(detail);
    return data && sameIdentity(data, target) && data.definition.metadata.id === target.id &&
      (target.name === undefined || data.definition.metadata.name === target.name) &&
      data.revision === target.revision && data.published_version === (target.version ?? null) &&
      (target.definitionDigest === undefined || nemoDefinitionDigest(data.definition) === target.definitionDigest);
  }
  // Each Profile revision has its own NeMo Guardrail. A second upstream
  // version would make deleting this container exceed the approved scope.
  const { data } = profileDetail.safeParse(detail);
  if (!data || !sameIdentity(data, target) || data.name !== target.name || data.draftRevision !== target.revision) return false;
  if (target.version === undefined) return data.versions.length === 0;
  const [version] = data.versions;
  return data.versions.length === 1 && version?.version === target.version &&
    version.status === "ready" && version.sourceDraftRevision === target.revision;
}

/** Called only with a Workspace creation binding, never with an imported catalog ID. */
export async function deleteNemoBackup(remote: NmgrRemote, target: NemoTarget): Promise<void> {
  const { kind, id, revision } = target;
  const policy = kind === "Guardrail";
  // Shipped policy definitions have revision zero. Controller-managed Profile
  // names are checked against the original creation name, not a catalog label.
  if (!Number.isSafeInteger(revision) || revision < 1 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) ||
      (policy && !id.startsWith("mp-")) || (!policy && !target.name?.startsWith("MP ")))
    throw new StoreError(409, "NeMo cleanup requires the original Workspace binding and a verified revision.");
  const path = (policy ? "/policies/" : "/guardrails/") + encodeURIComponent(id);
  const absent = Symbol("absent");
  const read = async (): Promise<unknown> => {
    try { return await remote.request(policy ? path + "/definition" : path, "GET"); }
    catch (error) {
      if (missing(error, policy ? "Policy definition" : "Guardrail", id)) return absent;
      rejected(error);
    }
  };
  const detail = await read();
  if (detail === absent) return;
  if (!matchesReceipt(detail, target))
    throw new StoreError(409, "The NeMo resource differs from this backup. Check ownership, revision and published versions before retrying.");
  if (!policy) {
    const impact = await remote.request(path + "/deletion-impact", "GET").catch(rejected);
    if (safeImpact.safeParse(impact).data?.resourceId !== id)
      throw new StoreError(409, "Review NeMo routing and traffic. A Profile requires fresh telemetry, no active routes and no recent requests.");
  }
  try {
    if (policy) {
      // No separate Policy impact endpoint. NeMo checks built-ins, in-use
      // versions, draft/template references and active tests in its transaction.
      await remote.request(path, "DELETE");
    } else {
      await remote.request(path, "DELETE", { reason: "Workspace Trash cleanup", confirmRecentTraffic: false });
    }
  } catch (error) {
    if (!missing(error, policy ? "Policy" : "Guardrail", id)) rejected(error);
  }
  if (await read() !== absent)
    throw new StoreError(409, "NeMo still returns this resource. Verify its deletion before clearing the backup.");
}
