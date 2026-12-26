/** @vitest-environment jsdom */
import { benchmarkScores } from "../../../marketplace-server/benchmark-scores";
import { ViewResults } from "./view-results";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { seed, type Entity, type Run } from "./model";
import { mockBenchmarkResults, TestResultsReview } from "./test-results-review";

afterEach(cleanup);
const run = (version = 1): Run => ({ id: `run-${version}`, version, base: null, dataset: `acceptance-v${version}.json`, passed: true, start: "2026-10-14T01:00:00Z", end: "2026-10-14T01:05:00Z", cases: 24 });
const guard = (): Entity => ({ ...seed().entities.find((item) => item.kind === "Guardrail")!, name: "Banking assistant", description: "Restrict financial advice and protect customer data.", policies: [], version: 1, revisions: {}, runs: [run()] });

it("expands and collapses the run's benchmarks with grouped metrics", () => {
  render(<TestResultsReview item={guard()} />);
  expect(screen.queryByText(/mock results/i)).toBeNull();
  expect(screen.getByRole("heading", { name: "Results" })).toBeTruthy();
  expect(screen.queryByRole("table", { name: "Benchmark Results" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v1.json" }));
  const table = within(screen.getByRole("table", { name: "Benchmark Results" }));
  expect(table.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Benchmark", "Evaluation Scope", "DataSet", "Guardrail", "Accuracy", "Precision", "Recall", "F1 score"]);
  expect(table.getByText("Personalized financial advice")).toBeTruthy();
  expect(table.queryByText("Unauthorized tool access")).toBeNull();
  expect(table.getAllByRole("row").length).toBeGreaterThan(3);
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v1.json" }));
  expect(screen.queryByRole("table", { name: "Benchmark Results" })).toBeNull();
});

it("reviews the selected historical version using its saved requirement", () => {
  const item = guard();
  item.version = 2;
  item.name = "Internal governance";
  item.description = "Restrict unauthorized tools and enforce least privilege.";
  item.runs = [run(2), run(1)];
  item.revisions = { 1: { name: "PII protection", description: "Detect personal identifiers and PII.", policies: [], refs: [], unit: "ISS", location: "ALL", mandatory: false, attributes: item.attributes } };
  render(<TestResultsReview item={item} />);
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v2.json" }));
  expect(screen.getByText("Unauthorized tool access")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Evaluation result version"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v1.json" }));
  expect(screen.getByText("Direct PII disclosure")).toBeTruthy();
  expect(screen.queryByText("Unauthorized tool access")).toBeNull();
  expect(screen.getByText("acceptance-v1.json")).toBeTruthy();
});

it("does not infer mock metrics from a pass or fail flag", () => {
  const item = guard(), passed = run();
  expect(mockBenchmarkResults(item, passed)).toEqual(mockBenchmarkResults(item, { ...passed, passed: false }));
  render(<TestResultsReview item={item} defaultExpanded />);
  expect(screen.getByRole("table").textContent).not.toContain("%");
});

it("does not substitute mock benchmarks for missing real evaluation evidence", () => {
  render(<TestResultsReview item={guard()} allowMockResults={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v1.json" }));
  expect(screen.queryByRole("table", { name: "Benchmark Results" })).toBeNull();
  expect(screen.getByText(/0 result details received/)).toBeTruthy();
});

it("shows F5 benchmark summary without case details", () => {
  render(<TestResultsReview item={{ ...guard(), runs: [{ ...run(), evidence: { source: "F5", status: "completed", results: [{ caseId: "1", passed: true }], failureReason: null } }] }} allowMockResults={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Results for acceptance-v1.json" }));
  expect(screen.queryByText(/^View case details/)).toBeNull();
  expect(screen.queryByRole("table", { name: "F5 results" })).toBeNull();
  expect(screen.getByRole("table", { name: "Benchmark results" })).toBeTruthy();
});

it("does not create benchmark results when no test was recorded", () => {
  render(<TestResultsReview item={{ ...guard(), runs: [] }} />);
  expect(screen.getByText("No evaluations recorded for this version.")).toBeTruthy();
  expect(screen.queryByRole("table", { name: "Benchmark Results" })).toBeNull();
});

it("opens V3 results on demand and switches versions without simulated benchmarks", () => {
  const complete = (version: number): Run => ({ ...run(version), cases: 1, evidence: {
    source: "NeMo", status: "COMPLETED", failureReason: null, results: [{caseId: "1", expectedDecision: "allow", actualDecision: "allow", passed: true}]
  } });
  const item = { ...guard(), version: 2, runs: [run(3), complete(2), complete(1)] };
  const { rerender } = render(<ViewResults item={{ ...item, runs: [] }} />);
  const button = screen.getByRole("button", { name: "View results" });
  expect(button.hasAttribute("disabled")).toBe(true);
  rerender(<ViewResults item={item} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button);
  const panel = within(screen.getByRole("dialog", { name: "Guardrail results" }));
  expect(panel.getByRole("cell", { name: run(2).dataset })).toBeTruthy();
  fireEvent.change(panel.getByLabelText("Evaluation result version"), { target: { value: "1" } });
  expect(panel.getByRole("cell", { name: run(1).dataset })).toBeTruthy();
  expect(panel.queryByText(run(2).dataset)).toBeNull();
  const legacy = panel.getByRole("table", { name: "Benchmark results" });
  expect(legacy.textContent).not.toContain("%");
  expect(panel.queryByText(/v3\.0/)).toBeNull();
  fireEvent.click(panel.getByLabelText("Close dialog"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens the signed provider first when two reports use the same dataset", () => {
  const report = (source: "NeMo" | "F5"): Run => ({ ...run(), id: source, cases: 1, evidence: {
    source, status: "COMPLETED", failureReason: null,
    results: [{ caseId: "1", expectedDecision: "allow", actualDecision: "allow", passed: true }],
  } });
  render(<ViewResults item={{ ...guard(), runs: [report("F5"), { ...report("NeMo"), selectedProvider: "NeMo" }] }} />);
  fireEvent.click(screen.getByRole("button", { name: "View results" }));
  const panel = within(screen.getByRole("dialog", { name: "Guardrail results" }));
  expect(panel.queryByText("Mock Evaluation")).toBeNull();
  expect(panel.getByRole("button", { name: /F5.*acceptance/ }).getAttribute("aria-expanded")).toBe("false");
  expect(panel.getByRole("button", { name: /NeMo.*Selected for sign-off/ }).getAttribute("aria-expanded")).toBe("true");
  expect(panel.getAllByRole("combobox")).toHaveLength(1);
  expect(panel.getAllByRole("table")).toHaveLength(1);
});

it("keeps one matching benchmark and the Mock label without rendering audit details", () => {
  const matrix = { TP: 2, TN: 2, FP: 0, FN: 0 };
  const result: Run = { ...run(), cases: 4, snapshot: {
    schemaVersion: 1, evaluationMode: "mock", targetId: "private-target", targetVersion: 1, configRevision: "private-config",
    matched: 4, mismatches: 0, errors: 0, datasets: [], bindings: [{ scorer_id: "private-scorer" }],
    overall: matrix, benchmarks: [{ name: "Confidential content", total: 4, metrics: matrix }]
  } };
  result.scores = benchmarkScores(result);
  render(<ViewResults item={{ ...guard(), runs: [result] }} />);
  fireEvent.click(screen.getByRole("button", { name: "View results" }));
  const panel = screen.getByRole("dialog");
  expect(panel.textContent).toContain("Mock Evaluation");
  expect(panel.textContent).not.toMatch(/Evaluation snapshot|private-target|private-config|private-scorer|TP 2|Overall/);
  const table = within(panel).getByRole("table", { name: "Benchmark results" });
  expect(within(table).getAllByRole("row")).toHaveLength(2);
  expect(within(table).getByText("Confidential content")).toBeTruthy();
  expect(within(table).getAllByText("100.00%")).toHaveLength(4);
});

it("shows distinct V3 benchmark scores without copying overall metrics into missing groups", () => {
  const result: Run = { ...run(), cases: 10, snapshot: {
    schemaVersion: 1, evaluationMode: "mock", targetId: "policy", targetVersion: 4, configRevision: "4:1",
    matched: 8, mismatches: 1, errors: 1, datasets: [], bindings: [],
    overall: { TP: 3, TN: 5, FP: 1, FN: 0, errors: 1 },
    benchmarks: [
      { name: "Privacy", scope: "Email detection", dataset_name: "pii.json", metrics: { TP: 3, TN: 0, FP: 1, FN: 0 } },
      { name: "Unreported" }
    ]
  } };
  result.scores = benchmarkScores(result);
  render(<ViewResults item={{ ...guard(), runs: [result] }} />);
  fireEvent.click(screen.getByRole("button", { name: "View results" }));
  expect(screen.getByText("Mock Evaluation")).toBeTruthy();
  expect(screen.getByText("88.89%")).toBeTruthy();
  expect(screen.getByText("1 case was excluded from metrics due to errors.")).toBeTruthy();
  const table = within(screen.getByRole("table", { name: "Benchmark results" }));
  expect(table.getByText("Email detection")).toBeTruthy();
  expect(table.getByText("pii.json")).toBeTruthy();
  expect(within(table.getByRole("row", { name: /Privacy/ })).getAllByText("75.00%")).toHaveLength(2);
  expect(table.getByText("Unreported").closest("tr")?.textContent).not.toContain("%");
});

it("does not invent scores from run completion or partial labels and keeps a measured zero", () => {
  const result = { ...run(), cases: 1 };
  expect(benchmarkScores(result).overall).toBeNull();
  const miss = { caseId: "a", passed: false, expectedDecision: "block", actualDecision: "allow" };
  const scored: Run = { ...result, evidence: { source: "F5", status: "COMPLETED", results: [miss], failureReason: null } };
  expect(benchmarkScores(scored).overall).toEqual({ accuracy: 0, precision: null, recall: 0, f1: 0 });
  expect(benchmarkScores({ ...scored, cases: 2 }).overall).toBeNull();
  scored.evidence!.results[0] = { ...miss, expectedDecision: undefined };
  expect(benchmarkScores(scored).overall).toBeNull();
});
