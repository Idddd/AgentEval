import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BenchmarkSummary, datasetLabel } from "./benchmark-summary";
import { completeProfileReport, currentProfileEvaluation, evaluationRuns, type Entity, type ProfileEvaluationReport, type Run, type Status } from "./model";

const percent = (value: number | null | undefined, ratio = false) => {
  if (value == null || !Number.isFinite(value)) return "-";
  const normalized = ratio ? value * 100 : value;
  const rounded = Math.round(normalized * 10) / 10;
  return `${rounded}%`;
};

const milliseconds = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? "-" : `${Math.round(value)} ms`;

export function currentProfileRun(item: Entity): Run | undefined {
  const runs = evaluationRuns(item);
  return runs.find(run =>
    run.version === item.version &&
    run.configurationRevision === (item.configurationRevision ?? 0) &&
    run.tester === "IT Admin") ?? runs[0];
}

export function profileStatusTone(status: Status) {
  if (["TEST PASSED", "SIGNED OFF", "DEPLOYED"].includes(status)) return "good";
  if (status === "TEST FAILED") return "bad";
  if (["TEST READY", "SIGNOFF REQUESTED"].includes(status)) return "warning";
  return "";
}

export function ProfileVersions({ item }: { item: Entity }) {
  const count = (n: number) => `${n} Guardrail${n === 1 ? "" : "s"}`;
  return <span className="nm-pf-versions">
    <span>Revision v{item.version} · {count(item.refs.length)}</span>
    {item.deployed != null && item.deployed !== item.version &&
      <span>Deployed v{item.deployed} · {count(item.deployedRefs.length)}</span>}
  </span>;
}

function MetricTable({ report, run }: { report: ProfileEvaluationReport; run: Run }) {
  const metrics = report.metrics;
  const rows: Array<[string, string]> = run.snapshot ? [] : [
    ["Accuracy", percent(metrics.accuracy)],
    ["Precision", percent(metrics.precision, true)],
    ["Recall", percent(metrics.recall, true)],
    ["F1 score", percent(metrics.f1, true)],
  ];
  rows.push(["False positive rate", percent(metrics.falsePositiveRate)], ["P95 latency", milliseconds(metrics.p95LatencyMs)]);
  return <section className="nm-pf-report-section" aria-labelledby="nm-pf-overall-performance">
    <h3 id="nm-pf-overall-performance">Overall performance</h3>
    {run.snapshot && <BenchmarkSummary run={run} />}
    <div className="nm-scroll"><table className="nm-pf-metrics"><thead><tr><th>Metric</th><th>Result</th></tr></thead>
      <tbody>{rows.map(([label, value]) => <tr key={label}><td>{label}</td><td><strong>{value}</strong></td></tr>)}</tbody>
    </table></div>
  </section>;
}

function Breakdown({ report }: { report: ProfileEvaluationReport }) {
  return <section className="nm-pf-report-section" aria-labelledby="nm-pf-guardrail-breakdown">
    <h3 id="nm-pf-guardrail-breakdown">Guardrail breakdown</h3>
    {report.guardrailBreakdown.length ? <div className="nm-scroll"><table>
      <thead><tr><th>Guardrail</th><th>Cases</th><th>Passed</th><th>Failed</th><th>Errors</th></tr></thead>
      <tbody>{report.guardrailBreakdown.map(row => <tr key={row.guardrailId}>
        <td>{row.name}</td><td>{row.total}</td><td>{row.passed}</td><td>{row.failed}</td><td>{row.errors}</td>
      </tr>)}</tbody>
    </table></div> : <p className="nm-muted">The provider did not return per-guardrail attribution for this run.</p>}
  </section>;
}

function Interaction({ report, run }: { report: ProfileEvaluationReport; run: Run }) {
  // A suite-level verdict without Guardrail attribution cannot establish zero interactions.
  const attributed = !run.snapshot || report.guardrailBreakdown.length > 0;
  const entries: Array<[string, number | undefined]> = [
    ["Multiple matches", attributed ? report.interaction.multipleMatches : undefined],
    ["Conflicting actions", attributed ? report.interaction.conflictingActions : undefined],
    ["Coverage gaps", attributed ? report.interaction.coverageGaps : undefined],
    ["False positives", run.snapshot ? run.snapshot.overall?.FP : report.interaction.falsePositives],
  ];
  return <section className="nm-pf-report-section" aria-labelledby="nm-pf-guardrail-interaction">
    <h3 id="nm-pf-guardrail-interaction">Guardrail interaction</h3>
    <div className="nm-pf-interaction">{entries.map(([label, value]) => <div key={label} className="nm-pf-stat">
      <span>{label}</span><strong>{value ?? "-"}</strong>
    </div>)}</div>
  </section>;
}

/**
 * Profile Results is shared by the Control Unit reviewer and the read-only
 * Tech workbench. The sign-off action is only rendered for the reviewer.
 */
export function ProfileReviewReport({ item, run, onBack, onRequestSignoff, readOnly = false }: {
  item: Entity;
  run: Run;
  onBack?: (() => void) | undefined;
  onRequestSignoff?: (() => void) | undefined;
  readOnly?: boolean | undefined;
}) {
  const report = run.report;
  const eligible = !readOnly && currentProfileEvaluation(item, run);
  const mismatches = completeProfileReport(run) ? run.snapshot?.mismatches ?? 0 : 0;
  return <div className="nm-pf-report-page">
    {onBack && <Button variant="ghost" onClick={onBack}><ArrowLeft size={16} />Back to Profile Details</Button>}
    <section className="nm-card nm-padding nm-live-panel nm-pf-report" aria-label="Profile Results">
      <div className="nm-pf-report-heading">
        <div><p className="nm-pf-eyebrow">Profile Results</p><h2>{item.name}</h2>
          <p className="nm-muted">Revision {run.version} · {datasetLabel(run)} · {run.cases} case{run.cases === 1 ? "" : "s"} · {new Date(run.end).toLocaleString()}</p>
        </div>
      </div>
      {mismatches > 0 ? <p role="note" className="nm-callout nm-pf-failure-callout">
        {mismatches} of {run.cases} {run.cases === 1 ? "case" : "cases"} did not match the expected outcome.
      </p> : (!run.passed || (onRequestSignoff && !eligible)) && <p role={item.status === "TEST PASSED" ? "status" : "alert"} className={`nm-callout ${run.passed ? "" : "nm-pf-failure-callout"}`}>
        {run.passed ? "This evidence is not for the current Profile revision. Re-run the evaluation before requesting signoff." : "Review the evaluation with Tech. Revise the Profile or ask Tech to rerun the evaluation."}
        {!run.passed && run.evidence?.failureReason && <span className="nm-pf-failure-reason">{run.evidence.failureReason}</span>}
      </p>}
      {!report ? <p className="nm-callout">No structured Profile report is available for this run. Legacy deployment tests keep their original evidence only.</p> : <>
        <MetricTable report={report} run={run} />
        <Breakdown report={report} />
        <Interaction report={report} run={run} />
      </>}
      {onRequestSignoff && <div className="nm-pf-report-footer">
        {!eligible && <span className="nm-muted">A complete evaluation of the current revision is required.</span>}
        <Button disabled={!eligible} onClick={onRequestSignoff}>Request signoff</Button>
      </div>}
    </section>
  </div>;
}
