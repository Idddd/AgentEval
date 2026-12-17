import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Entity, EvaluationCase, ProfileEvaluationReport, Run, Status } from "./model";

const percent = (value: number | null | undefined, ratio = false) => {
  if (value === null || value === undefined) return "—";
  const normalized = ratio ? value * 100 : value;
  const rounded = Math.round(normalized * 10) / 10;
  return `${rounded}%`;
};

const milliseconds = (value: number | null | undefined) =>
  value === null || value === undefined ? "—" : `${Math.round(value)} ms`;

export function currentProfileRun(item: Entity): Run | undefined {
  return item.runs.find(run =>
    run.version === item.version &&
    run.configurationRevision === (item.configurationRevision ?? 0) &&
    run.tester === "IT Admin") ?? item.runs[0];
}

export function currentProfileEvaluationPassed(item: Entity): boolean {
  const run = item.runs[0];
  return !!run?.passed && run.version === item.version &&
    run.configurationRevision === (item.configurationRevision ?? 0) &&
    run.tester === "IT Admin" && !!run.report;
}

export function profileStatusTone(status: Status) {
  if (["TEST PASSED", "SIGNED OFF", "DEPLOYED"].includes(status)) return "good";
  if (status === "TEST FAILED") return "bad";
  if (["TEST READY", "SIGNOFF REQUESTED"].includes(status)) return "warning";
  return "";
}

function MetricTable({ report }: { report: ProfileEvaluationReport }) {
  const metrics = report.metrics;
  const rows: Array<[string, string]> = [
    ["Accuracy", percent(metrics.accuracy)],
    ["Precision", percent(metrics.precision, true)],
    ["Recall", percent(metrics.recall, true)],
    ["F1 score", percent(metrics.f1, true)],
    ["False positive rate", percent(metrics.falsePositiveRate)],
    ["P95 latency", milliseconds(metrics.p95LatencyMs)],
  ];
  return <section className="nm-pf-report-section" aria-labelledby="nm-pf-overall-performance">
    <h3 id="nm-pf-overall-performance">Overall performance</h3>
    <div className="nm-scroll"><table className="nm-pf-metrics"><thead><tr><th>Metric</th><th>Result</th></tr></thead>
      <tbody>{rows.map(([label, value]) => <tr key={label}><td>{label}</td><td><strong>{value}</strong></td></tr>)}</tbody>
    </table></div>
    <p className="nm-muted nm-pf-report-note">Results come from the provider acceptance run for this Profile revision. Unavailable ratios are shown as —.</p>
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

function Interaction({ report }: { report: ProfileEvaluationReport }) {
  const entries: Array<[string, number]> = [
    ["Multiple matches", report.interaction.multipleMatches],
    ["Conflicting actions", report.interaction.conflictingActions],
    ["Coverage gaps", report.interaction.coverageGaps],
    ["False positives", report.interaction.falsePositives],
  ];
  return <section className="nm-pf-report-section" aria-labelledby="nm-pf-guardrail-interaction">
    <h3 id="nm-pf-guardrail-interaction">Guardrail interaction</h3>
    <div className="nm-pf-interaction">{entries.map(([label, value]) => <div key={label} className="nm-pf-stat">
      <span>{label}</span><strong>{value}</strong>
    </div>)}</div>
  </section>;
}

function TestCases({ result, passed, open }: { result: EvaluationCase[]; passed: boolean; open: boolean }) {
  return <details className="nm-pf-report-section nm-pf-cases" open={open || !passed} aria-label="Profile test cases">
    <summary><h3>Test cases ({result.length})</h3></summary>
    {result.length ? <div className="nm-scroll"><table>
      <thead><tr><th>Test case</th><th>Expected</th><th>Observed</th><th>Guardrail / policy</th><th>Result</th></tr></thead>
      <tbody>{result.map((item, index) => <tr key={`${item.caseId}:${index}`}>
        <td>{item.name || item.caseId}<small>{item.phase ? `${item.phase} case` : item.caseId}</small></td>
        <td>{item.expectedDecision ?? "—"}</td><td>{item.actualDecision ?? "—"}</td>
        <td>{item.policyId ?? "—"}</td>
        <td><span className={`nm-badge ${item.passed ? "good" : "bad"}`}>{item.passed ? "Passed" : "Failed"}</span>{item.reason && <small>{item.reason}</small>}</td>
      </tr>)}</tbody>
    </table></div> : <p className="nm-muted nm-padding">The provider did not return per-case evidence for this run.</p>}
  </details>;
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
  const passed = item.status === "TEST PASSED" && run.passed && run.version === item.version &&
    run.configurationRevision === (item.configurationRevision ?? 0);
  const result = run.evidence?.results ?? [];
  return <div className="nm-pf-report-page">
    <div className="nm-pf-topline">
      {onBack && <Button variant="ghost" onClick={onBack}><ArrowLeft size={16} />Back to Profile Details</Button>}
      <span className={`nm-badge ${run.passed ? "good" : "bad"}`}>{passed ? "Evaluation passed" : run.passed ? "Stale evaluation" : "Evaluation failed"}</span>
    </div>
    <section className="nm-card nm-padding nm-live-panel nm-pf-report" aria-label="Profile Results">
      <div className="nm-pf-report-heading">
        <div><p className="nm-pf-eyebrow">Profile Results</p><h2>{item.name}</h2>
          <p className="nm-muted">Revision {run.version} · {run.dataset} · {run.cases} case{run.cases === 1 ? "" : "s"} · {new Date(run.end).toLocaleString()}</p>
        </div>
        {readOnly && !passed && !run.passed && <span className="nm-badge bad">Evaluation failed</span>}
      </div>
      {!passed && <p role={item.status === "TEST PASSED" ? "status" : "alert"} className={`nm-callout ${run.passed ? "" : "nm-pf-failure-callout"}`}>
        {run.passed ? "This evidence is not for the current Profile revision. Re-run the evaluation before requesting signoff." : "Review failed cases with Tech. Revise the Profile or ask Tech to rerun the evaluation."}
        {!run.passed && run.evidence?.failureReason && <span className="nm-pf-failure-reason">{run.evidence.failureReason}</span>}
      </p>}
      {!report ? <p className="nm-callout">No structured Profile report is available for this run. Legacy deployment tests keep their original evidence only.</p> : <>
        <MetricTable report={report} />
        <Breakdown report={report} />
        <Interaction report={report} />
      </>}
      <TestCases result={result} passed={run.passed} open={!run.passed} />
      {onRequestSignoff && <div className="nm-pf-report-footer">
        {!passed && <span className="nm-muted">Request signoff is disabled until the current revision passes evaluation.</span>}
        <Button disabled={!passed} title={passed ? undefined : "A passing evaluation is required before requesting signoff"} onClick={onRequestSignoff}>Request signoff</Button>
      </div>}
    </section>
  </div>;
}
