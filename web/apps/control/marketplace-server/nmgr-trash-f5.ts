import { z } from "zod";
import { DeploymentError } from "./diagnostics";
import type { F5Remote } from "./f5-client";

/** Populate only from a durable Workspace creation receipt, never from a catalog row. */
export type F5BackupTarget = {
  kind: "Guardrail" | "Profile"; id: string; sourceId: string; name: string;
  version?: string | undefined; friendlyId?: string | undefined;
};

function conflict(message: string): never {
  throw new DeploymentError("f5", "f5_cleanup_conflict", message, [], 409);
}

// A missing route, HTML proxy page or 404 on the reverse lookup does not establish removal.
function resourceMissing(error: unknown, project: boolean) {
  if (!(error instanceof DeploymentError) || error.component !== "f5" || error.code !== "f5_http_404" ||
      error.upstream?.httpStatus !== 404 || !error.upstream.contentType?.includes("application/json")) return false;
  const { code, message } = error.upstream;
  return project
    ? /^project_not_found$/i.test(code ?? "") || /^(project not found|unknown project)\.?$/i.test(message ?? "")
    : /^(guardrail|scanner)_not_found$/i.test(code ?? "") || /^((guardrail|scanner) not found|unknown (guardrail|scanner))\.?$/i.test(message ?? "");
}

const projectShape = z.object({
  id: z.uuid(), name: z.string(), friendlyId: z.string(), type: z.literal("app"),
  deploymentStatus: z.literal("draft"), config: z.object({ providers: z.array(z.unknown()).length(0) }),
});
const scannerShape = z.object({
  id: z.uuid(), name: z.string(), vendored: z.literal(false), packageId: z.null().optional(),
  global: z.literal(false).optional(), availability: z.object({ global: z.literal(false), projectIds: z.array(z.string()) }),
  versionMeta: z.object({ id: z.uuid(), published: z.boolean().optional() }),
});
const emptyList = z.array(z.unknown()).length(0);
const noCursor = z.literal("").nullish();
const noReferences = z.union([emptyList, z.object({
  projects: emptyList.optional(), items: emptyList.optional(),
  total: z.literal(0).optional(), count: z.literal(0).optional(), hasMore: z.literal(false).optional(),
  next: noCursor, nextCursor: noCursor, pagination: z.null().optional(),
}).refine(data => data.projects !== undefined || data.items !== undefined)]);

/** Delete one owned project or scanner. Remove the projects before their scanners. */
export async function deleteF5Backup(remote: F5Remote, target: F5BackupTarget, unpublishedOnly = false): Promise<void> {
  const project = target.kind === "Profile";
  if (!remote.sourceId || remote.sourceId !== target.sourceId || !z.uuid().safeParse(target.id).success ||
      !target.name.trim() || (project ? !target.friendlyId?.startsWith("mp-") : !z.uuid().safeParse(target.version).success))
    conflict("Cannot verify this F5 creation receipt. Check the original F5 connection and resource identity.");

  const path = (project ? "/projects/" : "/scanners/") + target.id;
  const missing = Symbol("removed");
  async function read() {
    try { return await remote.request(path); }
    catch (error) {
      if (resourceMissing(error, project)) return missing;
      throw error;
    }
  }

  const data = await read();
  if (data === missing) return; // An earlier cleanup attempt may have already succeeded.
  if (project) {
    const result = projectShape.safeParse(data?.project ?? data);
    if (!result.success || result.data.id !== target.id || result.data.name !== target.name ||
        result.data.friendlyId !== target.friendlyId)
      conflict("Only the original F5 draft project without provider connections can be removed. Review the project in F5.");
  } else {
    const result = scannerShape.safeParse(data?.scanner);
    if (!result.success || result.data.id !== target.id || result.data.name !== target.name ||
        result.data.versionMeta.id !== target.version || (unpublishedOnly && result.data.versionMeta.published !== false))
      conflict("Only the original, private custom F5 Guardrail version can be removed. Check its origin and version in F5.");
    const refs = await remote.request("/ui/scanners/" + target.id + "/projects");
    if (result.data.availability.projectIds.length || !noReferences.safeParse(refs).success)
      conflict("Cannot confirm that this F5 Guardrail has no project references. Review the linked projects in F5.");
  }

  // A successful write response alone is insufficient. Never repeat an uncertain DELETE.
  try { await remote.request(path, "DELETE"); }
  catch (error) {
    if (!resourceMissing(error, project) &&
        !(error instanceof DeploymentError && error.component === "f5" && error.status >= 500)) throw error;
  }
  if (await read() !== missing) conflict("F5 still returns this resource after deletion. The backup has been retained.");
}
