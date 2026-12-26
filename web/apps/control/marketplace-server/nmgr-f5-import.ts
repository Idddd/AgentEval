import { suppressedImports } from "./nmgr-trash";
import { f5ProfileDeployed } from "../src/features/nmgr/status-label";
import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeAttributes, normalizeLocation } from "../src/features/nmgr/locations";
import type { Entity, F5CatalogInfo } from "../src/features/nmgr/model";
import { isTerminalStatus } from "../src/features/nmgr/model";
import { DeploymentError } from "./diagnostics";
import type { F5Remote } from "./f5-client";
import { logF5 } from "./f5-trace";
import type { NmgrActor, NmgrBinding, NmgrDocument } from "./nmgr";

const id = z.string().min(1).max(512);
const row = z.object({ id, name: z.string().optional(), deploymentStatus: z.string().optional() }).loose();
const version = z.object({ id, name: z.string(), published: z.boolean(), description: z.string().optional(), createdAt: z.string().optional(), direction: z.string().optional() });
const scanner = z.object({ id, name: z.string(), description: z.string().optional(), direction: z.string().optional(),
  packageId: z.string().nullable().optional(), config: z.object({ type: z.string().optional() }).nullable().optional(), versionMeta: version });
const scannerRef = z.object({ id, version: id.optional(), direction: z.string().optional(), enabled: z.boolean().optional(), blocking: z.boolean().optional(), mode: z.string().optional(), force: z.boolean().optional() });
const project = z.object({ id, name: z.string().trim().min(1).optional(), description: z.string().optional(),
  updatedAt: z.string().optional(), deploymentStatus: z.string().optional(),
  config: z.object({ scanners: z.array(scannerRef).default([]), packages: z.array(z.object({ id, version: id.optional(), enabled: z.boolean().optional() })).default([]) }) });
const packageSummary = z.object({
  id, name: z.string(), direction: z.string().optional(),
  scannerIds: z.array(id).default([]),
  scannerCounts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  source: z.object({ type: z.string() }).optional(),
  vendored: z.union([z.boolean(), z.array(z.string())]).optional(),
});
const packageDetail = z.object({ package: packageSummary, scanners: z.array(scanner) });
const projectInventory = z.object({ scanners: z.record(id, z.unknown()) });
const rollout = z.object({ accepted: z.record(id, id).default({}) });
type Resource = { kind: Entity["kind"]; id: string; name: string; description: string; info: F5CatalogInfo; binding: NmgrBinding; bindable: boolean };
const invalid = (endpoint: string, reason: string) => {
  const path = endpoint.split("?")[0]!;
  const error = new DeploymentError("f5", "f5_catalog_invalid", `F5 import failed at GET ${path}: ${reason}. Existing records were retained.`, undefined, 502);
  error.responseValidation = { phase: "catalog-import", endpoint: path, runStatus: "not-applicable", issueCount: 1, issues: [{ path: "catalog", expected: reason, received: "inconsistent response" }] };
  return error;
};
function parse<T>(schema: z.ZodType<T>, value: unknown, endpoint: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Schema-owned paths and codes only. Never include upstream values, provider credentials or full payloads.
  const issues = result.error.issues.slice(0, 8).map(issue => ({ path: issue.path.join("."), expected: "expected" in issue ? String(issue.expected) : issue.code, received: "invalid or missing" }));
  const error = invalid(endpoint, issues.map(issue => `${issue.path}: expected ${issue.expected}`).join("; "));
  error.responseValidation = { phase: "catalog-import", endpoint: endpoint.split("?")[0]!, runStatus: "not-applicable", issueCount: result.error.issues.length, issues };
  throw error;
}
async function read(remote: F5Remote, endpoint: string) {
  try { return await remote.request(endpoint); }
  catch (error) {
    if (error instanceof DeploymentError) {
      error.message = `F5 import GET ${endpoint.split("?")[0]}: ${error.message} Existing records were retained.`;
      throw error;
    }
    throw new DeploymentError("f5", "f5_import_failed", `F5 import GET ${endpoint.split("?")[0]} failed. Existing records were retained. Check network, permissions and backend compatibility.`, undefined, 502, error);
  }
}
async function catalog(remote: F5Remote, collection: "scanners" | "projects" | "scanner-packages", vendorProject?: string) {
  const key = collection === "scanner-packages" ? "packages" : collection;
  const schema = z.object({ projectScanners: projectInventory.optional(), scanners: z.array(row).optional(), projects: z.array(row).optional(),
    packages: z.array(row).optional(), items: z.array(row).optional(),
    packagedScanners: z.record(id, row).optional(), rollouts: rollout.optional(), next: z.string().nullable().optional(), nextCursor: z.string().nullable().optional() });
  const results: Array<{ item: z.infer<typeof row>; accepted: Record<string, string>; fromItems: boolean }> = [];
  const ids = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const base = vendorProject === undefined ? `/${collection}?limit=100`
      : `/ui/scanners?addedToProjectId=${encodeURIComponent(vendorProject)}&source=vendor&vendor=true&includePackagedScanners=true&limit=100`;
    const endpoint = `${base}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const value = parse(schema, await read(remote, endpoint), endpoint);
    const named = value[key];
    let items = named ?? value.items;
    if (!items && collection === "scanners" && value.projectScanners) {
      items = Object.entries(value.projectScanners.scanners).map(([key, raw]) => {
        const member = parse(row, raw, endpoint);
        if (member.id !== key) throw invalid(endpoint, "Scanner map identity mismatch");
        return member;
      });
    }
    if (!items) throw invalid(endpoint, `expected ${key} or items array`);
    for (const item of items) {
      if (ids.has(item.id)) throw invalid(endpoint, "duplicate resource across catalog pages");
      ids.add(item.id); results.push({ item: value.packagedScanners && Array.isArray(item.scannerIds) ? { ...item, packagedScanners: value.packagedScanners } : item, accepted: value.rollouts?.accepted ?? {}, fromItems: !named });
    }
    logF5("f5_import_page", { collection, page: page + 1, count: items.length, sourceId: remote.sourceId });
    if (value.next && value.nextCursor && value.next !== value.nextCursor) throw invalid(endpoint, "conflicting pagination cursors");
    const next = value.next ?? value.nextCursor;
    if (!next) return results;
    if (cursors.has(next)) throw invalid(endpoint, "pagination cursor repeated");
    cursors.add(next); cursor = next;
  }
  throw invalid(`/${collection}`, "pagination safety limit exceeded");
}
export async function discoverF5(remote: F5Remote): Promise<Resource[]> {
  const [scanners, projects, packages] = await Promise.all([
    catalog(remote, "scanners"), catalog(remote, "projects"), catalog(remote, "scanner-packages"),
  ]);
  const vendorRows: typeof scanners = [];
  const vendorProjects = new Set<string>();
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(4, projects.length) }, async () => {
    while (index < projects.length) {
      const projectId = projects[index++]!.item.id;
      try {
        const rows = await catalog(remote, "scanners", projectId);
        if (rows.length) vendorProjects.add(projectId);
        vendorRows.push(...rows);
      } catch (error) {
        if (!(error instanceof DeploymentError) || !["f5_http_403", "f5_http_404"].includes(error.code)) throw error;
        logF5("f5_vendor_catalog_unavailable", { sourceId: remote.sourceId, code: error.code });
        break;
      }
    }
  }));
  for (const entry of [...scanners, ...vendorRows]) {
    if (!Array.isArray(entry.item.scannerIds)) continue;
    const existing = packages.find(p => p.item.id === entry.item.id);
    if (!existing) packages.push(entry);
    else {
      existing.item = { ...existing.item, ...entry.item,
        scannerIds: [...new Set([...(Array.isArray(existing.item.scannerIds) ? existing.item.scannerIds : []), ...entry.item.scannerIds])],
        packagedScanners: { ...(existing.item.packagedScanners ?? {}), ...(entry.item.packagedScanners ?? {}) } };
      existing.accepted = { ...entry.accepted, ...existing.accepted };
    }
  }
  const packageDetails = await Promise.all(packages.map(async ({ item, accepted, fromItems }) => {
    // The F5 catalog API includes package descriptors and accepted versions in its list response.
    if ((fromItems || item.name) && Array.isArray(item.scannerIds) && item.scannerIds.length) {
      return { package: parse(packageSummary, item, "/scanner-packages"), scanners: item.scannerIds.flatMap(memberId => {
        const member = scanner.safeParse((item.packagedScanners as Record<string, unknown> | undefined)?.[memberId]);
        return member.success && member.data.id === memberId ? [member.data] : [];
      }), accepted };
    }
    const endpoint = `/scanner-packages/${encodeURIComponent(item.id)}`;
    const detail = parse(packageDetail, await read(remote, endpoint), endpoint);
    if (detail.package.id !== item.id) throw invalid(endpoint, "Scanner package identity mismatch");
    return { ...detail, accepted };
  }));
  const packageMembers = new Set<string>();
  for (const detail of packageDetails) {
    for (const member of detail.scanners) packageMembers.add(member.id);
    for (const member of detail.package.scannerIds) packageMembers.add(member);
  }
  const tasks = [
    ...scanners.filter(({ item }) => !packages.some(pkg => pkg.item.id === item.id) && !packageMembers.has(item.id)).map(({ item }) => ({ ...item, kind: "Guardrail" as const })),
    ...scanners.filter(({ item }) => packageMembers.has(item.id)).map(({ item }) => ({ ...item, kind: "PackageMember" as const })),
    ...projects.map(({ item }) => ({ ...item, kind: "Profile" as const })),
  ];
  const inventories: Array<Record<string, unknown> | undefined> = [];
  const namedMembers = new Map<string, z.infer<typeof scanner>>();
  const result: Resource[] = []; let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++, task = tasks[index]!, endpoint = `/${task.kind === "Profile" ? "projects" : "scanners"}/${encodeURIComponent(task.id)}`;
      if (task.kind === "PackageMember") {
        if (packageDetails.some(detail => detail.scanners.some(member => member.id === task.id))) continue;
        const listed = scanner.safeParse(task);
        if (listed.success) {
          namedMembers.set(task.id, listed.data);
          continue;
        }
        try {
          const payload = await remote.request(endpoint);
          const member = scanner.safeParse(payload?.scanner);
          if (member.success && member.data.id === task.id) namedMembers.set(task.id, member.data);
        } catch (error) {
          // Package membership and accepted versions come from the package catalog.
          // A Scanner detail lookup can be restricted independently of the catalog.
          if (!(error instanceof DeploymentError) || !["f5_http_403", "f5_http_404"].includes(error.code)) throw error;
        }
      } else if (task.kind === "Guardrail") {
        const detail = parse(z.object({ scanner }), await read(remote, endpoint), endpoint).scanner;
        if (detail.id !== task.id) throw invalid(endpoint, "Scanner identity mismatch");
        const versionsPath = `${endpoint}/versions`;
        const versions = parse(z.object({ versions: z.array(version) }), await read(remote, versionsPath), versionsPath).versions;
        const current = versions.find(v => v.id === detail.versionMeta.id);
        if (new Set(versions.map(v => v.id)).size !== versions.length || !current || current.published !== detail.versionMeta.published || current.name !== detail.versionMeta.name) throw invalid(versionsPath, "current Scanner version missing, duplicated or changed during discovery");
        const bindable = !detail.packageId && current.published && z.uuid().safeParse(current.id).success && z.uuid().safeParse(detail.id).success && ["request", "response", "both"].includes(detail.direction ?? "");
        result[index] = { kind: task.kind, id: detail.id, name: detail.name, description: detail.description ?? current.description ?? "—", bindable,
          info: { currentVersionId: current.id, ...(detail.direction !== undefined ? { direction: detail.direction } : {}),
            ...(detail.config?.type !== undefined ? { configType: detail.config.type } : {}),
            ...(detail.packageId ? { packageId: detail.packageId } : {}),
            versions, scannerBindings: [], packageBindings: [] },
          binding: { f5: { sourceId: remote.sourceId, scannerId: detail.id, scannerName: detail.name, versionId: current.id }, released: current.published } };
      } else {
        const payload = await read(remote, endpoint);
        const wrapper = parse(z.object({ project: project.optional(), projectScanners: projectInventory.optional() }).loose(), payload, endpoint);
        const detail = wrapper.project ?? parse(project, payload, endpoint);
        if (detail.id !== task.id) throw invalid(endpoint, "Project identity mismatch");
        if (typeof task.deploymentStatus === "string" && task.deploymentStatus !== detail.deploymentStatus)
          delete detail.deploymentStatus;
        const candidates = [detail.name, task.name?.trim()].filter(value => value && value !== detail.id);
        const name = candidates.find(value => value && !/^mp-[0-9a-f-]{36}$/i.test(value)) ?? candidates[0];
        if (!name) throw invalid(endpoint, "Project name missing");
        inventories[index] = wrapper.projectScanners?.scanners;
        if (vendorProjects.has(task.id)) {
          const path = endpoint + "/scanners";
          try {
            const schema = z.object({ projectScanners: projectInventory.extend({
              configs: z.record(id, scannerRef).optional(),
            }) });
            const data = parse(schema, await read(remote, path), path).projectScanners;
            inventories[index] = { ...inventories[index], ...data.scanners };
            if (data.configs) {
              const active = Object.entries(data.configs).map(([key, config]) => {
                if (config.id !== key) throw invalid(path, "Project scanner identity mismatch");
                return config;
              });
              detail.config.scanners = [...active, ...detail.config.scanners.filter(r => r.enabled === false && !data.configs?.[r.id])];
            }
          } catch (error) {
            if (!(error instanceof DeploymentError) || !["f5_http_403", "f5_http_404"].includes(error.code)) throw error;
          }
        }
        result[index] = { kind: task.kind, id: detail.id, name, description: detail.description ?? "—", bindable: false,
          info: { ...(detail.deploymentStatus !== undefined ? { deploymentStatus: detail.deploymentStatus } : {}),
            ...(detail.updatedAt && Number.isFinite(Date.parse(detail.updatedAt)) ? { modifiedAt: detail.updatedAt } : {}),
            versions: [], scannerBindings: detail.config.scanners, packageBindings: detail.config.packages },
          binding: { f5: { sourceId: remote.sourceId, projectId: detail.id, projectPurpose: "EXTERNAL" }, released: false } };
      }
    }
  }));
  const resources = result.filter(Boolean);
  for (const detail of packageDetails) {
    const missing = detail.package.scannerIds.filter(id => !detail.scanners.some(m => m.id === id)
      && !namedMembers.has(id) && !inventories.some(map => scanner.safeParse(map?.[id]).success));
    if (!missing.length) continue;
    const endpoint = `/scanner-packages/${encodeURIComponent(detail.package.id)}`;
    try {
      const extra = parse(packageDetail, await read(remote, endpoint), endpoint);
      if (extra.package.id !== detail.package.id) throw invalid(endpoint, "Package identity mismatch");
      detail.scanners.push(...extra.scanners.filter(member => missing.includes(member.id)));
    } catch (error) {
      if (!(error instanceof DeploymentError) || !["f5_http_403", "f5_http_404"].includes(error.code)) throw error;
    }
  }
  packageDetails.forEach(detail => {
    const pkg = detail.package;
    const memberIds = [...new Set([...pkg.scannerIds, ...detail.scanners.map(member => member.id)])];
    for (const memberId of memberIds) {
      const membersFromProjects = inventories.flatMap(inventory => {
        const parsed = scanner.safeParse(inventory?.[memberId]);
        return parsed.success && parsed.data.id === memberId && parsed.data.packageId === pkg.id ? [parsed.data] : [];
      });
      const accepted = detail.accepted[memberId];
      const member = detail.scanners.find(scanner => scanner.id === memberId)
        ?? membersFromProjects.find(scanner => scanner.versionMeta.name === accepted)
        ?? membersFromProjects[0]
        ?? namedMembers.get(memberId);
      if (!member) {
        logF5("f5_package_member_unresolved", { sourceId: remote.sourceId, count: 1 });
        continue;
      }
      if (member.packageId && member.packageId !== pkg.id || resources.some(r => r.kind === "Guardrail" && r.id === memberId))
        throw invalid("/scanner-packages", "Ambiguous Guardrail membership");
      const current = member.versionMeta;
      const bindable = !!(remote.localPackageMock || remote.projectRuleSelection) && current.published && current.name === accepted &&
        member.direction === "request" && z.uuid().safeParse(current.id).success && z.uuid().safeParse(memberId).success;
      resources.push({
        kind: "Guardrail", id: memberId, name: member.name, description: member.description ?? current.description ?? "—", bindable,
        info: { packageId: pkg.id, currentVersionId: current.id,
          ...(member.direction ? { direction: member.direction } : {}),
          ...(member.config?.type ? { configType: member.config.type } : {}),
          versions: [current, ...membersFromProjects.filter((m, i, all) => m.versionMeta.id !== current.id &&
            all.findIndex(other => other.versionMeta.id === m.versionMeta.id) === i).map(m => m.versionMeta)], scannerBindings: [], packageBindings: [] },
        binding: { f5: { sourceId: remote.sourceId, packageId: pkg.id, scannerId: memberId,
          scannerName: member.name, versionId: current.id }, released: current.published },
      });
    }
  });
  return resources;
}

/** Provider-scoped optimistic concurrency: an F5 network wait must not block a NeMo write. */
export function catalogFingerprint(doc: NmgrDocument, provider: "F5" | "NeMo") {
  const entities = doc.state.entities.filter(e => (e.provider ?? "NeMo") === provider), ids = new Set(entities.map(e => e.id));
  return createHash("sha256").update(JSON.stringify({ entities, generation: doc.catalogRevisions?.[provider] ?? 0,
    bindings: Object.entries(doc.bindings).filter(([key]) => ids.has(key.split("@")[0]!)), jobs: Object.entries(doc.jobs).filter(([key]) => ids.has(key)) })).digest("hex");
}
export function mergeF5(doc: NmgrDocument, actor: NmgrActor, sourceId: string, resources: Resource[]) {
  // F5 assigns IDs on creation. A concurrent refresh can see a new Scanner
  // or Project before its ID is saved, even when NeMo is the primary provider.
  // Reuse the normal import retry instead of guessing ownership by name.
  const creating = (phase?: string) => phase === "f5-scanner-create" || phase === "f5-project-create";
  const now = Date.now();
  const activeCreation = Object.values(doc.providerReviews ?? {}).some(review =>
    review.candidates?.some(c => c.provider === "F5" && c.source === sourceId &&
      (c.lease?.until ?? 0) > now && creating(c.job.phase))) ||
    doc.state.entities.some(e => {
      const job = doc.jobs[e.id];
      return e.sourceInstanceId === sourceId && job?.inflight && (job.leaseUntil ?? 0) > now && creating(job.phase);
    });
  if (activeCreation) throw new DeploymentError("f5", "f5_import_conflict",
    "F5 is creating a resource. Refresh again after creation completes.", undefined, 409);
  const timestamp = new Date().toISOString(), seen = new Set<string>();
  const find = (kind: Entity["kind"], remoteId: string) => doc.state.entities.find(e => e.kind === kind && e.provider === "F5" && (!e.imported || e.unit === actor.unit) &&
    Object.entries(doc.bindings).some(([key, b]) => key.startsWith(`${e.id}@`) && b.f5?.sourceId === sourceId &&
      (kind === "Guardrail" ? b.f5.scannerId === remoteId : b.f5.projectId === remoteId)));
  const suppressed = suppressedImports(doc);
  for (const resource of resources) {
    if (suppressed.has(sourceId + ":" + resource.kind + ":" + resource.id)) continue;
    const existing = find(resource.kind, resource.id);
    if (existing && (!existing.imported || isTerminalStatus(existing.status))) continue;
    const localId = existing?.id ?? `f5-${createHash("sha256").update(`${sourceId}:${actor.unit}:${resource.kind}:${resource.id}`).digest("hex").slice(0, 24)}`;
    seen.add(localId);
    if (resource.kind === "Profile" && existing?.imported?.available &&
        !["live", "draft"].includes(resource.info.deploymentStatus?.trim().toLowerCase() ?? "")) {
      // Neither missing status nor disagreeing reads prove a state change.
      // Keep the last confirmed record, including its original check time.
      continue;
    }
    const released = resource.kind === "Profile" ? f5ProfileDeployed(resource.info)
      : !resource.info.package && !!resource.binding.released;
    const entity: Entity = { id: localId, kind: resource.kind, name: resource.name, description: resource.description, provider: "F5", sourceInstanceId: sourceId, unit: actor.unit,
      location: normalizeLocation(existing?.location), custodian: "—", approver: "—", mandatory: false, status: released ? "DEPLOYED" : "DRAFT", version: 1, deployed: released ? 1 : null,
      updated: timestamp, policies: [], refs: [], deployedRefs: [], attributes: normalizeAttributes(existing?.attributes), runs: [], mode: "Normal", threshold: 0,
      imported: { remoteId: resource.id, available: true, ...(released && resource.kind === "Guardrail" ? { publishedVersion: resource.info.currentVersionId! } : {}), bindable: resource.bindable, checkedAt: timestamp, policyBindings: [], f5: resource.info } };
    if (existing) Object.assign(existing, entity); else doc.state.entities.push(entity);
    doc.bindings[`${localId}@1`] = { ...resource.binding, released };
  }
  for (const entity of doc.state.entities.filter(e => e.imported && !isTerminalStatus(e.status) && e.provider === "F5" && e.sourceInstanceId === sourceId && e.unit === actor.unit)) {
    if (!seen.has(entity.id)) {
      entity.imported!.available = false; entity.imported!.bindable = false; entity.imported!.checkedAt = timestamp; entity.deployed = null; entity.status = "DRAFT";
      const binding = doc.bindings[`${entity.id}@1`]; if (binding) binding.released = false;
    }
  }
  for (const entity of doc.state.entities.filter(e => seen.has(e.id) && e.kind === "Profile")) {
    // Show unknown references, but only explicitly enabled rules may be carried into a draft.
    const refs = new Set<string>(), enabled = new Set<string>();
    for (const ref of entity.imported!.f5!.scannerBindings) {
      if (ref.enabled === false) continue;
      const target = find("Guardrail", ref.id);
      if (!target || target.unit !== actor.unit || isTerminalStatus(target.status) || target.imported?.available === false) continue;
      refs.add(target.id);
      if (ref.enabled === true) enabled.add(target.id);
    }
    entity.refs = [...refs];
    entity.deployedRefs = entity.deployed === null ? [] : [...enabled];
  }
}
