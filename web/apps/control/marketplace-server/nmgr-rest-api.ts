import { canonicalLocation } from "../src/features/nmgr/locations";
import { z } from "zod";
import { StoreError } from "./marketplace-db";
import { diagnosticResponse } from "./diagnostics";
import { matchRestRoute, noQuery } from "./nmgr-rest-contract";
import type { modeCommandSchema } from "./nmgr-dashboard-mode";
import type { NmgrService } from "./nmgr";
import { profilesUsingGuardrail, isTerminalStatus, providerFilterValue, type Entity } from "../src/features/nmgr/model";
import { addRequestMetadata } from "./nmgr-request-context";

type Snapshot = Awaited<ReturnType<NmgrService["snapshot"]>> & { accessMode?: string };
export type DashboardRequest =
  | { kind: "summary"; unit?: string; detailProfile?: string }
  | { kind: "profile-mode"; id: string; command?: z.infer<typeof modeCommandSchema> };
type Legacy = (request: Request, dashboard?: DashboardRequest) => Promise<Response>;
class UpstreamResponse { constructor(readonly response: Response) {} }
const fail = (status: number, message: string): never => { throw new StoreError(status, message); };
const json = (value: unknown, status = 200, headers = {}) => Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
const context = (s: Snapshot) => ({ revision: s.revision, actor: s.actor, sources: s.sources, ...(s.accessMode ? { accessMode: s.accessMode } : {}), ...(s.sourceErrors ? { sourceErrors: s.sourceErrors } : {}) });
const resource = (s: Snapshot, id: string | undefined, kind?: string) => s.state.entities.find(e => e.id === id && (!kind || e.kind === kind)) ?? fail(404, "Resource not found.");
function details(s: Snapshot, e: Entity) {
  return {
    ...context(s), item: e, job: s.jobs[e.id] ?? null, binding: s.bindings[`${e.id}@${e.version}`] ?? null,
    relatedGuardrails: e.kind === "Profile" ? s.state.entities.filter(ref => ref.kind === "Guardrail" && e.refs.includes(ref.id)) : [],
    usedByProfiles: e.kind === "Guardrail" ? profilesUsingGuardrail(s.state, e.id).map(profile => ({
      id: profile.id, name: profile.name, draftReference: profile.refs.includes(e.id),
      deployedReference: profile.deployed !== null && profile.deployedRefs.includes(e.id),
    })) : [],
  };
}

function businessVersions(s: Snapshot, e: Entity) {
  const versions = new Set([e.version, ...e.runs.map(run => run.version)]);
  if (e.deployed !== null) versions.add(e.deployed);
  for (const version of Object.keys(e.revisions ?? {})) versions.add(Number(version));
  const prefix = e.id + "@";
  for (const key of Object.keys(s.bindings)) {
    if (key.startsWith(prefix)) versions.add(Number(key.slice(prefix.length)));
  }
  return [...versions].filter(v => Number.isSafeInteger(v) && v > 0).sort((a, b) => b - a)
    .map(version => ({ version, isCurrent: version === e.version, isDeployed: version === e.deployed }));
}
function paginate<T>(items: T[], query: any) {
  const { page, pageSize } = query;
  return { items: items.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, total: items.length, totalPages: Math.ceil(items.length / pageSize) } };
}
function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
function filterEntities(items: Entity[], query: any) {
  const dataLabel = (value: string) => ({ Personal: "Personal data", Financial: "Financial data", "No Sensitive Data": "No sensitive data" }[value] ?? value);
  const facetMatch = (actual: string, expected: string | undefined) => !expected || actual === expected || actual === "ALL";
  return items.filter(e => (!query.kind || e.kind === query.kind) && (!query.status || (e.effectiveStatus ?? e.status) === query.status) && (!query.provider || (e.evaluationProviders ? e.evaluationProviders.some(p => p === query.provider) : providerFilterValue(e) === query.provider)) && (!query.unit || e.unit === query.unit) &&
      facetMatch(e.attributes.bu, query.bu) && facetMatch(e.location, query.location && canonicalLocation(query.location)) && facetMatch(e.attributes.agent, query.agent) && facetMatch(dataLabel(e.attributes.data), query.data) &&
      (!query.q || `${e.name} ${e.id} ${e.description} ${e.imported?.remoteId ?? ""}`.toLowerCase().includes(query.q.toLowerCase())))
    .sort((a, b) => (compare(String(a[query.sort as "id" | "name" | "updated"]), String(b[query.sort as "id" | "name" | "updated"])) || compare(a.id, b.id)) * (query.order === "asc" ? 1 : -1));
}
async function readBody(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) fail(415, "JSON is required.");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 2_000_000) fail(413, "Request is too large.");
  try { return JSON.parse(raw); } catch { return fail(422, "Invalid JSON."); }
}

export async function nmgrRestApi(request: Request, invoke: Legacy): Promise<Response> {
  let operation = "resourceApi";
  try {
    const url = new URL(request.url), matched = matchRestRoute(url.pathname, request.method);
    if (!matched) fail(404, "Resource API route or method not found.");
    const { route, id } = matched!; operation = route.operationId;
    if (id && !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/.test(id)) fail(422, "Invalid resource identifier.");
    const params: Record<string, string> = Object.create(null);
    const querySchema = route.query ?? noQuery;
    for (const [key, value] of url.searchParams) {
      if (!(querySchema instanceof z.ZodObject) || !Object.hasOwn(querySchema.shape, key)) fail(422, "Unknown query parameter.");
      if (Object.hasOwn(params, key)) fail(422, "Duplicate query parameters are not allowed.");
      params[key] = value;
    }
    const query = querySchema.parse(params) as any;
    if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) fail(422, "from must be earlier than or equal to to.");
    if (route.mode === "identity") return invoke(request);
    const body = route.body ? route.body.parse(await readBody(request)) as any : undefined;
    if (route.mode === "dashboard") return invoke(request, { kind: "summary", ...query });
    if (route.mode === "profile-mode") {
      addRequestMetadata({ resourceId: id!, ...(body ? { commandId: body.requestId } : {}) });
      return invoke(request, { kind: "profile-mode", id: id!, command: body });
    }
    const call = async (path: string, command?: unknown, discover = false) => {
      const headers = new Headers(request.headers);
      headers.delete("content-length"); headers.delete("x-marketplace-import");
      if (discover) headers.set("X-Marketplace-Import", route.operationId === "importF5Resources" ? "f5" : "true");
      if (command !== undefined) headers.set("Content-Type", "application/json");
      const response = await invoke(new Request(new URL(`/api/nmgr/${path}`, url), { method: command !== undefined ? "POST" : "GET", headers, signal: request.signal, ...(command !== undefined ? { body: JSON.stringify(command) } : {}) }));
      if (!response.ok) throw new UpstreamResponse(response);
      return response.json();
    };
    // The existing API owns authentication, control-unit visibility and backend isolation.
    const snapshot: Snapshot = await call("workspace", undefined, route.mode === "import");
    const meta = context(snapshot);
    if (route.mode === "import") {
      const provider = route.operationId === "importF5Resources" ? "F5" : "NeMo";
      const imported = snapshot.state.entities.filter(e => e.provider === provider && e.imported?.available);
      return json({ ...meta, imported: { guardrails: imported.filter(e => e.kind === "Guardrail").length, profiles: imported.filter(e => e.kind === "Profile").length } });
    }
    if (route.mode === "purge") {
      const saved: Snapshot = await call("commands", { ...body, type: "purge" });
      return json({ ...context(saved), ids: body.ids });
    }
    if (route.mode === "command") {
      const target = route.action === "create" ? undefined : resource(snapshot, id, route.kind);
      const envelope = { requestId: body.requestId, expectedRevision: body.expectedRevision };
      // A retry that omitted the ID must resolve to the same business command.
      const resourceId = target?.id ?? body.draft.id ?? `${route.kind === "Guardrail" ? "gr" : "profile"}-${body.requestId.toLowerCase()}`;
      addRequestMetadata({ commandId: body.requestId, resourceId });
      let command: Record<string, unknown>;
      if (["create", "edit", "revise"].includes(route.action!)) command = { ...envelope, type: route.action, draft: { ...body.draft, id: resourceId, kind: route.kind } };
      else if (["advance", "reconcile"].includes(route.action!)) command = { ...body, type: route.action, id: target!.id };
      else if (route.action === "restore") command = { ...body, type: "restore", id: target!.id };
      else if (route.action === "delete") command = { ...body, type: "action", action: snapshot.actor.role === "User Admin" ? "decommission" : "cancel", id: target!.id };
      else if (route.action === "evaluate") command = { ...body, type: "evaluate", id: target!.id };
      else command = { ...body, type: "action", action: route.action, id: target!.id };
      const saved: Snapshot = await call("commands", command);
      const item = resource(saved, resourceId, route.kind), job = saved.jobs[item.id];
      if (job) addRequestMetadata({ jobStatus: job.status, ...(job.traceId ? { operationReference: job.traceId } : {}) });
      const accepted = route.action === "evaluate" && saved.acceptedEvaluation ? saved.evaluationJobs?.[saved.acceptedEvaluation] : undefined;
      const pending = accepted ? accepted.status === "pending" : !!job && (job.status === "pending" || !!job.inflight);
      const status = pending ? 202 : route.action === "create" ? 201 : 200;
      const jobUrl = job || accepted ? `/api/nmgr/v1/jobs/${item.id}${accepted ? `?evaluation=${accepted.id}` : ""}` : null;
      return json({ ...details(saved, item), ...(accepted ? { job: accepted } : {}), jobId: job || accepted ? item.id : null, jobUrl }, status, jobUrl && pending ? { Location: jobUrl } : {});
    }
    if (route.mode === "observe") { const e = resource(snapshot, id, route.kind); return json(await call(`workspace?resource=${encodeURIComponent(e.id)}`)); }
    if (route.mode === "versions") return json({ ...meta, items: businessVersions(snapshot, resource(snapshot, id, route.kind)) });
    if (route.mode === "detail") return json(details(snapshot, resource(snapshot, id, route.kind)));
    if (["trash", "entities", "candidates", "approvals", "deployments", "profile-evaluations"].includes(route.mode)) {
      let entities = snapshot.state.entities.filter(e => !route.kind || e.kind === route.kind);
      if (route.mode === "trash") entities = entities.filter(e => !e.imported && isTerminalStatus(e.status));
      else if (!query.status) entities = entities.filter(e => !isTerminalStatus(e.status));
      if (route.mode === "candidates") entities = entities.filter(e => ["TEST READY", "TEST PASSED", "TEST FAILED"].includes(e.status));
      if (route.mode === "profile-evaluations") {
        if (!["User Admin", "IT Admin"].includes(snapshot.actor.role)) fail(403, "Only Tech or an Approver can open Profile Evaluation.");
        entities = entities.filter(e => !e.imported && !isTerminalStatus(e.status));
      }
      if (route.mode === "approvals") entities = entities.filter(e => e.status === "SIGNOFF REQUESTED");
      if (route.mode === "deployments") entities = entities.filter(e => e.status === "SIGNED OFF" || e.deployed !== null);
      const result = paginate(filterEntities(entities, query), query), ids = new Set(result.items.map(e => e.id));
      return json({ ...meta, ...result, jobs: Object.fromEntries(Object.entries(snapshot.jobs).filter(([key]) => ids.has(key))), bindings: Object.fromEntries(Object.entries(snapshot.bindings).filter(([key]) => ids.has(key.split("@")[0]!))) });
    }
    if (route.mode === "jobs" || route.mode === "job") {
      if (route.mode === "job" && query.evaluation) {
        const item = snapshot.evaluationJobs?.[query.evaluation];
        if (!item || item.resourceId !== id) return fail(404, "Evaluation job not found for this resource.");
        return json({ ...meta, item });
      }
      const jobs = Object.entries(snapshot.jobs).map(([resourceId, job]) => ({ id: resourceId, resourceId, ...job }));
      if (route.mode === "job") return json({ ...meta, item: jobs.find(job => job.id === id) ?? fail(404, "Job not found.") });
      const filtered = jobs.filter(job => (!query.status || job.status === query.status) && (!query.resourceId || job.resourceId === query.resourceId) && (!query.q || `${job.id} ${job.phase}`.toLowerCase().includes(query.q.toLowerCase())))
        .sort((a, b) => (compare(a.started, b.started) || compare(a.id, b.id)) * (query.order === "asc" ? 1 : -1));
      return json({ ...meta, ...paginate(filtered, query) });
    }
    if (route.mode === "evaluations" || route.mode === "evaluation") {
      const runs = snapshot.state.entities.flatMap(e => e.runs.map(run => ({ ...run, resourceId: e.id, resourceName: e.name })));
      if (route.mode === "evaluation") return json({ ...meta, item: runs.find(run => run.id === id) ?? fail(404, "Evaluation not found.") });
      const filtered = runs.filter(run => (!query.version || run.version === query.version) && (!query.resourceId || run.resourceId === query.resourceId) && (!query.q || `${run.resourceName} ${run.dataset}`.toLowerCase().includes(query.q.toLowerCase())))
        .sort((a, b) => (compare(a.start, b.start) || compare(a.id, b.id)) * (query.order === "asc" ? 1 : -1));
      return json({ ...meta, ...paginate(filtered, query) });
    }
    if (route.mode === "audit") {
      const rows = snapshot.state.audit.filter(a => (!query.resourceId || a.entity === query.resourceId) && (!query.actor || a.actor === query.actor) && (!query.q || `${a.action} ${a.entity} ${a.actor}`.toLowerCase().includes(query.q.toLowerCase())) && (!query.from || Date.parse(a.time) >= Date.parse(query.from)) && (!query.to || Date.parse(a.time) <= Date.parse(query.to)))
        .sort((a, b) => (compare(a.time, b.time) || compare(a.id, b.id)) * (query.order === "asc" ? 1 : -1));
      return json({ ...meta, ...paginate(rows, query) });
    }
    return json({ ...meta, capabilities: { configuration: { available: true }, evaluations: { available: true }, approvals: { available: true }, deployments: { available: true }, audit: { available: true, reason: "Configuration workflow only" }, measure: { available: false, reason: "The standalone Measure page is unavailable. Dashboard scan summaries are available." }, feedback: { available: false, reason: "Live feedback and closure storage are not connected" }, runtimeControl: { available: true, reason: "Published, bound NeMo Profiles support reviewed enforce, monitor and bypass changes. Per-policy and F5 controls are unavailable." }, runners: { available: false, reason: "Runner monitoring is not connected" } } });
  } catch (error) {
    if (error instanceof UpstreamResponse) return error.response;
    if (error instanceof z.ZodError) {
      const fields = error.issues.map(issue => issue.path.join(".") || "request");
      const hint = fields.includes("draft.id")
        ? "Omit draft.id for automatic assignment, or use 3-64 characters starting with a lowercase letter and containing only lowercase letters, digits and hyphens."
        : "Check the endpoint schema.";
      return diagnosticResponse(new StoreError(422, `Invalid fields: ${fields.join(", ")}. ${hint}`), "workspace", operation, "Resource API request failed.");
    }
    return diagnosticResponse(error, "workspace", operation, "Resource API request failed.");
  }
}
