/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveConfigurationSheet } from "./live-configuration-sheet";
import { evaluationDirection, NmgrMode } from "./live";
import type { Entity, Run } from "./model";

type ResponseItem = Entity & { availableActions?: string[]; evaluationCurrent?: boolean };
const ready: ResponseItem = {
  availableActions: ["evaluate"],
  id: "control", name: "Sensitive data", kind: "Guardrail", provider: "NeMo", evaluationProviders: ["NeMo", "F5"],
  version: 2, configurationRevision: 3, status: "TEST READY", deployed: null, updated: "2026-12-26T12:00:00Z",
  config: { scannerType: "regex", content: "(?i)example", direction: "request", versionName: "v2", versionDescription: "" },
  description: "Protect data", unit: "ISS", location: "ALL", custodian: "Tech", approver: "Approver",
  attributes: { agent: "ALL", data: "ALL", bu: "ALL" }, mandatory: false, policies: [], mode: "Normal",
  threshold: 0, runs: [], refs: [], deployedRefs: [],
};
const job = { resourceId: ready.id, dataset: "Privacy suite", started: ready.updated, actor: "tech", phase: "running" };

it.each([["input", "request"], ["output", "response"], ["input,output", "both"]])(
  "reads %s from a saved JSON policy even if the hidden direction is stale", (stages, direction) => {
    const rules = stages.split(",").map(stage => ({ stages: [stage] }));
    const content = JSON.stringify({ kind: "Policy", schema_version: 1, rules, tests: [] });
    const saved = { ...ready, config: { ...ready.config!, scannerType: "custom" as const, direction: "both" as const, content } };
    expect(evaluationDirection(saved, { entities: [saved], audit: [] }, {})).toBe(direction);
  },
);

beforeEach(() => {
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/repository/control");
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function serve(item: ResponseItem, overrides: Record<string, unknown> = {}, unavailable = false) {
  const workspace = {
    revision: 3, actor: { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" },
    state: { entities: [item], audit: [] }, jobs: {}, bindings: {}, ...overrides,
  };
  const requests: string[] = [];
  const commands: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push(url);
    if (url.includes("marketplace-config")) return Response.json({
      mode: "live", independentEvaluation: overrides.independentEvaluation ?? (overrides.accessMode !== "authenticated"),
      evaluationMock: overrides.evaluationMock, evaluationMockAvailable: overrides.evaluationMockAvailable,
    });
    if (url.includes("guardrail-evaluation?")) {
      if (unavailable) return Response.json({ error: { message: "Evaluation is offline." } }, { status: 503 });
      const params = new URL(url, location.origin).searchParams;
      return Response.json(params.has("target") ? {
        setup: { target: "suite", revision: "rev2", demo: false, datasets: overrides.evaluationMock ? [
          { id: "mock-input", name: "Mock evaluation · input", version: 1 },
          { id: "mock-both", name: "Mock evaluation · both", version: 1 },
        ] : [
          { id: "one", name: "Basic tests", version: 1 }, { id: "two", name: "Privacy suite", version: 4 },
        ] },
      } : { configurations: [{ id: "suite", name: "Smoke tests" }], history: [{ id: "legacy-run" }] });
    }
    if (url === "/api/nmgr/commands") {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ ...workspace, revision: 4, evaluationJobs: {
        a: { ...job, provider: "NeMo", status: "failed", message: "Pattern not supported." },
        b: { ...job, provider: "F5", status: "pending" },
      } });
    }
    return Response.json(workspace);
  }));
  render(<NmgrMode />);
  return { requests, commands };
}

it.each([
  ["Guardrail", "repository"], ["Profile", "repository"], ["Profile", "tests"],
] as const)("submits one %s evaluation in %s with a pinned dataset and no local run", async (kind, view) => {
  window.history.replaceState(null, "", `/v3/guardrails#${kind}/${view}/control`);
  const { requests, commands } = serve({ ...ready, kind });
  fireEvent.click(await screen.findByRole("button", { name: view === "tests" ? "Evaluate" : "Go Evaluate" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Evaluate " + kind }));
  expect(await sheet.findByRole("option", { name: "Privacy suite · v4" })).toBeTruthy();
  expect(sheet.queryByText(/Evaluation target|Should block|Recent runs|Endpoint report|Examples/i)).toBeNull();
  fireEvent.change(sheet.getByLabelText("Dataset"), { target: { value: "two@4" } });
  fireEvent.click(sheet.getByRole("button", { name: "Evaluate" }));
  const progress = await screen.findByRole("list", { name: "Provider progress" });
  expect(progress.textContent).toContain("Pattern not supported.");
  expect(progress.textContent).toContain("F5Evaluating");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({
    type: "evaluate", id: "control", dataset: "Privacy suite", expectedRevision: 3,
    evaluation: { target: "suite", revision: "rev2", dataset_id: "two", dataset_version: 4 },
  });
  expect(commands[0]).not.toHaveProperty("cases");
  expect(requests.filter(url => url.includes("guardrail-evaluation?"))).toHaveLength(2);
  expect(requests.some(url => url.includes("legacy-run"))).toBe(false);
});

it.each([["Guardrail", "input"], ["Profile", "both"]] as const)("runs the built-in %s dataset without an Evaluation upstream", async (kind, direction) => {
  window.history.replaceState(null, "", "/v3/guardrails#" + kind + "/repository/control");
  const { requests, commands } = serve({ ...ready, kind }, {
    evaluationMock: true, independentEvaluation: true, accessMode: "authenticated", upstreams: {},
  });
  const evaluate = await screen.findByRole("button", { name: "Go Evaluate" });
  expect(screen.queryByText(/Mock Evaluation|Marketplace V3|configured F5 and NeMo services/i)).toBeNull();
  fireEvent.click(evaluate);
  const dialog = within(await screen.findByRole("dialog", { name: "Evaluate " + kind }));
  expect(await dialog.findByText("Mock evaluation · " + (direction === "both" ? "Input and output" : "Input"))).toBeTruthy();
  expect(dialog.getByRole("note").textContent).toContain("without scanning samples");
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(dialog.queryByLabelText("Dataset")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Evaluate" }));
  await waitFor(() => expect(commands).toHaveLength(1));
  expect(commands[0]).toMatchObject({
    type: "evaluate", id: "control", dataset: "Mock evaluation · " + direction,
    evaluation: { target: "suite", revision: "rev2", dataset_id: "mock-" + direction, dataset_version: 1 },
  });
  expect(requests.every(path => path.startsWith("/api/"))).toBe(true);
});

it("shows a single running provider in the active step without repeating a progress row", async () => {
  serve({ ...ready, availableActions: [], evaluationProviders: ["F5"] }, {
    evaluationJobs: { a: { ...job, provider: "F5", status: "pending" } },
  });
  const steps = await screen.findByRole("list", { name: "Workflow: Evaluating" });
  expect(steps.querySelector('[aria-current="step"]')?.textContent).toContain("EvaluatingF5");
  expect(screen.queryByRole("list", { name: "Provider progress" })).toBeNull();
  expect(screen.getAllByText("Evaluating")).toHaveLength(1);
});

it.each(["NeMo", "F5"] as const)("explains custom format exclusions when reviewing the %s candidate", async provider => {
  const run = previousMockRun("Guardrail");
  run.evidence!.source = provider;
  const excluded = provider === "F5" ? "NeMo" : "F5";
  const record = { ...ready, provider, evaluationProviders: [provider], availableActions: ["request"], status: "TEST PASSED" as const,
    config: { ...ready.config!, scannerType: "custom" as const, content: provider === "F5" ? "Block secrets" : "{}" },
    runs: [run], evaluationCurrent: true, providerCandidates: [{ provider, runId: run.id }] };
  serve(record, { sources: ["NeMo", "F5"], actor: { id: "user", name: "User", role: "User", unit: "ISS" } });
  fireEvent.click(await screen.findByRole("button", { name: "Review results" }));
  const table = within(screen.getByRole("table", { name: "Provider comparison" }));
  expect(table.getByRole("radio", { name: excluded }).hasAttribute("disabled")).toBe(true);
  expect(table.getByRole("radio", { name: provider }).hasAttribute("disabled")).toBe(false);
  const row = table.getByText("Not supported").closest("tr")!;
  expect(row.textContent).toContain("only supported by " + provider);
  expect(row.textContent).not.toContain("%");
  expect(table.getByText(/Passed · Simulated/)).toBeTruthy();
});

it("does not invent an unsupported provider when just one integration is configured", async () => {
  serve({ ...ready, evaluationProviders: ["F5"], config: { ...ready.config!, scannerType: "custom" } }, { sources: ["F5"] });
  const action = await screen.findByRole("button", { name: "Go Evaluate" });
  expect(action.querySelector("svg")).toBeNull();
  fireEvent.click(action);
  const dialog = within(await screen.findByRole("dialog", { name: "Evaluate Guardrail" }));
  expect((await dialog.findByRole("button", { name: "Evaluate" })).querySelector("svg")).toBeNull();
  expect(dialog.queryByText(/Not supported/)).toBeNull();
});

it("never falls back to local examples when the configured Evaluation service is offline", async () => {
  const { commands } = serve(ready, {}, true);
  fireEvent.click(await screen.findByRole("button", { name: "Go Evaluate" }));
  expect(await screen.findByText("Evaluation is offline.")).toBeTruthy();
  expect(screen.queryByText(/Should block|Examples|Evaluation target/i)).toBeNull();
  expect(commands).toHaveLength(0);
});

it.each([
  { accessMode: "authenticated" },
  { accessMode: "demo", independentEvaluation: false, evaluationMockAvailable: false },
  { accessMode: "demo", independentEvaluation: false, evaluationMockAvailable: true, evaluationMock: false },
])("does not offer local testing without a real Evaluation URL in $accessMode mode", async config => {
  const { commands } = serve(ready, config, true);
  fireEvent.click(await screen.findByRole("button", { name: "Go Evaluate" }));
  expect(await screen.findByText("Evaluation is offline.")).toBeTruthy();
  expect(screen.queryByText(/Should block|Examples|Evaluation target/i)).toBeNull();
  expect(commands).toHaveLength(0);
});

it("does not infer workflow permissions from a Tech role, a local port or past evidence", async () => {
  const { commands } = serve({ ...ready, availableActions: [] }, {
    accessMode: "demo", upstreams: { f5: { host: "127.0.0.1:18098", local: true } },
  });
  expect(await screen.findByRole("list", { name: "Workflow: Evaluation ready" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Evaluate|Configure|Deploy/ })).toBeNull();
  expect(commands).toHaveLength(0);
});

it("shows the connected job to the Profile owner instead of the ready message", async () => {
  window.history.replaceState(null, "", "/v3/guardrails#Profile/repository/control");
  serve({ ...ready, kind: "Profile" }, {
    actor: { id: "user", name: "Author", role: "User", unit: "ISS" },
    evaluationJobs: { a: { ...job, provider: "NeMo", status: "pending" } },
  });
  const progress = await screen.findByRole("list", { name: "Workflow: Evaluating" });
  expect(progress.querySelector('[aria-current="step"]')?.textContent).toContain("EvaluatingNeMo");
  expect(screen.queryByText("Ready for Tech")).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit Profile" })).toBeNull();
});

it("keeps evaluation in the Tech detail and opens the drawer without starting a run", async () => {
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/repository/");
  const { commands } = serve(ready);
  const view = await screen.findByRole("button", { name: "View Sensitive data" });
  expect(view.textContent).toBe("View");
  expect(screen.queryByRole("button", { name: /Go Evaluate/ })).toBeNull();
  fireEvent.click(view);
  fireEvent.click(await screen.findByRole("button", { name: "Go Evaluate" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Evaluate Guardrail" }));
  expect(await dialog.findByLabelText("Dataset")).toBeTruthy();
  expect(commands).toHaveLength(0);
});

it.each(["Guardrail", "Profile"] as const)("only lets Tech deploy a signed %s from its detail", async kind => {
  window.history.replaceState(null, "", "/v3/guardrails#" + kind + "/repository/");
  const signed = { ...ready, kind, availableActions: ["deploy"], status: "SIGNED OFF" as const, evaluationCurrent: true };
  const { commands } = serve(signed, { evaluationJobs: { a: { ...job, provider: "F5", status: "pending" } } });
  const view = await screen.findByRole("button", { name: "View Sensitive data" });
  expect(screen.queryByRole("button", { name: "Deploy" })).toBeNull();
  fireEvent.click(view);
  fireEvent.click(await screen.findByRole("button", { name: "Deploy" }));
  await waitFor(() => expect(commands).toHaveLength(1));
  expect(commands[0]).toMatchObject({ type: "action", action: "deploy", id: ready.id, expectedRevision: 3 });
});

it("opens Configure instead of offering a run on a signed record with missing configuration", async () => {
  const { config: _config, ...legacy } = ready;
  const signed = { ...legacy, availableActions: ["implement"], status: "SIGNED OFF" as const, evaluationCurrent: false };
  const { commands } = serve(signed);
  expect((await screen.findByRole("button", { name: "Deploy" })).hasAttribute("disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Evaluate" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(await screen.findByRole("dialog", { name: "Tech Configuration" })).toBeTruthy();
  expect(commands).toHaveLength(0);
});

function previousMockRun(kind: Entity["kind"]): Run {
  return {
    id: "previous", version: 2, configurationRevision: 3, base: null, dataset: "Simulated suite",
    passed: true, start: ready.updated, end: ready.updated, cases: 1, tester: "IT Admin",
    snapshot: { schemaVersion: 1, evaluationMode: "mock", candidateId: "old", targetId: "suite", targetVersion: 1, configRevision: "rev2",
      matched: 1, mismatches: 0, errors: 0, datasets: [], bindings: [], benchmarks: [] },
    evidence: { source: "NeMo", status: "passed", failureReason: null, results: [
      { caseId: "c1", expectedDecision: "block", actualDecision: "block", passed: true },
    ] },
    ...(kind === "Profile" && { report: {
      metrics: { accuracy: 100, precision: 1, recall: 1, f1: 1, falsePositiveRate: 0, p95LatencyMs: 206 },
      guardrailBreakdown: [], interaction: { multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: 0 },
    } }),
  };
}

it.each([
  ["Guardrail", "User"], ["Profile", "User"], ["Guardrail", "IT Admin"], ["Profile", "IT Admin"],
] as const)("shows %s as ready for %s after switching to Real and keeps the Mock report read-only", async (kind, role) => {
  window.history.replaceState(null, "", "/v3/guardrails#" + kind + "/repository/");
  const stale = { ...ready, kind, availableActions: role === "IT Admin" ? ["evaluate"] : [], status: "TEST PASSED" as const, effectiveStatus: "TEST READY" as const,
    evaluationCurrent: false, canReviewProviders: true, runs: [previousMockRun(kind)],
    providerCandidates: [{ provider: "NeMo", runId: "previous" }] };
  const { commands } = serve(stale, {
    actor: { id: "user", name: "User", role, unit: "ISS" }, accessMode: "authenticated", evaluationMock: false,
    bindings: { "control@2": { validatedRunId: "previous", policyId: "p", revision: 4 } },
  });
  const view = await screen.findByRole("button", { name: "View Sensitive data" });
  expect(screen.getByText("Evaluation ready")).toBeTruthy();
  fireEvent.click(view);
  const steps = screen.getByRole("list", { name: "Workflow: Evaluation ready" });
  expect(steps.querySelector('[aria-current="step"]')?.textContent).toContain("Evaluation ready");
  expect(screen.getAllByText("Evaluation ready")).toHaveLength(2);
  expect(!!screen.queryByRole("button", { name: "Re-evaluate" })).toBe(role === "IT Admin");
  if (role === "User") expect(screen.getByText(/Waiting for Tech to evaluate this revision/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View results" }));
  const results = within(await screen.findByRole("dialog", { name: kind + " results" }));
  expect(results.getByText("Mock Evaluation")).toBeTruthy();
  expect(results.queryByRole("button", { name: /Request sign-?off/i })).toBeNull();
  expect(results.queryByRole("table", { name: "Provider comparison" })).toBeNull();
  expect(commands).toHaveLength(0);
});

it("leaves an obsolete request pending for rejection, with read-only history and no approval", async () => {
  const request = { ...ready, availableActions: ["reject"], evaluationCurrent: false, status: "SIGNOFF REQUESTED" as const, runs: [previousMockRun("Guardrail")] };
  const { commands } = serve(request, {
    actor: { id: "admin", name: "Approver", role: "User Admin", unit: "ISS" }, evaluationMock: false,
    bindings: { "control@2": { validatedRunId: "previous", policyId: "p", revision: 4 } },
  });
  expect(await screen.findByRole("list", { name: "Workflow: Sign-off requested" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "View results" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review for sign-off" }));
  expect(screen.getByRole("button", { name: "Approve revision" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Reject" }).hasAttribute("disabled")).toBe(false);
  expect(commands).toHaveLength(0);
});

it("keeps Deploy disabled and lets Tech evaluate again after the evaluator changed", async () => {
  const run = { id: "approved", version: 2, configurationRevision: 3, base: null, dataset: "Old suite",
    passed: true, start: ready.updated, end: ready.updated, cases: 1, tester: "IT Admin" as const,
    snapshot: { schemaVersion: 1 as const, candidateId: "old", targetId: "suite", targetVersion: 1, configRevision: "rev2",
      matched: 1, mismatches: 0, errors: 0, datasets: [], bindings: [], benchmarks: [] },
    evidence: { source: "NeMo" as const, status: "passed", failureReason: null, results: [
      { caseId: "c1", expectedDecision: "block", actualDecision: "block", passed: true },
    ] } };
  const signed = { ...ready, status: "SIGNED OFF" as const, evaluationCurrent: false, runs: [run] };
  const { commands } = serve(signed, { bindings: { "control@2": { validatedRunId: "approved", policyId: "p", revision: 4 } } });
  const deploy = await screen.findByRole("button", { name: "Deploy" });
  expect(deploy.hasAttribute("disabled")).toBe(true);
  fireEvent.click(deploy);
  expect(screen.getByText(/request a new sign-off before deploying/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Re-evaluate" }));
  expect(await screen.findByRole("dialog", { name: "Re-evaluate Guardrail" })).toBeTruthy();
  expect(commands).toHaveLength(0);
});

it("resolves Profile coverage from deployed versions including mixed input and output bindings", () => {
  const input = { ...ready, provider: "F5" as const, deployed: 1, version: 2,
    config: { ...ready.config!, direction: "both" as const }, revisions: { 1: ready } };
  const output = { ...ready, provider: "F5" as const, id: "response", deployed: 1, version: 1,
    config: { ...ready.config!, direction: "response" as const } };
  const profile = { ...ready, kind: "Profile" as const, refs: [input.id] };
  const state = { entities: [input, output], audit: [] };
  expect(evaluationDirection(profile, state, {})).toBe("request");
  expect(evaluationDirection({ ...profile, refs: [input.id, output.id] }, state, {})).toBe("both");
  expect(evaluationDirection(profile, { entities: [{ ...input, provider: "NeMo" }], audit: [] },
    { "control@1": { rails: ["output"] } })).toBe("response");
});

it.each(["NeMo", "F5"] as const)("uses the Profile's pinned %s direction unless an upgrade is requested", provider => {
  const rule = { ...ready, provider, deployed: 2, config: { ...ready.config!, direction: "response" as const } };
  const item = { ...ready, id: "profile", provider, kind: "Profile" as const, deployed: 1, refs: [rule.id], deployedRefs: [rule.id] };
  const state = { entities: [rule], audit: [] };
  const bindings = { "profile@1": { publishedRefs: { control: {
    policyId: "policy", policyVersion: "revision-one", enabledRuleIds: [], enabledRails: ["input"],
    ...(provider === "F5" && { f5: { id: "policy", version: "revision-one", direction: "request", enabled: true, blocking: true, mode: "block" } as const }),
  } } } };
  expect(evaluationDirection(item, state, bindings)).toBe("request");
  expect(evaluationDirection({ ...item, upgradeRefs: [rule.id] }, state, bindings)).toBe("response");
});

it("keeps a valid report visible when the reviewer cannot approve their own request", async () => {
  const { commands } = serve({ ...ready, status: "SIGNOFF REQUESTED", availableActions: ["reject"],
    evaluationCurrent: true, runs: [previousMockRun("Guardrail")] }, {
    actor: { id: "author", name: "Author", role: "User Admin", unit: "ISS" }, evaluationMock: true,
    bindings: { "control@2": { validatedRunId: "previous" } },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Review for sign-off" }));
  const dialog = within(screen.getByRole("dialog", { name: "Review Guardrail for sign-off" }));
  expect(dialog.getByText(/independent approver/)).toBeTruthy();
  expect(dialog.getAllByText("Simulated suite").length).toBeGreaterThan(0);
  expect(dialog.getByRole("button", { name: "Approve revision" }).hasAttribute("disabled")).toBe(true);
  expect(commands).toHaveLength(0);
});

it.each(["approve", "reject"])("lets the Approver %s only the submitted report in the review dialog", async decision => {
  const run = { id: "chosen", version: 2, configurationRevision: 3, base: null, dataset: "Selected suite",
    passed: true, start: ready.updated, end: ready.updated, cases: 1, tester: "IT Admin" as const,
    snapshot: { schemaVersion: 1 as const, candidateId: "b", targetId: "suite", targetVersion: 1, configRevision: "rev2",
      matched: 1, mismatches: 0, errors: 0, datasets: [], bindings: [], benchmarks: [] },
    evidence: { source: "NeMo" as const, status: "passed", failureReason: null, results: [
      { caseId: "c1", expectedDecision: "block", actualDecision: "block", passed: true },
    ] } };
  const { commands } = serve({ ...ready, availableActions: ["approve", "reject"], evaluationCurrent: true, status: "SIGNOFF REQUESTED",
    runs: [{ ...run, id: "other", dataset: "Other suite" }, run] }, {
    actor: { id: "reviewer", name: "Reviewer", role: "User Admin", unit: "ISS" },
    bindings: { "control@2": { validatedRunId: "chosen", policyId: "p", revision: 4 } },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Review for sign-off" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Review Guardrail for sign-off" }));
  expect(dialog.getAllByText("Selected suite").length).toBeGreaterThan(0);
  expect(dialog.queryByText("Other suite")).toBeNull();
  expect(commands).toHaveLength(0);
  if (decision === "reject") {
    fireEvent.click(dialog.getByRole("button", { name: "Reject" }));
    const submit = dialog.getByRole("button", { name: "Confirm rejection" });
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.change(dialog.getByLabelText("Reason for rejection"), { target: { value: "Needs review" } });
    fireEvent.click(submit);
  } else fireEvent.click(dialog.getByRole("button", { name: "Approve revision" }));
  await waitFor(() => expect(commands[0]).toMatchObject({
    id: "control", action: decision, expectedRevision: 3, ...(decision === "reject" && { reason: "Needs review" }),
  }));
});

it.each(["pending", "failed"])("allows the User to select F5 evidence when NeMo is %s", async status => {
  const item = { ...ready, availableActions: ["request"], evaluationCurrent: true, status: "TEST PASSED" as const, provider: "F5" as const, sourceInstanceId: "f5",
    canReviewProviders: true, providerCandidates: [{ provider: "F5", runId: "completed" }],
    runs: [{ id: "completed", version: 2, configurationRevision: 3, base: null, dataset: "Privacy suite",
      passed: true, start: ready.updated, end: ready.updated, cases: 1, tester: "IT Admin" as const,
      snapshot: { schemaVersion: 1 as const, evaluationMode: "mock" as const, candidateId: "b", targetId: "suite", targetVersion: 1, configRevision: "rev2",
        matched: 1, mismatches: 0, errors: 0, datasets: [], bindings: [], benchmarks: [] },
      evidence: { source: "F5" as const, status: "passed", failureReason: null, results: [
        { caseId: "c1", expectedDecision: "block", actualDecision: "block", passed: true },
      ] } }],
  };
  const { commands } = serve(item, {
    evaluationMock: true,
    actor: { id: "user", name: "Author", role: "User", unit: "ISS" },
    evaluationJobs: { a: { ...job, provider: "NeMo", status }, b: { ...job, provider: "F5", status: "done" } },
    bindings: { "control@2": { validatedRunId: "completed", f5: { sourceId: "f5", scannerId: "id", versionId: "version" } } },
  });
  const review = await screen.findByRole("button", { name: "Review results" });
  const workflow = screen.getByRole("list", { name: status === "pending" ? "Workflow: Evaluating" : "Workflow: Evaluation completed" });
  expect(workflow.querySelector('[aria-current="step"]')?.textContent).toContain(status === "pending" ? "Evaluating" : "Evaluation completed");
  expect(screen.getByText("ID · control").textContent).not.toContain("Revision 2");
  fireEvent.click(review);
  const results = within(await screen.findByRole("dialog", { name: "Guardrail results" }));
  expect(results.getByRole("radio", { name: "NeMo" }).hasAttribute("disabled")).toBe(true);
  expect(results.getByRole("radio", { name: "No suitable provider" }).hasAttribute("disabled")).toBe(status === "pending");
  expect(results.getByRole("table", { name: "Provider comparison" }).textContent).not.toContain("%");
  expect(results.getByRole("table", { name: "Provider comparison" }).textContent).toContain("Simulated");
  expect(!!results.queryByText(/wait to compare both providers/)).toBe(status === "pending");
  expect(results.queryByText(/Case details/i)).toBeNull();
  fireEvent.click(results.getByRole("radio", { name: "F5" }));
  fireEvent.click(results.getByRole("button", { name: "Request Signoff" }));
  fireEvent.click(results.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(commands[0]).toMatchObject({ action: "request", provider: "F5", reviewRunId: "completed" }));
});

it("leaves provider-specific regex validation to the individual engines", async () => {
  const onSave = vi.fn(async () => {});
  render(<LiveConfigurationSheet item={ready} sources={["NeMo", "F5"]} busy={false} rejection={undefined} stale={false} onClose={vi.fn()} onSave={onSave} />);
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  expect(onSave).toHaveBeenCalledWith(ready.config, expect.any(Function));
});
