import { expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020";
import { createOpenApi, commandExamples, apiInventory } from "./openapi";
import { evaluationSampleSchema } from "./nmgr-contract";
import { evaluationModeSchema } from "./nmgr-connection-config";
import { mockConfig, mockDatasets, mockTarget } from "./builtin-evaluation";
import { evaluateBody } from "./nmgr-rest-contract";
import { workbenchNavigation } from "../src/features/nmgr/workbench";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { assertOpenApiSchema } from "./test-utils/openapi";
const contract = () => createOpenApi() as any;
function validator(name: string) {
  const schemas = contract().components.schemas;
  const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
  return ajv.compile({ ...schemas[name], components: { schemas } });
}
it("describes actual nested bindings, imported provenance and evaluation evidence instead of free-form objects", () => {
  const schemas = contract().components.schemas;
  for (const name of ["Binding", "PolicyBinding", "F5Binding", "ImportedResource", "EvaluationRun", "EvaluationEvidence", "Actor", "AuditEntry", "Readiness", "RuntimeStatus", "ApiInventory"])
    expect(schemas[name], name).toBeTruthy();
  expect(schemas.Entity.properties.imported.$ref).toContain("ImportedResource");
  expect(schemas.Workspace.properties.bindings.additionalProperties.$ref).toContain("Binding");
  expect(schemas.Entity.required).toEqual(expect.arrayContaining(["unit", "refs", "deployed", "runs", "updated", "availableActions"]));
  const actions = new Ajv2020({ strict: false }).compile(schemas.Entity.properties.availableActions);
  expect(actions([])).toBe(true);
  expect(actions(["implement", "evaluate", "request-evaluation", "request", "approve", "reject", "deploy"])).toBe(true);
  expect(actions(["edit"])).toBe(false);
  expect(actions(["evaluate", "evaluate"])).toBe(false);
});
it("rejects incorrect nested binding versions and missing actor fields", () => {
  const validate = validator("Workspace");
  const snapshot = { revision: 1, actor: { id: "u", name: "User", role: "User", unit: "ISS" }, sources: ["NeMo"], state: { entities: [], audit: [] }, jobs: {}, bindings: { "guard@1": { policyId: "remote", revision: 0, publishedVersion: "1.0", released: true, ruleIds: ["rule"], rails: ["input"] } } };
  expect(validate(snapshot), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...snapshot, bindings: { "guard@1": { publishedVersion: 17 } } })).toBe(false);
  expect(validate({ ...snapshot, actor: { role: "User" } })).toBe(false);
});
it("compiles all component schemas and validates every command example", () => {
  for (const name of Object.keys(contract().components.schemas)) expect(() => validator(name), name).not.toThrow();
  const validate = validator("Command");
  for (const example of Object.values(commandExamples)) expect(validate(example.value), JSON.stringify(validate.errors)).toBe(true);
});

it("describes an isolated Evaluation mode change without accepting unrelated connection fields", () => {
  const spec = contract(), operation = spec.paths["/api/nmgr/connection"].put;
  for (const endpoint of [spec.paths["/api/nmgr/connection"].get, operation]) {
    expect(endpoint.parameters).toContainEqual(expect.objectContaining({ name: "X-Marketplace-Role", in: "header", required: false }));
  }
  expect(operation.description).toContain("Only Tech");
  expect(operation.description).toContain("built-in datasets");
  expect(spec.paths["/api/nmgr/guardrail-evaluation"].get.description).toContain("built-in catalog");
  expect(operation.security).toContainEqual({ bearerAuth: [] });
  expect(operation.requestBody.content["application/json"].schema.$ref).toBe("#/components/schemas/EvaluationModeRequest");
  expect(operation.responses["200"].content["application/json"].schema.$ref).toBe("#/components/schemas/ConnectionStatus");
  for (const schema of ["ConnectionStatus", "RuntimeStatus"]) {
    expect(spec.components.schemas[schema].required).toEqual(expect.arrayContaining([
      "evaluationMockAvailable", "evaluationMock", "evaluationModeOnly", "connectionRevision",
    ]));
  }
  const validate = validator("EvaluationModeRequest");
  const body = { evaluationMode: "mock", connectionRevision: "a".repeat(64) };
  for (const evaluationMode of ["real", "mock"]) expect(validate({ ...body, evaluationMode })).toBe(true);
  for (const invalid of [{ ...body, evaluationMode: "live" }, { ...body, evaluationUrl: "https://unused.test" },
    { evaluationMode: "mock" }, { ...body, connectionRevision: "invalid" }]) {
    expect(evaluationModeSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
});

it("supports the built-in catalog and rejects external scans in Mock Evaluation", () => {
  expect(validator("IndependentEvaluationCatalog")({ configurations: [mockTarget], history: [] })).toBe(true);
  expect(validator("IndependentEvaluationSetup")({ setup: {
    target: mockTarget.id, revision: mockConfig.revision, demo: false, endpoint: null,
    datasets: mockDatasets.map(d => ({ id: d.dataset_id, name: d.dataset_name, version: d.dataset_version })),
  }, history: [] })).toBe(true);
  expect(contract().paths["/api/nmgr/evaluation/v1/scans"].post.responses["403"]).toBeDefined();
  expect(validator("EvaluationScanError")({ code: "external_scan_disabled" })).toBe(true);
});

it("restricts scan sessions to the authenticated Runner request and documents the real receipt", () => {
  const spec = contract(), path = "/api/nmgr/evaluation/v1/scans", scan = spec.paths[path].post;
  expect(spec.components.securitySchemes.evaluationScanToken).toMatchObject({ type: "http", scheme: "bearer" });
  expect(scan.security).toEqual([{ evaluationScanToken: [] }]);
  expect(scan.requestBody.content["application/json"].schema.$ref).toBe("#/components/schemas/EvaluationScanRequest");
  expect(spec.components.schemas.EvaluationScanRequest.properties.evaluation_session_id.writeOnly).toBe(true);
  expect(scan.responses["200"].content["application/json"].schema.$ref).toBe("#/components/schemas/EvaluationScanReceipt");
  const id = "2083caed-4275-43ee-97fa-97cc57702b54";
  const request = { evaluation_session_id: id, case_id: "test-1", scanDirection: "response", input: "sample" };
  const valid = validator("EvaluationScanRequest");
  expect(valid(request)).toBe(true);
  for (const invalid of [{ ...request, projectId: "remote" }, { ...request, provider: "F5" }, { ...request, input: "" },
    { ...request, evaluation_session_id: "session" }, { ...request, scanDirection: "both" }]) {
    expect(evaluationSampleSchema.safeParse(invalid).success).toBe(false);
    expect(valid(invalid)).toBe(false);
  }
  const receipt = validator("EvaluationScanReceipt");
  for (const outcome of ["cleared", "blocked", "redacted", "flagged"]) expect(receipt({ id, result: { outcome } })).toBe(true);
  expect(receipt({ id, result: { outcome: "blocked" }, evaluation_session_id: id })).toBe(false);
  expect(receipt({ id, result: { outcome: "passed" } })).toBe(false);
  expect(validator("EvaluationScanError")({ code: "case_conflict" })).toBe(true);
});

it("publishes matching Guardrail and Profile selections, candidate jobs and frozen reports without session identifiers", () => {
  const spec = contract();
  const validateCommand = validator("Command");
  const command = commandExamples.evaluate.value;
  expect(validateCommand({ ...command, evaluation: undefined })).toBe(false);
  expect(validateCommand({ ...command, cases: [] })).toBe(false);
  for (const collection of ["guardrails", "profiles"]) {
    const body = spec.paths[`/api/nmgr/v1/${collection}/{id}/evaluations`].post.requestBody.content["application/json"];
    expect(evaluateBody.safeParse(body.example).success).toBe(true);
    expect(body.example.evaluation).toEqual((commandExamples.evaluate.value as any).evaluation);
    expect(body.example).not.toHaveProperty("cases");
    expect(body.schema.required).toEqual(expect.arrayContaining(["dataset", "evaluation"]));
    expect(body.schema.properties).not.toHaveProperty("cases");
    expect(body.schema.additionalProperties).toBe(false);
    expect(body.schema.properties.evaluation.required).toEqual(expect.arrayContaining(["target", "revision", "dataset_id", "dataset_version"]));
  }
  const id = "c77cda9b-dd5a-47e5-a939-14327ef7bcc0", resourceId = "test-resource";
  const job = { id, resourceId, actor: "tech", status: "done", phase: "report", started: "start",
    provider: "F5", external: true, canResume: false, dataset: "Acceptance", runId: "run-1" };
  const snapshot = { schemaVersion: 1, targetId: "target", targetVersion: 1, configRevision: "26:5",
    evaluator: "Evaluate", candidateId: id, candidateDigest: "a".repeat(64), experimentId: "exp-1",
    benchmarks: [], datasets: [], bindings: [], matched: 1, mismatches: 0, errors: 0 };
  const run = { id: job.runId, version: 1, base: null, dataset: job.dataset, start: job.started, end: "end", passed: true, cases: 1, snapshot };
  const validJob = validator("ResourceJob"), validRun = validator("EvaluationRun");
  expect(validJob(job)).toBe(true);
  expect(validRun(run)).toBe(true);
  for (const evaluationMode of ["mock", "real"]) expect(validRun({ ...run, snapshot: { ...snapshot, evaluationMode } })).toBe(true);
  expect(validRun({ ...run, snapshot: { ...snapshot, evaluationMode: "unknown" } })).toBe(false);
  expect(validJob({ ...job, session: id })).toBe(false);
  expect(validRun({ ...run, snapshot: { ...snapshot, evaluation_session_id: id } })).toBe(false);
  expect(validRun({ ...run, snapshot: { ...snapshot, candidateDigest: "invalid" } })).toBe(false);
});

it("documents every structured field and parameter with its UI use", () => {
  const spec = contract(), missing: string[] = [];
  const check = (field: any, path: string) => {
    if (!field.description?.trim() || !field["x-ui-usage"]?.trim()) missing.push(path);
  };
  const checkSchema = (schema: any, path: string) => {
    if (!schema || typeof schema !== "object") return;
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      check(field, `${path}.${name}`);
      checkSchema(field, `${path}.${name}`);
    }
    for (const key of ["items", "additionalProperties"]) checkSchema(schema[key], `${path}.${key}`);
    for (const key of ["anyOf", "oneOf", "allOf"]) schema[key]?.forEach((child: unknown) => checkSchema(child, path));
  };
  for (const [name, schema] of Object.entries(spec.components.schemas)) checkSchema(schema, name);
  for (const operation of Object.values(spec.paths).flatMap((path: any) => Object.values(path)) as any[]) {
    operation.parameters?.forEach((parameter: any) => check(parameter, `${operation.operationId}.${parameter.name}`));
    for (const media of Object.values(operation.requestBody?.content ?? {}) as any[]) checkSchema(media.schema, operation.operationId);
    for (const response of Object.values(operation.responses) as any[]) {
      for (const [name, header] of Object.entries(response.headers ?? {})) check(header, `${operation.operationId}.${name}`);
      for (const media of Object.values(response.content ?? {}) as any[]) checkSchema(media.schema, operation.operationId);
    }
  }
  expect(missing).toEqual([]);
  expect(spec.components.schemas.Actor.properties.role["x-ui-usage"]).toMatch(/Workbench/);
  expect(spec.paths["/api/nmgr/guardrail-evaluation"].post.responses["202"]).toBeDefined();
});
it("documents bearer authentication and every visible live navigation view", () => {
  const spec = contract(), inventory = apiInventory() as any;
  expect(spec.components.securitySchemes?.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
  expect(spec.paths["/api/nmgr/commands"].post.security).toContainEqual({ bearerAuth: [] });
  expect(inventory.pages).toBeInstanceOf(Array);
  for (const item of Object.values(workbenchNavigation).flat().filter(item => item.view !== "enforce")) {
    expect(inventory.pages.some((page: any) => page.kind === item.kind && page.view === item.view && page.availability === "live"), `${item.kind}/${item.view}`).toBe(true);
  }
  for (const page of inventory.pages) for (const operationId of page.operationIds) expect(inventory.items.some((operation: any) => operation.operationId === operationId), `${page.page}: ${operationId}`).toBe(true);
  const connections = inventory.pages.find((page: any) => page.view === "connection");
  expect(connections.operationIds).toEqual(expect.arrayContaining(["getConnection", "switchEvaluation", "saveEvaluationFallback"]));
  expect(connections.responseFields).toEqual(expect.arrayContaining(["connectionRevision", "evaluationMock", "evaluationMockAvailable", "evaluationModeOnly"]));
  expect(inventory.items).toContainEqual(expect.objectContaining({ method: "PUT", path: "/api/nmgr/connection", operationId: "switchEvaluation" }));
  for (const kind of ["Guardrail", "Profile"]) {
    const page = inventory.pages.find((entry: any) => entry.kind === kind && entry.commands.includes("evaluate"));
    expect(page.operationIds).toEqual(expect.arrayContaining(["getIndependentEvaluation", "startIndependentEvaluation", "evaluate" + kind]));
    expect(page.responseFields).toEqual(expect.arrayContaining(["availableActions", "evaluationJobs"]));
  }
  expect(inventory.pages.find((page: any) => page.view === "measure").availability).toBe("mock-only");
});
it("covers every NMGR browser API call and resolves component references and unique operation IDs", () => {
  const spec = contract();
  const directory = fileURLToPath(new URL("../src/features/nmgr", import.meta.url));
  const visit = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? visit(join(directory, entry.name)) : entry.name.endsWith(".tsx") && !entry.name.includes(".test.") ? [readFileSync(join(directory, entry.name), "utf8")] : []);
  const paths = new Set(visit(directory).flatMap(source => [...source.matchAll(/runtimeRequest(?:<[^;]*?>)?\(["`](\/api\/[^"`?]+)/g)].map(match => match[1]!)));
  expect(paths.size).toBeGreaterThan(3);
  for (const path of paths) expect(spec.paths[path], path).toBeTruthy();
  const ids = Object.values(spec.paths).flatMap((path: any) => Object.values(path).map((operation: any) => operation.operationId));
  expect(new Set(ids).size).toBe(ids.length);
  for (const match of JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/([^"/]+)"/g)) expect(spec.components.schemas[match[1]!], match[1]).toBeTruthy();
  expect(() => assertOpenApiSchema("ApiInventory", apiInventory())).not.toThrow();
});
