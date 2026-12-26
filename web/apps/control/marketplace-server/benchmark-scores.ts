import type { EvaluationCase, Run } from "../src/features/nmgr/model";
import type { Benchmark, Matrix } from "./evaluation-snapshot";

const ratio = (a: number, b: number) => b ? a / b : null;
function scores(m?: Matrix | null) {
  if (!m) return null;
  const { TP, TN, FP, FN } = m;
  if (![TP,TN,FP,FN].every(n => Number.isSafeInteger(n) && n >= 0) || !(TP + TN + FP + FN)) return null;
  return {
    accuracy: ratio(TP + TN, TP + TN + FP + FN),
    precision: ratio(TP, TP + FP),
    recall: ratio(TP, TP + FN),
    f1: ratio(2 * TP, 2 * TP + FP + FN),
  };
}

function fromCases(rows: EvaluationCase[]) {
  const counts = { TP: 0, TN: 0, FP: 0, FN: 0 };
  const positive = (value?: string | null) => {
    switch (value?.trim().toLowerCase()) {
      case "unsafe": case "block": return true;
      case "safe": case "allow": return false;
    }
  };
  for (const row of rows) {
    if (row.status === "ERROR") continue;
    if (row.classifications && row.classifications.length > 1) return;
    const expected = positive(row.expectedDecision), actual = positive(row.actualDecision);
    if (expected === undefined || actual === undefined || (expected === actual) !== row.passed) return;
    counts[expected ? actual ? "TP" : "FN" : actual ? "FP" : "TN"]++;
  }
  return counts;
}

function groupMatrix(b: Benchmark, groups: Benchmark[], rows: EvaluationCase[]) {
  if (b.metrics) return b.metrics;
  const id = b.benchmark_id ?? b.id;
  const sameDataset = (r: EvaluationCase | Benchmark) => !!b.dataset_id && r.dataset_id === b.dataset_id && r.dataset_version === b.dataset_version;
  const unique = groups.filter(sameDataset).length === 1;
  const selected = rows.filter(r => id && r.benchmark_id ? r.benchmark_id === id && (!b.dataset_id || !r.dataset_id || sameDataset(r)) : unique && sameDataset(r));
  if (!selected.length || (b.total != null && selected.length !== b.total)) return;
  if (b.total == null && rows.some(r => r.status !== "ERROR" && !(id && r.benchmark_id) && !(unique && r.dataset_id))) return;
  return fromCases(selected);
}

// Always project from saved evidence. Never query a mutable dataset during review.
export function benchmarkScores(run: Run) {
  const rows = run.evidence?.results ?? [];
  const snap = run.snapshot;
  const complete = rows.length === run.cases && rows.length > 0;
  const groups = snap?.benchmarks.length ? snap.benchmarks : snap?.datasets ?? [];
  const overall = snap?.overall ?? (complete ? fromCases(rows) : undefined);
  return {
    overall: scores(overall),
    groups: groups.map(b => scores(groupMatrix(b, groups, complete ? rows : []))),
  };
}
