import { incompleteEvidence } from "./model";
import type { Run } from "./model";
import type { Benchmark } from "../../../marketplace-server/evaluation-snapshot";

export const metricNames = ["Accuracy", "Precision", "Recall", "F1 score"];
export function datasetLabel(run: Run, name = run.dataset) {
  if (run.snapshot?.evaluationMode !== "mock") return name;
  const direction = /^Mock evaluation · (input|output|both)$/i.exec(name)?.[1]?.toLowerCase();
  if (!direction) return name;
  return direction === "both" ? "Input and output" : direction === "input" ? "Input" : "Output";
}
type Metrics = NonNullable<Run["scores"]>["overall"];
export function metricCells(m?: Metrics) {
  return [m?.accuracy, m?.precision, m?.recall, m?.f1].map(value =>
    value == null || !Number.isFinite(value) ? "-" : (value * 100).toFixed(2) + "%");
}

export function BenchmarkSummary({ run }: { run: Run }) {
  const snap = run.snapshot;
  const overall = run.scores?.overall;
  const hasBenchmarks = !!snap?.benchmarks.length;
  const groups: Benchmark[] = hasBenchmarks ? snap!.benchmarks
    : snap?.datasets.length ? snap.datasets : [{ dataset_name: run.dataset }];

  const single = groups.length === 1 ? run.scores?.groups[0] : null;
  const duplicate = overall && single && (groups[0]?.total ?? run.cases) === run.cases &&
    overall.accuracy === single.accuracy && overall.precision === single.precision &&
    overall.recall === single.recall && overall.f1 === single.f1;
  return <div className="nm-score-report space-y-4 border-t p-4">
    <div className="overflow-x-auto">
      <table className="nm-score-table" aria-label="Benchmark results">
        <thead><tr>{["Benchmark", "Evaluation scope", "Dataset", ...metricNames].map(name => <th scope="col" key={name}>{name}</th>)}</tr></thead>
        <tbody>
          {overall && !duplicate && <tr className="font-semibold">
            <td data-field="Benchmark">Overall</td><td data-field="Evaluation scope">All scored cases</td><td data-field="Dataset">{datasetLabel(run)}</td>
            {metricCells(overall).map((value,i) => <td key={i} data-field={metricNames[i]} className="tabular-nums">{value}</td>)}
          </tr>}
          {(hasBenchmarks || snap?.datasets.length || !overall) ? groups.map((b, index) => <tr key={index}>
          <td data-field="Benchmark">{hasBenchmarks ? b.name || "-" : "-"}</td><td data-field="Evaluation scope">{hasBenchmarks ? b.scope || b.description || "-" : "-"}</td>
          <td data-field="Dataset">{datasetLabel(run, b.dataset_name || (!hasBenchmarks && b.name) || b.dataset_id || "-")}{b.dataset_version != null && " · v" + b.dataset_version}</td>
          {metricCells(run.scores?.groups[index]).map((value,i) => <td key={i} data-field={metricNames[i]} className="tabular-nums">{value}</td>)}
        </tr>) : null}</tbody>
      </table>
    </div>
    {!hasBenchmarks && !overall && <p className="nm-muted">{incompleteEvidence(run) ? "Incomplete historical evidence. Run a new evaluation to verify the results." : "Benchmark metrics unavailable for this run."}</p>}
    {!!snap?.errors && <p className="nm-muted">{snap.errors} {snap.errors === 1 ? "case was" : "cases were"} excluded from metrics due to errors.</p>}
  </div>;
}
