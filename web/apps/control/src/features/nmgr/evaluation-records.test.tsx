/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvaluationRecords, evaluationRecordStatus, evaluationRecords } from "./evaluation-records";
import type { Entity, Run } from "./model";

afterEach(() => cleanup());

const snapshot = {
  schemaVersion: 1 as const, targetId: "guard-one", targetVersion: 1, configRevision: "1",
  matched: 1, mismatches: 0, errors: 0, bindings: [], datasets: [], benchmarks: [],
};

function guardrail(runs: Run[], patch: Partial<Entity> = {}): Entity {
  return {
    id: "guard-one", kind: "Guardrail", name: "Sensitive data filter", description: "Filter sensitive data",
    unit: "ISS", location: "ALL", custodian: "Author", approver: "Approver", mandatory: false, provider: "NeMo",
    status: "TEST PASSED", version: 2, deployed: 1, updated: "2026-12-24T10:00:00Z", policies: [], refs: [], deployedRefs: [],
    attributes: { bu: "ALL", agent: "ALL", data: "ALL" }, runs, mode: "Normal", threshold: 5, ...patch,
  };
}

function run(id: string, patch: Partial<Run> = {}): Run {
  const start = patch.start ?? "2026-12-24T09:00:00Z";
  const end = patch.end ?? start.replace(":00Z", ":05Z");
  return {
    id, version: 2, base: 1, dataset: `Suite ${id}`, passed: true, start, end, cases: 1, configurationRevision: 2,
    evidence: { source: "NeMo", status: "passed", failureReason: null,
      results: [{ caseId: "case-1", passed: true, expectedDecision: "block", actualDecision: "block" }] },
    snapshot, ...patch,
  } as Run;
}

describe("Evaluation Records", () => {
  it("renders V2-style columns, version filter and five-record pagination", () => {
    const runs = Array.from({ length: 6 }, (_, index) =>
      run(`run-${index + 1}`, { version: index < 3 ? 2 : 1, start: `2026-12-24T09:0${index}:00Z`, dataset: `Suite ${index + 1}` }));
    render(<EvaluationRecords item={guardrail(runs)} />);
    const table = screen.getByRole("table", { name: "Evaluation Records" });
    expect(within(table).getByRole("columnheader", { name: "Evaluation" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "Status" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "Start Time" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "End Time" })).toBeTruthy();
    expect(within(table).getByRole("columnheader", { name: "Last Updated" })).toBeTruthy();
    expect(within(table).getAllByRole("row")).toHaveLength(6);
    expect(screen.getByText("6 records")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText("2 / 2")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Evaluation record version"), { target: { value: "1" } });
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    expect(within(table).getByText("Suite 4")).toBeTruthy();
    expect(within(table).queryByText("Suite 1")).toBeNull();
    expect(screen.getByText("3 records")).toBeTruthy();
  });

  it("separates a verified case mismatch from an execution failure in evaluation history", () => {
    const report = run("mismatch", {
      passed: false,
      snapshot: { ...snapshot, evaluator: "Evaluate", candidateId: "F5-candidate", matched: 0, mismatches: 1 },
      evidence: { source: "F5", status: "failed", failureReason: "Some cases did not match.",
        results: [{ caseId: "case-1", passed: false, expectedDecision: "allow", actualDecision: "block" }] },
    });
    expect(evaluationRecordStatus(report)).toBe("Evaluated");
    expect(report.passed).toBe(false);
    report.snapshot!.errors = 1;
    expect(evaluationRecordStatus(report)).toBe("Failed");
  });

  it("shows an in-flight provider evaluation as Evaluating and reports a completed run as Evaluated", () => {
    const failed = run("failed-run", { passed: false, evidence: { source: "F5", status: "FAILED", failureReason: "Execution error.", results: [] } });
    const item = guardrail([run("passed-run"), failed]);
    const jobs = [
      { id: "pending-job", resourceId: "guard-one", status: "pending" as const, phase: "running", actor: "tech", started: "2026-12-24T11:00:00Z", dataset: "Live suite" },
      { id: "done-job", resourceId: "guard-one", status: "done" as const, phase: "complete", actor: "tech", started: "2026-12-24T10:00:00Z", runId: "passed-run" },
    ];
    expect(evaluationRecords(item, jobs).map(record => record.status)).toEqual(["Evaluating", "Evaluated", "Failed"]);
    expect(evaluationRecordStatus(failed)).toBe("Failed");
    render(<EvaluationRecords item={item} jobs={jobs} onReview={vi.fn()} />);
    const table = screen.getByRole("table", { name: "Evaluation Records" });
    expect(within(table).getByText("Evaluating")).toBeTruthy();
    expect(within(table).getByText("Live suite")).toBeTruthy();
    expect(within(table).getByText("Evaluated")).toBeTruthy();
    expect(within(table).getByText("Failed")).toBeTruthy();
  });

  it("opens a completed record through its dataset name", () => {
    const onReview = vi.fn();
    const item = guardrail([run("review-me", { cases: 3, base: null, dataset: "Uploaded cases" })]);
    render(<EvaluationRecords item={item} onReview={onReview} />);
    expect(screen.getByText("NeMo · Target 2.0 · Base None · 3 cases")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Results for Uploaded cases" }));
    expect(onReview).toHaveBeenCalledWith("review-me");
  });
});
