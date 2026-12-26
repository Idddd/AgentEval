/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveForm } from "./live-form";
import { currentProfileEvaluation, type Entity, type Run, type State } from "./model";
import { ViewResults } from "./view-results";
import { evaluationRecords } from "./evaluation-records";
import { ProfileDetail } from "./profile-detail";
import { ProfileEvaluationWorkbench } from "./profile-evaluation";
import { WorkflowSteps } from "./studio";

afterEach(() => cleanup());

const updated = "2026-12-17T10:08:41.000Z";
function entity(id: string, kind: "Guardrail" | "Profile", patch: Partial<Entity> = {}): Entity {
  return {
    id, kind, name: id, description: `${id} description`, unit: "ISS", location: "SG", custodian: "Yann GUO", approver: "Feng ZONG",
    mandatory: false, provider: "NeMo", status: "DRAFT", version: 1, deployed: kind === "Guardrail" ? 1 : null, updated, policies: [],
    refs: kind === "Profile" ? ["guard-one", "guard-two"] : [], deployedRefs: [], attributes: { bu: "IBG", agent: "Customer", data: "Personal data" },
    runs: [], mode: "Normal", threshold: 5, ...patch,
  };
}
function stateWith(profile: Entity): State {
  return { entities: [profile, entity("guard-one", "Guardrail", { name: "PII protection" }), entity("guard-two", "Guardrail", { name: "Secret protection" })], audit: [] };
}

function reportRun(passed: boolean): Run {
  return {
    id: "run-one", version: 1, configurationRevision: 0, base: null, dataset: passed ? "Profile acceptance suite" : "uploaded-cases.json",
    datasetSource: passed ? "acceptance-suite" : "custom", passed, start: updated, end: updated, cases: 2, tester: "IT Admin",
    evidence: { source: "NeMo", status: passed ? "passed" : "failed", failureReason: passed ? null : "One or more cases did not pass.",
      results: [
        { caseId: "case-1", name: "Block sensitive data", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, phase: "input" },
        { caseId: "case-2", name: "Allow greeting", policyId: "remote-secret", expectedDecision: "allow", actualDecision: passed ? "allow" : "block", passed, phase: "input", reason: passed ? undefined : "Unexpected block" },
      ] },
    report: {
      metrics: { accuracy: passed ? 100 : 50, precision: passed ? 1 : 0, recall: 1, f1: passed ? 1 : 0, falsePositiveRate: passed ? 0 : 100, p95LatencyMs: 206 },
      guardrailBreakdown: passed ? [] : [],
      interaction: { multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: passed ? 0 : 1 },
    },
  };
}

describe("V3 Profile user workflow", () => {
  it("does not promote missing cases, execution errors, stale revisions or legacy failures to a signable report", () => {
    const run = reportRun(false);
    const profile = entity("profile-one", "Profile", { status: "TEST PASSED", runs: [run] });
    expect(currentProfileEvaluation(profile)).toBe(false);
    run.snapshot = {
      schemaVersion: 1, targetId: "suite", targetVersion: 1, configRevision: "3:4", evaluator: "Evaluate",
      candidateId: "candidate", datasets: [], bindings: [], benchmarks: [], matched: 1, mismatches: 1, errors: 0,
    };
    expect(currentProfileEvaluation(profile)).toBe(true);
    expect(currentProfileEvaluation({ ...profile, configurationRevision: 2 })).toBe(false);
    expect(currentProfileEvaluation({ ...profile, version: 3 })).toBe(false);
    run.snapshot.errors = 1;
    expect(currentProfileEvaluation(profile)).toBe(false);
    run.snapshot.errors = 0;
    run.evidence!.results.pop();
    expect(currentProfileEvaluation(profile)).toBe(false);
    delete run.report;
    expect(currentProfileEvaluation(profile)).toBe(false);
  });
  it("uses the connected Profile snapshot and keeps missing metrics distinct from zero", () => {
    const report = reportRun(true);
    report.snapshot = {
      schemaVersion: 1, targetId: "suite", targetVersion: 2, configRevision: "3:4", evaluator: "Evaluate", candidateId: "provider-run",
      datasets: [], bindings: [], benchmarks: [{ name: "Confidential data", scope: "Input", dataset_name: "Product support", dataset_version: 3 }],
      matched: 2, mismatches: 0, errors: 0, overall: { TP: 1, FP: 0, TN: 1, FN: 0 },
    };
    report.scores = { overall: { accuracy: 1, precision: 1, recall: 1, f1: 1 }, groups: [null] };
    const item = entity("profile", "Profile", { status: "DEPLOYED", deployed: 1, runs: [report] });
    render(<ViewResults item={item} />);
    fireEvent.click(screen.getByRole("button", { name: "View results" }));
    const table = within(screen.getByRole("table", { name: "Benchmark results" }));
    expect(table.getAllByText("100.00%")).toHaveLength(4);
    const group = table.getByRole("row", { name: /Confidential data Input Product support/ });
    expect(within(group).getAllByText("-")).toHaveLength(4);
    expect(screen.getByText("Multiple matches").nextElementSibling?.textContent).toBe("-");
    expect(screen.getByText("False positives").nextElementSibling?.textContent).toBe("0");
  });

  it("opens the acceptance report after release while keeping both internal checks in the API history", () => {
    const report = reportRun(true);
    const checks = ["NeMo profile-version-poll", "NeMo profile-poll"].map(dataset => {
      const check = { ...report, id: dataset, dataset };
      delete check.report;
      delete check.datasetSource;
      return check;
    });
    const item = entity("profile", "Profile", { status: "DEPLOYED", deployed: 1, runs: [...checks, report] });
    expect(evaluationRecords(item).map(row => row.id)).toEqual([report.id]);
    render(<ViewResults item={item} />);
    fireEvent.click(screen.getByRole("button", { name: "View results" }));
    expect(screen.getByRole("row", { name: "Accuracy 100%" })).toBeTruthy();
    expect(screen.queryByText(/profile-(version-)?poll/)).toBeNull();
    expect(item.runs).toHaveLength(3);
  });

  it("offers Save Draft and Save & Request Evaluation in the creation form", async () => {
    const profile = entity("profile-one", "Profile", { status: "DRAFT" });
    const state = stateWith(profile);
    const onSave = vi.fn(async (_draft: { id: string; kind: string; name: string; refs: string[] }, _intent?: string) => {});
    render(<LiveForm kind="Profile" state={state} sources={["NeMo"]} mode="create" controlUnit="ISS" approvers={["Feng ZONG"]} busy={false} onCancel={vi.fn()} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Retail Banking Assistant" } });
    fireEvent.change(screen.getByLabelText("Use case"), { target: { value: "Help customers" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /PII protection/ }));
    expect(screen.getByRole("button", { name: "Save Draft" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]?.[1]).toBe("save");
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ kind: "Profile", name: "Retail Banking Assistant", refs: ["guard-one"] });
    fireEvent.click(screen.getByRole("button", { name: "Save & Request Evaluation" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1]?.[1]).toBe("request-evaluation");
    expect(onSave.mock.calls[1]?.[0].id).toBe(onSave.mock.calls[0]?.[0].id);
  });

  it("saves a Draft and opens the confirmation sheet before sending it to Tech", async () => {
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "DRAFT" });
    const onRequestEvaluation = vi.fn(async () => true), onEdit = vi.fn(), onBack = vi.fn();
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={onBack} onEdit={onEdit} onRequestEvaluation={onRequestEvaluation} onRequestSignoff={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText("Revision v1 · 2 Guardrails")).toBeTruthy();
    expect(screen.queryByText(/^Deployed v/)).toBeNull();
    expect(screen.getByText("Request evaluation to send this configuration to Tech.")).toBeTruthy();
    const workflow = screen.getByRole("list", { name: "Workflow: Draft" });
    expect(within(workflow).getByText("Draft")).toBeTruthy();
    expect(within(workflow).getByText("Evaluation ready")).toBeTruthy();
    expect(within(workflow).getByText("Evaluation completed")).toBeTruthy();
    expect(within(workflow).getByText("Sign-off requested")).toBeTruthy();
    expect(within(workflow).getByText("Signed off")).toBeTruthy();
    expect(within(workflow).getByText("Deployed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Profile" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Request Evaluation" }));
    const sheet = screen.getByRole("dialog", { name: "Request Profile Evaluation" });
    expect(within(sheet).getByText("Review the current revision before confirming this action.")).toBeTruthy();
    expect(within(sheet).getByText("Target v1.0")).toBeTruthy();
    expect(within(sheet).getByText("PII protection")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Send to Tech" }));
    await waitFor(() => expect(onRequestEvaluation).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Request Profile Evaluation" })).toBeNull());
  });

  it("separates the draft rule count from the previous deployment", () => {
    const profile = entity("profile-one", "Profile", { version: 2, deployed: 1, refs: ["guard-one"], deployedRefs: ["guard-one", "guard-two"] });
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={vi.fn()} onEdit={vi.fn()}
      onRequestEvaluation={vi.fn()} onRequestSignoff={vi.fn()} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText("Deployed v1 · 2 Guardrails")).toBeTruthy();
    expect(screen.getByText("Revision v2 · 1 Guardrail")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Secret protection" })).toBeNull();
  });

  it.each([true, false])("permits sign-off with a complete Profile report (all cases matched: %s)", async passed => {
    const run = reportRun(passed);
    if (!passed) run.snapshot = {
      schemaVersion: 1, targetId: "suite", targetVersion: 2, configRevision: "3:4", evaluator: "Evaluate", candidateId: "candidate",
      datasets: [], bindings: [], benchmarks: [], matched: 1, mismatches: 1, errors: 0,
    };
    if (!passed) run.scores = { overall: { accuracy: 0.5, precision: 0.5, recall: 1, f1: 2/3 }, groups: [] };
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST PASSED", configurationRevision: 0, runs: [run] });
    const onRequestSignoff = vi.fn(async () => true);
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={vi.fn()} onEdit={vi.fn()} onRequestEvaluation={vi.fn(async () => true)} onRequestSignoff={onRequestSignoff} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText("Review the results before requesting sign-off.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View results" }));
    const report = screen.getByRole("region", { name: "Profile Results" });
    expect(within(report).getByRole("heading", { name: "Retail Banking Assistant" })).toBeTruthy();
    expect(within(report).getByText("Overall performance")).toBeTruthy();
    for (const label of ["Accuracy", "Precision", "Recall", "F1 score", "False positive rate", "P95 latency"]) expect(within(report).getByText(label)).toBeTruthy();
    expect(within(report).getByText("206 ms")).toBeTruthy();
    expect(within(report).getByText("Guardrail breakdown")).toBeTruthy();
    expect(within(report).getByText("Guardrail interaction")).toBeTruthy();
    expect(within(report).queryByText(/View case details/)).toBeNull();
    const signoff = within(report).getByRole("button", { name: "Request signoff" });
    if (!passed) {
      expect(within(report).getByText("1 of 2 cases did not match the expected outcome.")).toBeTruthy();
      expect(within(report).getAllByText("50.00%").length).toBeGreaterThan(0);
    }
    expect((signoff as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(signoff);
    const confirm = screen.getByRole("dialog", { name: "Confirm sign-off request" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Request Signoff" }));
    await waitFor(() => expect(onRequestSignoff).toHaveBeenCalledTimes(1));
  });

  it("shows a failed report without case details or a sign-off action", () => {
    const run = reportRun(false);
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST FAILED", configurationRevision: 0, runs: [run] });
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={vi.fn()} onEdit={vi.fn()} onRequestEvaluation={vi.fn(async () => true)} onRequestSignoff={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByRole("list", { name: "Workflow: Evaluation failed" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View results" }));
    const report = screen.getByRole("region", { name: "Profile Results" });
    expect(within(report).getByRole("alert").textContent).toContain("Review the evaluation with Tech");
    expect(screen.queryByRole("button", { name: /request sign-?off/i })).toBeNull();
    expect(within(report).queryByText(/View case details/)).toBeNull();
    expect(within(report).queryByText("Unexpected block")).toBeNull();
  });
});

it("names the evaluated Guardrail stage Evaluation completed and keeps Evaluation passed for Profiles", () => {
  const guardrail = entity("guard-one", "Guardrail", { status: "TEST PASSED" });
  const first = render(<WorkflowSteps item={guardrail} />);
  const workflow = screen.getByRole("list", { name: "Workflow: Evaluation completed" });
  expect(within(workflow).getByText("Evaluation completed")).toBeTruthy();
  expect(within(workflow).queryByText("Evaluation passed")).toBeNull();
  first.unmount();
  render(<WorkflowSteps item={entity("profile-one", "Profile", { status: "TEST PASSED" })} />);
  expect(screen.getByRole("list", { name: "Workflow: Evaluation passed" })).toBeTruthy();
  expect(screen.getByText("Evaluation passed")).toBeTruthy();
  expect(screen.queryByText("Deployed")).toBeNull();
});

describe("V3 Profile Evaluation Tech workbench", () => {
  const ready = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST READY", configurationRevision: 0, updated: "2026-12-17T10:08:41.000Z" });
  const draft = entity("profile-two", "Profile", { name: "Other Profile", status: "DRAFT", unit: "RMG", attributes: { bu: "CBG", agent: "Employee", data: "Financial" }, updated: "2026-12-16T08:00:00.000Z" });
  const state = { entities: [ready, draft, ...stateWith(ready).entities.slice(1)], audit: [] };

  it("renders the evaluation sidebar entry and filters Profiles by status, unit and business facets", () => {
    render(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} selectedId="" busy={false} canEvaluate={false} onSelect={vi.fn()} onOpenEvaluation={vi.fn()} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    const list = screen.getByRole("region", { name: "Profile Evaluation" });
    expect(within(list).getByRole("button", { name: "Retail Banking Assistant" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Other Profile" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Status" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "BSU" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Agent type" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Data type" })).toBeTruthy();
    fireEvent.click(within(within(list).getByRole("group", { name: "Status" })).getByLabelText("Draft"));
    expect(within(list).queryByRole("button", { name: "Retail Banking Assistant" })).toBeNull();
    expect(within(list).getByRole("button", { name: "Other Profile" })).toBeTruthy();
    fireEvent.change(within(list).getByLabelText("Search profiles"), { target: { value: "retail" } });
    // The Draft filter is still active, so the ready Retail profile stays hidden.
    expect(within(list).queryByRole("button", { name: "Retail Banking Assistant" })).toBeNull();
  });

  it.each(["NeMo", "F5"] as const)("opens the shared evaluation flow for a %s Profile", provider => {
    const selected = { ...ready, provider };
    const props = {
      items: [selected, draft], state: stateWith(selected), busy: false, onSelect: vi.fn(), onOpenEvaluation: vi.fn(),
      onReconcile: vi.fn(), onOpenGuardrail: vi.fn(),
    };
    const { rerender } = render(<ProfileEvaluationWorkbench {...props} selectedId="" canEvaluate={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Retail Banking Assistant" }));
    expect(props.onSelect).toHaveBeenCalledWith(selected.id);
    fireEvent.click(screen.getByRole("button", { name: "Open Retail Banking Assistant" }));
    expect(props.onSelect).toHaveBeenCalledTimes(2);
    rerender(<ProfileEvaluationWorkbench {...props} selectedId={selected.id} canEvaluate />);
    const side = screen.getByRole("dialog", { name: "Profile Evaluation details" });
    expect(within(side).getByText("Revision v1 · 2 Guardrails")).toBeTruthy();
    expect(within(side).getByText(provider)).toBeTruthy();
    fireEvent.click(within(side).getByRole("button", { name: "Evaluate" }));
    expect(props.onOpenEvaluation).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Dataset")).toBeNull();
    fireEvent.click(within(side).getByRole("button", { name: /Back to Profiles/ }));
    expect(props.onSelect).toHaveBeenLastCalledWith("");
  });

  it("disables evaluation while unavailable or already running and keeps previous reports viewable", () => {
    const selected = { ...ready, runs: [reportRun(true)] };
    const props = {
      items: [selected], state: stateWith(selected), selectedId: selected.id, busy: false,
      onSelect: vi.fn(), onOpenEvaluation: vi.fn(), onReconcile: vi.fn(), onOpenGuardrail: vi.fn(),
    };
    const { rerender } = render(<ProfileEvaluationWorkbench {...props} canEvaluate={false} />);
    const button = screen.getByRole("button", { name: "Evaluate" });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "View results" }).hasAttribute("disabled")).toBe(false);
    rerender(<ProfileEvaluationWorkbench {...props} canEvaluate evaluationJobs={[{
      id: "run-two", resourceId: selected.id, actor: "tech", phase: "run", started: updated, provider: "NeMo", status: "pending",
    }]} />);
    expect(screen.getByText("Evaluating")).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(props.onOpenEvaluation).not.toHaveBeenCalled();
  });

  it("offers re-evaluation when the previous approval has expired", () => {
    const selected = { ...ready, status: "SIGNED OFF" as const, runs: [reportRun(true)] };
    const open = vi.fn();
    render(<ProfileEvaluationWorkbench items={[selected]} state={stateWith(selected)} selectedId={selected.id}
      canEvaluate needsValidation busy={false} onSelect={vi.fn()} onOpenEvaluation={open} onReconcile={vi.fn()} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText(/Evaluate this revision again/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Re-evaluate" }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
