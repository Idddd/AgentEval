import { field, fields, operationIdHeader, requestIdHeader, under, withFieldDocs } from "./openapi-field-annotations";

const panel = "Guardrail Evaluation → Independent evaluation.";
const text = { type: "string" };
const count = { type: "integer", minimum: 0 };
const id = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$" };
const revision = { type: "string", pattern: "^[\\w:./-]{1,256}$" };
const status = { type: "string", enum: ["RUNNING", "COMPLETED", "FAILED", "CANCELLED"] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const list = (items: object) => ({ type: "array", items });
const obj = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const source = { type: "string", const: "mock", ...field("Execution and reports are simulated. A returned catalog and its datasets still come from Evaluate.", panel) };
const dataset = obj({ id, name: text, version: count, uploaded: { type: "boolean" }, cases: count, createdAt: text }, ["id", "name", "version"]);
const history = { id, status, createdAt: text, target: id, targetName: text, targetVersion: count, configRevision: revision,
  dataset, configurationRevision: count };
const historyRequired = ["id", "status", "createdAt"];
const historyDocs = fields(`${panel} Recent runs selector.`, {
  target: "Evaluate configuration that executed this run.",
  targetName: "Configuration display name captured when the run started.",
  targetVersion: "Evaluate target version at run time, independent of the Marketplace Guardrail version.",
  configRevision: "Evaluate configuration revision used at submission.",
  dataset: "Dataset selected or uploaded for this run.",
  configurationRevision: "Marketplace Guardrail configuration revision captured when this run started.",
  "dataset.id": "Evaluate dataset ID.",
  "dataset.name": "Dataset display name.",
  "dataset.version": "Published dataset version.",
  "dataset.uploaded": "True for a dataset uploaded from this Marketplace Guardrail revision.",
  "dataset.cases": "Number of uploaded cases, when recorded.",
  "dataset.createdAt": "Upload time for an uploaded dataset, when recorded.",
  id: "Identifier of the run used in follow-up status and report requests.",
  status: "Run state. Display running, completed, failed or cancelled.",
  createdAt: "Run creation timestamp shown in the selector.",
});

export const independentEvaluationSchemas = {
  IndependentEvaluationCatalog: withFieldDocs(obj({
    source,
    configurations: list(obj({ id, name: text, version: count }, ["id", "name"])),
    history: list(obj(history, historyRequired)),
  }, ["configurations", "history"]), {
    ...fields(panel, {
      configurations: "All configurations from the connected Evaluate project, across upstream pages. An empty array means none are available.",
      "configurations.id": "Send as target when loading or starting the selected configuration.",
      "configurations.name": "Display label in the Evaluation configuration dropdown.",
      "configurations.version": "Display the upstream target version when supplied.",
      history: "Recent runs started from this Marketplace Guardrail version on the current Evaluate connection and project.",
    }),
    ...under("history", historyDocs),
  }),
  IndependentEvaluationSetup: withFieldDocs(obj({
    source,
    setup: obj({ revision, target: id, demo: { type: "boolean" }, endpoint: { anyOf: [id, { type: "null" }] },
      supportsEndpointSelection: { type: "boolean" }, endpoints: list(obj({ provider: text, id, name: text, isDefault: { type: "boolean" } })), endpointError: text,
      datasets: list(dataset) }, ["revision", "target", "demo", "endpoint", "datasets"]),
    history: list(obj(history, historyRequired)),
  }, ["setup", "history"]), {
    ...fields(panel, {
      setup: "Published configuration metadata for the selected Guardrail business revision.",
      "setup.revision": "Opaque Evaluate configuration revision. Supply it as the revision query when starting a run.",
      "setup.target": "Selected Evaluate configuration ID. Its version and provider may differ from the Marketplace Guardrail.",
      "setup.demo": "Compatibility flag identifying the separate loopback evaluation flow. V3 returns false.",
      "setup.endpoint": "Configured Guardrail endpoint ID, or null for a configuration without one.",
      "setup.supportsEndpointSelection": "The UI can load optional endpoint overrides after enabling Run.",
      "setup.endpoints": "Enabled Guardrail instances in this Evaluate project, when requested for a Guardrail-mode configuration.",
      "setup.endpoints.id": "Registered instance ID to send as guardrail_id.",
      "setup.endpoints.provider": "Exact registry provider ID to send together with guardrail_id.",
      "setup.endpoints.name": "Endpoint dropdown label.",
      "setup.endpoints.isDefault": "Preselect this endpoint on opening the configuration.",
      "setup.endpointError": "Optional registry lookup failed. Runs can still be submitted using Evaluate settings.",
      "setup.datasets": "Published datasets and previously uploaded datasets displayed under Dataset.",
      "setup.datasets.id": "Stable Evaluate dataset identifier.",
      "setup.datasets.name": "Benchmark display name, falling back to the dataset ID.",
      "setup.datasets.version": "Published dataset version in the Dataset label.",
      "setup.datasets.uploaded": "True for a dataset uploaded from this Marketplace Guardrail revision.",
      "setup.datasets.cases": "Number of uploaded cases, when recorded.",
      "setup.datasets.createdAt": "Upload time for an uploaded dataset, when recorded.",
      history: "Up to twelve recent runs started from the current Guardrail version on this Evaluate connection and project.",
    }),
    ...under("history", historyDocs),
  }),
  IndependentEvaluationRun: withFieldDocs(obj({
    source,
    run: obj({ ...history, phase: { type: ["string", "null"] }, completed: count, total: count }, ["id", "status", "createdAt", "completed", "total"]),
  }, ["run"]), {
    run: field("Current status snapshot for the selected or newly queued run.", `${panel} Status card and progress bar.`),
    ...under("run", historyDocs),
    ...fields(`${panel} Status card and progress bar.`, {
      "run.phase": "Optional runner phase used for Queued, Finalizing and Running display states.",
      "run.completed": "Number of cases processed.",
      "run.total": "Total number of cases scheduled.",
    }),
  }),
  IndependentEvaluationReport: withFieldDocs(obj({
    source,
    report: obj({
      acceptance: obj({ recorded: { type: "boolean" }, reason: text }, ["recorded"]),
      status, total: count, offset: count, nextOffset: { type: ["integer", "null"], minimum: 0 },
      matched: count, mismatches: count, errors: count,
      rows: list(obj({
        id: text, status: { type: "string", enum: ["PASS", "FAIL", "ERROR"] }, httpStatus: { type: ["integer", "null"], minimum: 0 },
        labels: list(obj({ expected: text, observed: text }, [])),
      }, ["id", "status", "labels"])),
    }, ["status", "total", "offset", "matched", "mismatches", "errors", "rows"]),
  }, ["report"]), fields(`${panel} Report summary and Evaluation case results table.`, {
    report: "Paged, redacted report for the selected independent evaluation run.",
    "report.acceptance": "Marketplace evidence decision for a completed live report. Absent for simulations.",
    "report.acceptance.recorded": "True when the workflow accepted the evidence, including failed test results. Check the Guardrail status for sign-off.",
    "report.acceptance.reason": "Reason for non-acceptance, including configuration_changed, pending, inconsistent_report, superseded, run_conflict, role, missing or status.",
    "report.status": "Report state. RUNNING means results are still being prepared.",
    "report.total": "Total case rows in the report.",
    "report.offset": "Zero-based offset for the displayed page.",
    "report.nextOffset": "Next page offset. Null or omission means there is no next page.",
    "report.matched": "Cases matching the expected guardrail decision, or passed cases across datasets for an ordinary evaluation.",
    "report.mismatches": "Cases with a different guardrail decision, or failed cases across datasets for an ordinary evaluation.",
    "report.errors": "Cases that encountered an execution error.",
    "report.rows": "Case rows for the current page; up to 25.",
    "report.rows.id": "Case identifier for the Case column.",
    "report.rows.status": "PASS, FAIL or ERROR for the Result column.",
    "report.rows.httpStatus": "Optional HTTP status shown on an error case.",
    "report.rows.labels": "Expected and observed classification pairs.",
    "report.rows.labels.expected": "Expected classification text for the Expected column.",
    "report.rows.labels.observed": "Returned classification text for the Observed column.",
  })),
  IndependentEvaluationError: withFieldDocs(obj({ error: obj({ code: text, message: text }) }), fields(`${panel} Connection, submission and result alerts.`, {
    error: "Failure envelope from the independent evaluation adapter.",
    "error.code": "Stable failure code, such as evaluation_report_pending while report creation is in progress.",
    "error.message": "Safe explanation for the alert. Use X-Request-ID when reporting the error.",
  })),
  IndependentEvaluationDataset: withFieldDocs(obj({ dataset }), fields(`${panel} Upload JSON dataset table.`, {
    dataset: "Reference returned after a JSON dataset is stored in Evaluate.",
    "dataset.id": "Opaque Evaluate dataset ID to send with the run.",
    "dataset.name": "Dataset name captured when the upload started.",
    "dataset.version": "Published dataset version; currently 1 for an upload.",
    "dataset.uploaded": "True for a Marketplace-uploaded dataset.",
    "dataset.cases": "Number of valid cases stored.",
    "dataset.createdAt": "Time the dataset was stored.",
  })),
};

export function independentEvaluationOpenApi(commonParameters: object[], errors: Record<string, { description: string }>) {
  const parameter = (name: string, schema: object, description: string, ui: string, required = false, location = "query") =>
    ({ name, in: location, required, schema, ...field(description, `${panel} ${ui}`) });
  const parameters = [
    ...commonParameters,
    parameter("guardrail", id, "Marketplace Guardrail ID from the selected details page.", "Pass the active Guardrail record ID.", true),
    parameter("version", { type: "integer", minimum: 1, maximum: 1_000_000 }, "Marketplace business revision to evaluate.", "Pass the revision selected on the page.", true),
  ];
  const headers = {
    "X-Request-ID": { schema: text, ...requestIdHeader },
    "X-Operation-ID": { schema: text, ...operationIdHeader },
  };
  const response = (description: string, schema: object) => ({ description, headers, content: { "application/json": { schema } } });
  const errorSchema = { anyOf: [ref("ErrorResponse"), ref("IndependentEvaluationError")] };
  const failures = Object.fromEntries([
    ...Object.keys(errors).map(code => [code, response(
      code === "409" ? "The suite revision or selected mapping changed, or the Guardrail has pending changes. Refresh setup and recent runs before starting again." : errors[code]!.description,
      errorSchema,
    )]),
    ["default", response("Structured evaluation or dependency failure.", errorSchema)],
  ]);
  const base = { tags: ["Evaluations"], security: [{}, { bearerAuth: [] }] };
  const access = " This V3 endpoint is same-origin. Strict V3 requires the Tech role and a user Bearer token. Shared V3 role selection follows deployment settings. Reading a completed live report may record evidence for the matching Guardrail revision. Check report.acceptance and refresh the workflow before sign-off.";
  return {
    get: {
      ...base, operationId: "getIndependentEvaluation",
      summary: "Read evaluation setup, run status, or a report page",
      description: "Without an active Evaluate URL, V3 serves labeled mock runs and reports. Configured service errors are returned to the caller. With only guardrail and version, a configured V3 service returns the full configuration dropdown and recent runs for this Guardrail version. Add target for its setup. With run, load the status of a run started from this Guardrail version. Add report=true to load one page of case results after the run finishes." + access,
      parameters: [
        ...parameters,
        parameter("target", id, "Selected Evaluate configuration ID. Omit to load the catalog. Mutually exclusive with run.", "Load the selected configuration."),
        parameter("includeEndpoints", { type: "string", const: "true" }, "Include enabled endpoint options in the selected Guardrail configuration setup. Requires target.", "Default Guardrail endpoint dropdown."),
        parameter("run", id, "Run ID from Recent runs or the submission response.", "Select which run to track or open."),
        parameter("report", { type: "string", const: "true" }, "Include with run to read the report page.", "Switch from progress to case results."),
        parameter("offset", { ...count, maximum: 1_000_000, default: 0 }, "Zero-based report offset. Nonzero offsets require report=true.", "Use report.nextOffset for Next and retain visited offsets for Previous."),
      ],
      responses: { "200": response("Setup, run, or report according to the query.", { oneOf: ["IndependentEvaluationCatalog", "IndependentEvaluationSetup", "IndependentEvaluationRun", "IndependentEvaluationReport"].map(ref) }), ...failures },
    },
    post: {
      ...base, operationId: "startIndependentEvaluation", summary: "Start the selected published evaluation suite",
      description: "Start a run using the setup revision, optional dataset selection and a client UUID. Reuse both after an unconfirmed submission. With action=dataset, store the JSON body as a named dataset in Evaluate and return its reference; no run starts for that request." + access,
      parameters: [
        ...parameters,
        parameter("target", id, "Required for a configured Evaluate service. Omit for the no-URL mock flow.", "Send the selected dropdown ID."),
        parameter("provider", text, "Exact provider ID from setup.endpoints. Omit both endpoint fields to use Evaluate’s configured endpoint resolution.", "Selected endpoint provider."),
        parameter("guardrail_id", id, "Registered Evaluate instance ID from setup.endpoints. Requires provider and target.", "Selected endpoint for this run."),
        parameter("revision", revision, "Opaque setup.revision returned by GET. A change returns 409.", "Keep this value with the pending submission.", true),
        parameter("action", { type: "string", const: "dataset" }, "Store a named JSON array of cases in Evaluate instead of starting a run. Requires target and revision.", "Upload JSON dataset."),
        parameter("dataset_id", id, "Evaluate dataset chosen for the run. Requires dataset_version.", "Dataset dropdown."),
        parameter("dataset_version", count, "Published version of dataset_id.", "Dataset dropdown."),
        parameter("Idempotency-Key", { ...text, format: "uuid" }, "Client UUID reused for one logical run submission.", "Run evaluation and Retry submission.", true, "header"),
      ],
      responses: { "202": response("Run accepted. Poll GET with run.id.", ref("IndependentEvaluationRun")),
        "201": response("Dataset stored in Evaluate. Start a run with dataset_id and dataset_version.", ref("IndependentEvaluationDataset")), ...failures },
    },
  };
}
