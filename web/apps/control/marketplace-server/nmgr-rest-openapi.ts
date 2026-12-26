import { z } from "zod";
import { profileModeResponseSchema } from "./nmgr-dashboard-mode";
import { restBase, restRoutes } from "./nmgr-rest-contract";
import { responseSchemas } from "./openapi-responses";
import { field, operationIdHeader, requestIdHeader, withFieldDocs } from "./openapi-field-annotations";
import { commandFields, modeActionFields } from "./openapi-workflow-fields";
import { publishedEvaluationExample } from "./openapi-evaluation";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string" }, integer = { type: "integer", minimum: 0 }, bool = { type: "boolean" };
const list = (items: unknown) => ({ type: "array", items });
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const map = (schema: unknown) => ({ type: "object", additionalProperties: schema });
const context = { revision: integer, actor: ref("Actor"), sources: list({ type: "string", enum: ["NeMo", "F5"] }), accessMode: { type: "string", enum: ["local", "demo", "authenticated"] }, sourceErrors: responseSchemas.Workspace.properties.sourceErrors };
const requiredContext = ["revision", "actor", "sources"];
const wrap = (properties: Record<string, unknown>) => obj({ ...context, ...properties }, [...requiredContext, ...Object.keys(properties)]);
const detail = { item: ref("Entity"), job: nullable(ref("Job")), binding: nullable(ref("Binding")), relatedGuardrails: list(ref("Entity")), usedByProfiles: list(ref("ProfileUsage")) };
const paginated = (item: string, extra = {}) => wrap({ items: list(ref(item)), pagination: ref("Pagination"), ...extra });
function schema(input: z.ZodType): any {
  const { $schema, ...value } = z.toJSONSchema(input, { io: "input" });
  return value;
}
const measurement = nullable(integer);
const scanMetrics = obj({ runtimeConnected: bool, traffic: measurement, passed: measurement, blocked: measurement, modified: measurement, errors: measurement });
const policyScans = obj({ scans: integer, avgMs: nullable({ type: "number", minimum: 0 }), errors: measurement, detected: measurement, blocked: measurement });
export const restResponseSchemas = {
  CurrentMarketplaceActor: obj({ actor: ref("Actor"), accessMode: context.accessMode }),
  Pagination: obj({ page: { type: "integer", minimum: 1 }, pageSize: { type: "integer", minimum: 1, maximum: 100 }, total: integer, totalPages: integer }),
  TrashPurge: wrap({ ids: list(text) }),
  ResourceList: paginated("Entity", { jobs: map(ref("Job")), bindings: map(ref("Binding")) }),
  ResourceDetail: wrap(detail),
  ProfileUsage: obj({ id: text, name: text, draftReference: bool, deployedReference: bool }),
  BusinessVersion: obj({ version: { type: "integer", minimum: 1 }, isCurrent: bool, isDeployed: bool }),
  BusinessVersionList: wrap({ items: list(ref("BusinessVersion")) }),
  ResourceMutation: wrap({ ...detail, jobId: nullable(text), jobUrl: nullable(text) }),
  ResourceJob: obj({ ...responseSchemas.Job.properties, id: text, resourceId: text }, [...responseSchemas.Job.required, "id", "resourceId"]),
  ResourceEvaluation: obj({ ...responseSchemas.EvaluationRun.properties, resourceId: text, resourceName: text }, [...responseSchemas.EvaluationRun.required, "resourceId", "resourceName"]),
  JobList: paginated("ResourceJob"), JobDetail: wrap({ item: ref("ResourceJob") }),
  EvaluationList: paginated("ResourceEvaluation"), EvaluationDetail: wrap({ item: ref("ResourceEvaluation") }),
  AuditList: paginated("AuditEntry"),
  ProfileProtectionMode: schema(profileModeResponseSchema),
  ScanMetrics: scanMetrics,
  DashboardSummary: wrap({
    counts: obj({ guardrails: integer, profiles: integer, pendingApprovals: integer, failedJobs: integer }), metrics: ref("ScanMetrics"),
    profiles: map(obj({ critical: measurement, warning: measurement, metrics: ref("ScanMetrics"), policies: map(policyScans) }, ["critical", "warning", "metrics"])),
    issues: list(text),
  }),
  Capability: obj({ available: bool, reason: text }, ["available"]),
  Capabilities: wrap({ capabilities: obj(Object.fromEntries(["configuration", "evaluations", "approvals", "deployments", "audit", "measure", "feedback", "runtimeControl", "runners"].map(name => [name, ref("Capability")])) ) }),
  ImportResult: wrap({ imported: obj({ guardrails: integer, profiles: integer }) }),
};

const queryFields = {
  detailProfile: field("Published Marketplace Profile ID within the selected unit.", "Send while the Profile drawer is open to request policy-level trace summaries."),
  evaluation: field("Stable evaluation submission ID included in the returned jobUrl.", "Poll jobUrl to track this submission even after another evaluation starts."),
  page: field("One-based result page. Defaults to 1.", "List footer. Reset to 1 when the filter or sorting changes."),
  pageSize: field("Maximum rows per page, from 1 to 100. Defaults to 20.", "List footer or integrating UI page size."),
  q: field("Case-insensitive keyword search over fields relevant to this list.", "Search field above Guardrail, Profile, evaluation, job or Trace rows."),
  order: field("Sort direction for the selected or default sort field.", "Table sort direction. The default is descending."),
  sort: field("Resource column used to sort before pagination: updated, id, or name.", "Last Modified, ID or name sort in an API-driven list."),
  status: field("Filter by effectiveStatus using its enum value.", "Status filter. For example Evaluation ready uses TEST READY."),
  kind: field("Restrict the list to Guardrail or Profile.", "Use the active Guardrail or Profile Sign-Off or Deployment page."),
  provider: field("Filter by NeMo or F5. Use pending for requests awaiting Tech configuration.", "Provider filter in an API-driven list."),
  unit: field("Exact control-unit filter within the caller's authorized scope.", "Control Unit filter on resource lists."),
  bu: field("Business unit filter matched against attributes.bu. An entity with bu ALL matches every selected value.", "BSU checkboxes in the Profile Evaluation sidebar."),
  location: field("Location filter. An entity scoped to ALL matches every selected location.", "Location checkboxes in the Profile Evaluation sidebar."),
  agent: field("Agent-type filter matched against attributes.agent. ALL matches every selected value.", "Agent type checkboxes in the Profile Evaluation sidebar."),
  data: field("Data-type filter matched against the display label for attributes.data, including legacy Personal/Financial values.", "Data type checkboxes in the Profile Evaluation sidebar."),
  resourceId: field("Restrict records to one Marketplace Guardrail or Profile ID.", "Resource detail history, evaluation or job panel."),
  version: field("Marketplace business version of the recorded run. Omit for all versions.", "Evaluation Records → Version selector."),
  actor: field("Exact display name recorded for an audit actor.", "Actor filter on the integrating Trace UI."),
  from: field("Inclusive earliest audit timestamp, with time zone offset.", "Start of the date range in an API-driven Trace list."),
  to: field("Inclusive latest audit timestamp, with time zone offset.", "End of the date range in an API-driven Trace list."),
};
const jobStatusFilter = field("Exact job lifecycle state: pending, failed, uncertain or done.", "Job list and backend status filters.");
const common = "Uses the same identity, control-unit scope and NeMo/F5 business service as the compatible workspace/commands APIs. X-Marketplace-Role is demo selection only, not authentication. Ordinary GET requests never import resources. Query parameters are strict: unknown or repeated parameters return 422. X-Request-ID correlates server logs; X-Operation-ID identifies this endpoint.";
const command = " Supply a UUID requestId. Create accepts an omitted or legacy expectedRevision. For existing records, send the revision of the snapshot reviewed by the caller. Retrying the same logical command must reuse the UUID and identical fields. Resource ID and kind come from the URL. Imported NeMo and F5 resources are read-only. 202 means pending/inflight work; follow Location to GET the current job. For manually driven workflows, POST /jobs/{resourceId}/advance performs one step; failed/uncertain jobs require reconcile. Use availableActions for this revision. Evaluations advance automatically. Sign-off and deployment require current evidence from the active evaluator. 200/201 may contain a failed/uncertain job after a local save; always inspect job.status/message. Approval, deployment and job IDs currently identify resources and their current workflow, not immutable historical requests. Changes to other records do not invalidate the reviewed snapshot.";
const draft = { name: "Customer protection", description: "Protect customer information", location: "ALL", mandatory: false, refs: [], attributes: { bu: "ISS", agent: "Customer assistant", data: "Text" }, threshold: 5 };
function exampleFor(action?: string, kind?: string) {
  const envelope = { requestId: "d594d357-2aeb-446b-a116-2e1d8dca4a7b", ...(action === "create" ? {} : { expectedRevision: 0 }) };
  if (["create", "edit", "revise"].includes(action ?? "")) return { ...envelope, draft: { ...draft, ...(kind === "Profile" ? { refs: ["customer-control"] } : {}) } };
  if (action === "purge") return { ...envelope, ids: ["customer-control"], deleteUpstream: true };
  if (action === "return-to-tech") return { ...envelope, reviewRunId: "run-1", reason: "Review output coverage" };
  if (action === "implement") return { ...envelope, config: { scannerType: "keyword", direction: "request", content: "private-key", versionName: "v1", versionDescription: "Initial definition" } };
  if (action === "evaluate") return { ...envelope, ...publishedEvaluationExample };
  if (action === "request" && kind === "Guardrail") return { ...envelope, reviewRunId: "run-1", provider: "F5" };
  return { ...envelope, ...(action === "reject" ? { reason: "Please revise the requirements" } : {}) };
}
export function restOpenApi(commonParameters: unknown[], errors: Record<string, unknown>) {
  const paths: Record<string, Record<string, any>> = {};
  for (const route of restRoutes) {
    const parameters = [...commonParameters];
    if (route.path.includes("{id}")) parameters.push({ name: "id", in: "path", required: true, ...field(
      route.mode === "evaluation" ? "Recorded Marketplace evaluation run ID." : "Marketplace resource ID. For jobs, use the ID of the resource that owns the job.",
      route.mode === "evaluation" ? "Results → selected run." : "Selected record in Guardrail, Profile, Sign-Off, Deployment or job detail.",
    ), schema: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$" } });
    if (route.query) {
      const query = schema(route.query);
      for (const [name, value] of Object.entries(query.properties ?? {})) parameters.push({ name, in: "query", required: false,
        ...(route.mode === "jobs" && name === "status" ? jobStatusFilter : queryFields[name as keyof typeof queryFields]),
        schema: name === "page" || name === "pageSize" ? { type: "integer", minimum: 1, maximum: name === "pageSize" ? 100 : 1_000_000, default: name === "pageSize" ? 20 : 1 } : value,
      });
    }
    const headers = { "X-Request-ID": { ...requestIdHeader, schema: text }, "X-Operation-ID": { ...operationIdHeader, schema: text } };
    const success = (description: string) => ({ description, headers, content: { "application/json": { schema: ref(route.response) } } });
    const operation: Record<string, unknown> = { tags: [route.tag], operationId: route.operationId, summary: route.summary, description: common + (route.mode === "command" ? command : route.mode === "import" ? " Explicit synchronous import; returns after atomic merge. Counts describe available imported resources for this provider in the visible scope, not just newly created rows. F5 reads all Scanner/Project catalog pages and Scanner versions, preserving exact Project references and optional flags; missing values remain absent. Project deploymentStatus is native, not evidence of a published Profile version or runtime protection. Full discovery must succeed before merge. Failure retains the last snapshot. F5 and NeMo discovery use separate endpoints and provider-scoped concurrency; F5 network I/O does not hold the workspace database lock. Provider credentials and raw configuration payloads are not included. No remote resources are created. Routine list reads do not import." : ["job", "jobs"].includes(route.mode) ? " A job ID is the resource ID, representing its current task. Private provider payloads and leases are excluded. Subsequent workflows can replace the current task." : route.mode === "profile-evaluations" ? " Scoped to the caller's authorized control units. Returns non-terminal, non-imported Profiles, including Draft and Sign-off requested rows, so Tech can monitor the full Profile Evaluation queue. Filter with status, unit, bu, location, agent and data before pagination." : ""), security: [{}, { bearerAuth: [] }], parameters,
      responses: { "200": success("Completed request; inspect business/job status"), ...(route.action === "create" ? { "201": success("Resource created; inspect draft synchronization status") } : {}), ...(route.mode === "command" ? { "202": { ...success(route.action === "evaluate" ? "Accepted evaluation; poll Location for its status and result ID." : "Pending operation; explicitly advance or reconcile the job"), headers: { ...headers, Location: { ...field("Relative URL of the current resource job.", "Backend status panel. Poll this URL after an accepted write."), schema: text } } } } : {}), ...errors, default: { description: "Structured dependency failure", headers, content: { "application/json": { schema: ref("ErrorResponse") } } } } };
    if (route.operationId === "purgeTrash") operation.description = common + " Review the trash first. Explicit deleteUpstream=true is required for confirmed creations. Only verified upstream IDs are deleted, in dependency order. A failure retains the backups. Refresh trash before retrying. Use a new ID for a new record with the same name.";
    if (route.operationId === "requestGuardrailApproval") operation.description = common + command + " Select provider and reviewRunId from the current providerCandidates. Submit both for the selected result.";
    if (route.action === "implement") operation.description = common + " Submit config without a provider for automatic routing. Keywords and regex use compatible providers with the same dataset. Policy JSON uses NeMo and prompts use F5. Existing deployed Guardrails keep their provider.";
    if (route.action === "evaluate") {
      operation.description = common + command + " Only Tech can evaluate. Send dataset and evaluation from the active catalog in both Real and Mock. Real service errors do not trigger a fallback. Each provider candidate has a separate task. Poll jobUrl for the returned task and refresh the resource for all completed runs. Review the result before requesting sign-off. " +
        (route.kind === "Profile"
          ? "Profile sign-off requires a complete report for this revision and its bound Guardrail versions. Case mismatches are reviewed during sign-off."
          : "A completed job alone does not assert the report passed.");
    }
    if (route.mode === "job") operation.description += " With the evaluation query from jobUrl, item tracks that specific submission across later runs. Running covers all accepted, unfinished work; completed items include runId.";
    if (route.action === "request-evaluation") operation.description = common + " The original Control Unit User author moves a non-imported NeMo or F5 Profile from DRAFT to TEST READY (Evaluation ready). The Profile must include at least one Guardrail. Tech can then start the evaluation. This step does not submit for sign-off, modify the configuration revision, or create a backend job.";
    if (route.body) operation.requestBody = {
      required: true,
      ...(route.mode === "command" ? { description: route.action === "create" ? "Send a fresh UUID requestId and the draft. Omit draft.id for automatic assignment and read item.id from the response. Reuse the same requestId and body on retry. Creating a different resource with an existing ID returns 409." : "Replace the example expectedRevision with the live top-level revision from the relevant GET response, and generate a UUID for the action." } : {}),
      content: { "application/json": { schema: withFieldDocs(schema(route.body), route.mode === "profile-mode" ? modeActionFields : commandFields), example: route.mode === "profile-mode" ? { action: "propose", requestId: "b83be5e5-bb56-4825-a4e6-97a6debe0f5f", mode: "monitor", expectedGeneration: 3, reason: "Investigate flagged scans" } : route.mode === "import" ? {} : exampleFor(route.action, route.kind) } },
    };
    if (route.mode === "dashboard") operation.description += " Counts use the authorized workspace. Metrics count incoming/outgoing checkpoints in the last ten minutes. Null indicates incomplete coverage. Inspect issues and individual profiles for partial results. An empty, fully observed window returns zero.";
    if (route.mode === "profile-mode") operation.description += " A User proposes against settings.generation and a different User Admin in the same unit approves or rejects its proposalId. Reuse requestId for identical retries. Poll GET for Runner confirmations. Applies to the published NeMo Profile.";
    if (route.operationId === "listGuardrails") operation.description += " Tech (IT Admin) sees resources across control units. User and Approver (User Admin) see their assigned unit. Read /api/nmgr/v1/me for the effective role. Use unit to filter within scope.";
    if (route.mode === "identity") operation.description = "Returns the caller's identity, mapped role and control unit. User Admin is the Control Unit Approver. Authenticated accounts use the NeMo business user Bearer token and server-side role mapping. X-Marketplace-Role applies only when role switching is enabled. This read does not load workflow records or grant approval rights.";
    (paths[restBase + route.path] ??= {})[route.method.toLowerCase()] = operation;
  }
  return paths;
}
