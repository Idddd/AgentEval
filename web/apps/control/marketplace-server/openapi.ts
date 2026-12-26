import { z } from "zod";
import { responseSchemas } from "./openapi-responses";
import { pageCoverage, pageCoverageMarkdown } from "./api-page-coverage";
import { commandSchema, connectionTestSchema, evaluationSampleSchema } from "./nmgr-contract";
import { connectionSettingsSchema, evaluationModeSchema } from "./nmgr-connection-config";
import { restOpenApi, restResponseSchemas } from "./nmgr-rest-openapi";
import { browserOriginsPath, browserOriginsSchema, browserOriginsStatusSchema } from "./nmgr-browser-origins";
import { connectionBackupPath, connectionBackupSchema } from "./nmgr-connection-store";
import { field, requestIdHeader, withFieldDocs, type FieldDocs } from "./openapi-field-annotations";
import { workflowFields } from "./openapi-workflow-fields";
import { connectionFields, evaluationTlsField, evaluationUrlField } from "./openapi-connection-fields";
import { evaluationScanOpenApi, independentEvaluationOpenApi, independentEvaluationSchemas, publishedEvaluationExample, scanRequestDocs, scanResponseSchemas } from "./openapi-evaluation";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: "string" };
const object = { type: "object", additionalProperties: true };
const json = (schema: unknown) => ({ "application/json": { schema } });
const inputSchema = (schema: z.ZodType) => {
  const { $schema, ...value } = z.toJSONSchema(schema, { io: "input" });
  return value;
};
const role = { name: "X-Marketplace-Role", in: "header", required: false, ...field("When role switching is enabled, send IT Admin for Tech actions. Authenticated accounts use the server's role mapping.", "Workbench selector. Map displayed roles to User, User Admin, or IT Admin."), schema: { type: "string", enum: ["User", "User Admin", "IT Admin"], default: "User" } };
const revision = { name: "X-Marketplace-Connection", in: "header", required: false, ...field("Use connectionRevision returned by GET /api/nmgr/connection. A stale value returns 409 before sending work to a changed backend.", "V3 connection state. Keep this value with requests prepared against the active connection."), schema: string };
const errorResponses = Object.fromEntries([400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 500, 502, 503, 504].map(status => [status, {
  description: status === 409
    ? "Conflict. For workspace_revision_changed, the command was rejected before writing. Keep form values, reload the list or detail, review the latest state and submit using its top-level revision as expectedRevision. For an uncertain provider operation, inspect the job and reconcile before retrying."
    : "Structured failure; correlate error.requestId with server logs.",
  headers: { "X-Request-ID": { ...requestIdHeader, schema: string } }, content: json(ref("ErrorResponse")),
}]));
const responses = (schema: unknown, description = "Success") => ({ "200": { description, content: json(schema) }, ...errorResponses, default: { description: "Other dependency failure; error details remain structured.", content: json(ref("ErrorResponse")) } });

const draft = { id: "customer-data", kind: "Guardrail", name: "Customer data protection", description: "Block configured sensitive terms", location: "Gateway", mandatory: false, refs: [], attributes: { bu: "ISS", agent: "Customer assistant", data: "Text" }, threshold: 20 };
const config = { scannerType: "keyword", direction: "both", content: "private-key", versionName: "v1", versionDescription: "Initial version" };
const envelope = { requestId: "c119f72b-9acb-43bf-93d2-88a4a177286c", expectedRevision: 0 };
const example = (summary: string, value: { type: string } & Record<string, unknown>) => ({ summary, value: { ...(value.type === "create" ? { requestId: envelope.requestId } : envelope), ...value } });
export const commandExamples = {
  create: example("User creates a requirement and reviews providers after evaluation", { type: "create", draft }),
  edit: example("User: update own draft", { type: "edit", draft }),
  revise: example("User: create the next business revision", { type: "revise", draft }),
  implementNeMo: example("IT Admin: implement using a NeMo Policy", { type: "action", id: draft.id, action: "implement", config }),
  implementF5: example("IT Admin: implement using an F5 Scanner", { type: "action", id: draft.id, action: "implement", provider: "F5", config }),
  evaluate: example("IT Admin: evaluate a published dataset", { type: "evaluate", id: draft.id, ...publishedEvaluationExample }),
  request: example("User: request sign-off for the selected result", { type: "action", id: draft.id, action: "request", provider: "F5", reviewRunId: "run-1" }),
  approve: example("User Admin: approve independently of author", { type: "action", id: draft.id, action: "approve" }),
  reject: example("User Admin: reject with reason", { type: "action", id: draft.id, action: "reject", reason: "Revise the policy" }),
  deploy: example("IT Admin: queue release of signed-off, tested revision", { type: "action", id: draft.id, action: "deploy" }),
  cancel: example("User: cancel an unsigned request", { type: "action", id: draft.id, action: "cancel", reason: "No longer needed" }),
  decommission: example("User Admin: decommission a signed-off or deployed record", { type: "action", id: draft.id, action: "decommission", reason: "Retired" }),
  advance: example("Initiating Tech/authorized author: advance one pending job step", { type: "advance", id: draft.id }),
  reconcile: example("Recover a failed/uncertain operation before retrying", { type: "reconcile", id: draft.id }),
  createProfile: example("User: compose existing same-provider Guardrails", { type: "create", draft: { ...draft, id: "customer-profile", kind: "Profile", name: "Customer profile", refs: [draft.id] } }),
};

export function createOpenApi() {
  const connection = inputSchema(connectionSettingsSchema) as any;
  for (const key of ["nemoUrl", "nemoToken", "databaseUrl", "workspaceId", "caPem", "f5Url", "f5Token", "f5AdminIds", "evaluationUrl"])
    connection.properties[key] = { ...connection.properties[key], writeOnly: true };
  const componentSchemas = {
    EvaluationModeRequest: inputSchema(evaluationModeSchema),
    EvaluationScanRequest: inputSchema(evaluationSampleSchema),
    Command: inputSchema(commandSchema), ConnectionSettings: connection, BrowserOrigins: inputSchema(browserOriginsSchema),
    BrowserOriginsStatus: inputSchema(browserOriginsStatusSchema),
    ConnectionBackup: inputSchema(connectionBackupSchema),
    ConnectionTest: { ...inputSchema(connectionTestSchema), properties: { target: { type: "string", enum: ["nemoUrl", "nemoToken", "databaseUrl", "f5Url", "f5Token", "evaluationUrl"] }, settings: ref("ConnectionSettings") } },
    ...responseSchemas,
    ...restResponseSchemas,
  };
  const fieldDocs: Record<string, FieldDocs> = { ...workflowFields, ...connectionFields, EvaluationScanRequest: scanRequestDocs };
  const schemas = Object.fromEntries(Object.entries(componentSchemas).map(([name, schema]) => [name, withFieldDocs(schema, fieldDocs[name] ?? {})]));
  return {
    openapi: "3.1.0",
    info: { title: "Marketplace NeMo / F5 Integration API", version: "1.1.0", description: "Backend contract for the formal UI and the bundled V3 connection/workflow UI. Forward /api through the same-origin gateway. Role switching uses shared server credentials and provides no independent user authentication. Evaluation is configured separately. Secrets are never returned. /v2/guardrails remains browser Mock; /v3/guardrails uses these live APIs. Legacy /api/f5/* simulation and /api/marketplace/* CRUD APIs are not this contract.\n\nFor frontend integration, start with the page coverage table and select the versioned resource operation. Expand the request or response Schema to read field purpose and UI usage. In OpenAPI JSON, the same UI mapping is available as x-ui-usage on properties, parameters and documented response headers." + pageCoverageMarkdown },
    "x-page-coverage": pageCoverage,
    servers: [{ url: "/", description: "Same-origin gateway; forward /api to this service" }],
    tags: [{ name: "Connections", description: "Shared encrypted connection settings and read-only independent probes" }, { name: "Workflow", description: "Real NeMo/F5 business workflow; HTTP 200 is not proof a background job succeeded" }, { name: "Operations" }, { name: "Documentation" }],
    paths: {
      ...restOpenApi([role, revision], errorResponses),
      [connectionBackupPath]: {
        get: { tags: ["Connections"], operationId: "exportConnectionBackup", summary: "Export saved Demo connection settings", description: "Returns an encrypted JSON backup of saved manual settings, bound to the original credential destinations. Deployment credentials are excluded. Keep the deployment connection key to restore the backup.", parameters: [revision], responses: responses(ref("ConnectionBackup")) },
        post: { tags: ["Connections"], operationId: "importConnectionBackup", summary: "Validate and restore saved Demo connection settings", description: "Same-origin only. Restores a backup encrypted with this deployment's key. The saved settings are replaced only when validation succeeds.", parameters: [revision], requestBody: { required: true, content: json(ref("ConnectionBackup")) }, responses: responses(ref("ConnectionStatus")) },
      },
      [browserOriginsPath]: {
        get: { tags: ["Connections"], operationId: "getBrowserOrigins", summary: "Read the effective and deployment browser origin lists", description: "Same-origin access by authenticated Tech only.", security: [{ bearerAuth: [] }], responses: responses(ref("BrowserOriginsStatus")) },
        put: { tags: ["Connections"], operationId: "saveBrowserOrigins", summary: "Override deployment browser origins", description: "Same-origin access by authenticated Tech only. Lists exact origins for Bearer-authenticated requests to /api/nmgr/v1/*. An empty list revokes browser cross-origin access.", security: [{ bearerAuth: [] }], requestBody: { required: true, content: json(ref("BrowserOrigins")) }, responses: responses(ref("BrowserOriginsStatus")) },
        delete: { tags: ["Connections"], operationId: "restoreBrowserOrigins", summary: "Restore deployment browser origins", description: "Same-origin access by authenticated Tech only. Removes the saved override and reactivates the deployment list.", security: [{ bearerAuth: [] }], responses: responses(ref("BrowserOriginsStatus")) },
      },
      "/api/health": { get: { tags: ["Operations"], operationId: "health", summary: "UI/API process health", description: "Independent of database, NeMo and F5. Suitable for Kubernetes probes; does not prove integration readiness.", responses: responses(ref("Health")) } },
      "/api/marketplace-config": { get: { tags: ["Connections"], operationId: "v3Runtime", summary: "Read V3 runtime flags and connection revision", parameters: [{ name: "workspace", in: "query", required: true, ...field("Select the live V3 configuration response with workspace=v3.", "V3 bootstrap, before opening the workbench or connection page."), schema: { type: "string", enum: ["v3"] } }], responses: responses(ref("RuntimeStatus")) } },
      "/api/nmgr/connection": {
        put: {
          tags: ["Connections"], operationId: "switchEvaluation", summary: "Switch the Workspace evaluation mode",
          description: "Only Tech (IT Admin) with write access can switch Evaluation from the same origin. Check evaluationMockAvailable on GET /api/nmgr/connection first. If role switching is enabled, send X-Marketplace-Role: IT Admin on both requests. This change applies to the shared workspace and preserves saved connection settings. Mock Evaluation uses built-in datasets to simulate passing reports without provider scans. Draft and deployment operations still write to F5 and NeMo. Real Evaluation errors never trigger an automatic switch. A stale connection or pending operation returns 409. Refresh status before retrying.",
          security: [{ bearerAuth: [] }, {}], parameters: [role],
          requestBody: { required: true, content: json(ref("EvaluationModeRequest")) },
          responses: responses(ref("ConnectionStatus"), "Current settings including the active mode and connection revision."),
        },
        get: {
          tags: ["Connections"], operationId: "getConnection", summary: "Read connection settings and evaluation mode",
          security: [{ bearerAuth: [] }, {}], parameters: [role],
          description: "Include the authenticated session or the selected workbench role to check evaluationMockAvailable. When evaluationModeOnly is true, hide all other editors. Read evaluationMock for the active mode and connectionRevision for the next switch. The response includes effective and deployment value sources, read status, masked previews and override indicators. A loaded value still needs a probe to confirm connectivity. Responses are not cached.",
          responses: responses(ref("ConnectionStatus")),
        },
        post: { tags: ["Connections"], operationId: "saveConnection", summary: "Validate and save shared fallback settings", description: "Blank/omitted fields preserve values. Changing NeMo/F5 URL requires fresh corresponding Token. Checks NeMo identity, database schema access, and F5 when changed before encrypting/saving; failures preserve old settings. Requires manualConfiguration=true. Database initialization can create application tables.", parameters: [revision], requestBody: { required: true, content: json(ref("ConnectionSettings")) }, responses: responses(ref("ConnectionStatus")) },
        delete: { tags: ["Connections"], operationId: "clearConnection", summary: "Remove saved overrides and use deployment configuration", description: "Does not modify Kubernetes Secrets/YAML or delete backend business resources. Requires manualConfiguration=true.", parameters: [revision], responses: responses(ref("ConnectionStatus")) },
      },
      "/api/nmgr/connection/test": { post: { tags: ["Connections"], operationId: "testConnection", summary: "Test a single connection using entered or saved values", description: "Requires manualConfiguration=true. Does not save settings. nemoUrl/f5Url test an unauthenticated API address. JSON 401 means reachable only. nemoToken verifies identity plus policies/guardrails write grants. databaseUrl runs SELECT 1 without migrations. f5Token checks scanner read access. In Real Evaluation, evaluationUrl reads the target catalog without starting a job. Mock Evaluation rejects this probe with 409. Other dependencies need not be configured. Credentials must be re-entered when testing a NeMo/F5 Token at a changed URL. NeMo demo TLS defaults to skip. Choose verify to enforce certificates.", parameters: [revision], requestBody: { required: true, content: json(ref("ConnectionTest")) }, responses: responses(ref("ProbeResult")) } },
      "/api/nmgr/connection/evaluation": {
        post: { tags: ["Connections"], operationId: "saveEvaluationFallback", summary: "Save the Evaluate URL", description: "Requires manualConfiguration=true and Real Evaluation. URL changes probe the live target catalog before activation. Mock Evaluation rejects changes to this address.", parameters: [revision], requestBody: { required: true, content: json({
          type: "object", properties: {
            evaluationUrl: { type: "string", minLength: 1, maxLength: 2048, ...evaluationUrlField },
            evaluationTls: { type: "string", enum: ["skip", "verify"], ...evaluationTlsField },
          }, required: ["evaluationUrl"], additionalProperties: false,
        }) }, responses: responses(ref("ConnectionStatus")) },
        delete: { tags: ["Connections"], operationId: "restoreDeploymentEvaluation", summary: "Clear only the saved Evaluate URL and use the deployment value", description: "Requires manualConfiguration=true and Real Evaluation. Other provider and database settings remain unchanged.", parameters: [revision], responses: responses(ref("ConnectionStatus")) },
      },
      "/api/nmgr/ready": { get: { tags: ["Operations"], operationId: "databaseReadiness", summary: "Check V3 configuration and application database", description: "Validates selected configuration and accesses application storage (may initialize schema). Does not contact NeMo/F5; use independent connection tests for those.", parameters: [revision], responses: responses(ref("Readiness")) } },
      "/api/nmgr/workspace": { get: { tags: ["Workflow"], operationId: "getWorkspace", security: [{}, { bearerAuth: [] }], summary: "Read workflow snapshot or a resource's live backend status", description: "Validates NeMo identity and reads durable Marketplace workflow state. Set X-Marketplace-Import: true to discover existing NeMo Policies and Guardrails and atomically import read-only external resources into the current control unit. Set X-Marketplace-Import: f5 for independently importing F5 Scanners, versions and Project bindings. Existing managed bindings are preserved. Omit the header for routine polling. Import failure retains the previous snapshot. resource queries inspect the corresponding linked NeMo/F5 resource and can return status=unavailable in HTTP 200. Reading a snapshot does not advance a job.", parameters: [role, revision, { name: "X-Marketplace-Import", in: "header", required: false, schema: { type: "string", enum: ["true", "f5"] }, ...field("Use true for NeMo or f5 for F5 discovery. Omit for ordinary read-only polling.", "Refresh backend status. Use the versioned provider import operation in new clients.") }, { name: "resource", in: "query", required: false, schema: { type: "string", pattern: "^[a-z][a-z0-9-]{2,63}$" }, ...field("Marketplace record ID for a targeted status check. Omit for the full workspace.", "Resource detail's backend status indicator.") }], responses: responses({ oneOf: [ref("Workspace"), ref("ResourceObservation")] }) } },
      "/api/nmgr/guardrail-evaluation": independentEvaluationOpenApi([role, revision], errorResponses),
      "/api/nmgr/evaluation/v1/scans": evaluationScanOpenApi(),
      "/api/nmgr/commands": { post: { tags: ["Workflow"], operationId: "executeCommand", security: [{}, { bearerAuth: [] }], summary: "Create, edit, implement, evaluate, approve, publish or recover", description: "Use a fresh UUID requestId for each new command. Create can omit expectedRevision. For other commands, send the top-level revision of the snapshot you reviewed. Changes to other records are accepted. Retrying the same logical request reuses its UUID and identical body. Tech configures the implementation. The author selects a provider when requesting sign-off. Guardrail maps to NeMo Policy/F5 Scanner; Profile maps to NeMo Guardrail/F5 Project. Inspect jobs[id].status and message even on HTTP 200. Use availableActions for this revision. Only Tech can evaluate. Submit dataset and evaluation from the active catalog, then monitor evaluationJobs by candidate ID. Current evidence is required for sign-off and deployment. Other pending work uses explicit advance commands. Uncertain/failed work requires reconcile before continuing. The authenticated account supplies the role. Use X-Marketplace-Role only when role switching is enabled. Imported external resources reject mutation with 403. Error responses include X-Request-ID. Definitions and private job payloads are never returned.", parameters: [role, revision], requestBody: { required: true, content: { "application/json": { schema: ref("Command"), examples: commandExamples } } }, responses: responses(ref("Workspace"), "Updated snapshot; check jobs and business status, not HTTP status alone") } },
      "/api/openapi.json": { get: { tags: ["Documentation"], operationId: "openApi", summary: "Download OpenAPI 3.1 contract", responses: { "200": { description: "OpenAPI 3.1 document", content: json(object) }, "405": { description: "Method not allowed", content: { "text/plain": { schema: string } } } } } },
      "/api/endpoints": { get: { tags: ["Documentation"], operationId: "apiInventory", summary: "Read API inventory, page coverage and command examples", responses: { "200": { description: "Inventory", content: json(ref("ApiInventory")) }, "405": { description: "Method not allowed", content: { "text/plain": { schema: string } } } } } },
      "/api/docs": { get: { tags: ["Documentation"], operationId: "swagger", summary: "Open offline interactive Swagger UI", responses: { "200": { description: "Swagger UI HTML; all assets served under /api/docs/", content: { "text/html": { schema: string } } } } } },
    },
    components: { securitySchemes: {
      evaluationScanToken: { type: "http", scheme: "bearer", ...field("Dedicated Real Evaluation callback credential configured via MARKETPLACE_EVALUATION_SCAN_TOKEN. Mock Evaluation disables external scan requests.", "Server-to-server only. Never use a Workspace user token or a provider token here.") },
      bearerAuth: { type: "http", scheme: "bearer", ...field("Authenticated V3 requests require a mapped NeMo business-user token. Workspace reads require policies and guardrails read or write grants. Commands require both write grants. Shared and local alternatives use server credentials.", "Authenticated UI session. Send the signed-in user's token in Authorization: Bearer <token>.") } }, schemas: {
      ...schemas,
      ...scanResponseSchemas,
      ...independentEvaluationSchemas,
    } },
  };
}

export function apiInventory() {
  const spec = createOpenApi();
  return { openapi: "/api/openapi.json", swagger: "/api/docs", items: Object.entries(spec.paths).flatMap(([path, operations]) => Object.entries(operations).map(([method, operation]) => ({ method: method.toUpperCase(), path, operationId: operation.operationId, summary: operation.summary }))), pages: pageCoverage, commandExamples };
}
