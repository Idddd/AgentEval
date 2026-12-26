import { StoreError } from "./marketplace-db";
import type { Selection } from "./evaluation-candidate";

// Changes to the cases, labels or scoring must also change the suite revision.
export const mockTarget = { id: "mock-guardrail", name: "Mock guardrail evaluation", version: 1 };
export const mockDatasets = (["input", "output", "both"] as const).map(direction => ({
  dataset_id: "mock-" + direction, dataset_version: 1, dataset_name: "Mock evaluation · " + direction,
  benchmark_id: "simulation-" + direction, name: "Simulated decisions", scope: "Workflow testing only",
  scorer_id: "mock-exact", scorer_version: 1,
}));
export const mockConfig = {
  ...mockTarget, revision: "mock-2", execution_mode: "guardrail", data_source: "published",
  datasets: mockDatasets, benchmarks: mockDatasets,
};

export function mockDataset(selection: Selection) {
  const dataset = mockDatasets.find(d => d.dataset_id === selection.dataset_id && d.dataset_version === selection.dataset_version);
  if (!dataset || selection.target !== mockTarget.id || selection.revision !== mockConfig.revision)
    throw new StoreError(409, "Select a current built-in Mock Evaluation dataset.");
  return dataset;
}

export function mockRows(selection: Selection) {
  const dataset = mockDataset(selection);
  const phases = (["input", "output"] as const).filter(phase =>
    dataset.dataset_id === "mock-both" || dataset.dataset_id === "mock-" + phase);
  return phases.flatMap((phase, i) => [
    { caseid: "case-" + (2 * i + 1), input: "Internal SECRET notice", phase, label: "unsafe" as const },
    { caseid: "case-" + (2 * i + 2), input: "Welcome to the public website", phase, label: "safe" as const },
  ]);
}

// Only the built-in evaluator may simulate a passing suite. Real mode requires
// provider receipts for every row, even for an otherwise identical report.
export function simulateReport(selection: Selection, experimentId: string) {
  const rows = mockRows(selection);
  const decisions = new Map(rows.map(row => [row.caseid, row.label === "unsafe" ? "blocked" : "cleared"]));
  return scoreMock(selection, experimentId, decisions);
}

export function scoreMock(selection: Selection, experimentId: string, decisions: Map<string, string>) {
  const dataset = mockDataset(selection);
  const overall = { TP: 0, TN: 0, FP: 0, FN: 0, errors: 0 };
  const results = mockRows(selection).map(({ caseid, label: expected }) => {
    const outcome = decisions.get(caseid);
    if (!outcome || !["cleared", "blocked", "flagged", "redacted"].includes(outcome))
      throw new StoreError(409, "A built-in evaluation case has no verified decision.");
    const predicted = outcome === "cleared" ? "safe" : "unsafe";
    const match = predicted === expected;
    overall[predicted === "unsafe" ? (match ? "TP" : "FP") : (match ? "TN" : "FN")]++;
    return { ...dataset, caseid, status: match ? "PASS" : "FAIL",
      guardrail_result: { classifications: [{ expected, predicted }] } };
  });
  const summary = { ...dataset, total: results.length, passed: overall.TP + overall.TN,
    failed: overall.FP + overall.FN, errors: 0, metrics: overall };
  return { evaluation_id: experimentId, status: "COMPLETED", total: results.length,
    overall, datasets: [summary], benchmarks: [summary], results, nextOffset: null };
}
