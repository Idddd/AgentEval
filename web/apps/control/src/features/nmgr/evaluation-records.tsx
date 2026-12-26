import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { datasetLabel } from "./benchmark-summary";
import type { NmgrJob } from "../../../marketplace-server/nmgr";
import { completeCandidateReport, evaluationRuns, visibleEvaluation, type Entity, type Run } from "./model";

export type EvaluationJob = NmgrJob & { id: string; resourceId: string; provider?: "NeMo" | "F5" };
const jobLabels = { pending: "Evaluating", failed: "Failed", uncertain: "Awaiting confirmation", done: "Completed" };

export function evaluationAction(item: Entity) {
  return ["TEST FAILED", "TEST PASSED", "SIGNED OFF"].includes(item.status) ? "Re-evaluate" : "Evaluate";
}

// Only compare formats when both integrations are present and the server selected a single custom target.
export function unsupportedFormat(item: Entity, sources: readonly ("F5" | "NeMo")[] = []) {
  if (item.kind !== "Guardrail" || item.config?.scannerType !== "custom" || item.evaluationProviders?.length !== 1 ||
      !sources.includes("F5") || !sources.includes("NeMo")) return;
  return item.evaluationProviders[0] === "F5"
    ? { provider: "NeMo" as const, reason: "LLM prompt is only supported by F5 in this workspace." }
    : { provider: "F5" as const, reason: "Custom Policy (JSON) is only supported by NeMo in this workspace." };
}

// The workspace only returns the current revision's latest candidate batch.
// A pending or failed sibling must not obscure a completed candidate.
export function CandidateProgress({ jobs }: { jobs: readonly EvaluationJob[] }) {
  const candidates = jobs.filter(job => job.provider);
  if (!candidates.some(job => job.status !== "done")) return null;
  return <ul aria-label="Provider progress" aria-live="polite" className="my-3 grid gap-2">
    {candidates.map(job => <li key={job.id} className="flex flex-wrap items-center gap-2 text-sm">
      <strong>{job.provider}</strong>
      <span className={`nm-badge ${job.status === "failed" ? "bad" : job.status === "done" ? "good" : "warning"}`}>{jobLabels[job.status]}</span>
      {job.message && <span className="nm-muted min-w-0 break-words">{job.message}</span>}
    </li>)}
  </ul>;
}
type RecordStatus = "Pending" | "Evaluating" | "Evaluated" | "Failed";

export type EvaluationRecord = {
  id: string;
  runId?: string | undefined;
  dataset: string;
  provider?: string | undefined;
  targetVersion: number;
  base: number | null;
  cases?: number | undefined;
  submittedAt?: string | undefined;
  start?: string | undefined;
  end?: string | undefined;
  status: RecordStatus;
  reviewable: boolean;
};

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false,
});
const validTime = (value?: string) => value && Number.isFinite(Date.parse(value)) ? value : undefined;

function Timestamp({ value }: { value: string | undefined }) {
  const valid = validTime(value);
  if (!valid) return <>&mdash;</>;
  const [date, time] = formatter.format(new Date(valid)).split(", ");
  return <time dateTime={valid} title="UTC+8">{date} <span>{time}</span></time>;
}

// V2 records show a finished job as Evaluated when a result exists. Only an
// execution error (no usable report) is Failed; a completed run with mismatches
// keeps its details available through the results dialog.
export function evaluationRecordStatus(run: Run): RecordStatus {
  if (run.snapshot?.evaluator === "Evaluate") return completeCandidateReport(run) ? "Evaluated" : "Failed";
  const status = run.evidence?.status?.toUpperCase();
  return status === "FAILED" || status === "CANCELLED" ? "Failed" : "Evaluated";
}

export function evaluationRecords(item: Entity, jobs: ReadonlyArray<EvaluationJob> = []): EvaluationRecord[] {
  const records: EvaluationRecord[] = evaluationRuns(item).map(run => ({
    id: run.id, runId: run.id, dataset: run.snapshot?.evaluationMode === "mock" ? "Mock · " + datasetLabel(run) : run.dataset, provider: run.evidence?.source, targetVersion: run.version, base: run.base, cases: run.cases,
    submittedAt: run.start, start: run.start, end: run.end,
    status: evaluationRecordStatus(run), reviewable: visibleEvaluation(run),
  }));
  const seen = new Set(records.map(row => row.id));
  for (const job of jobs) {
    if (job.status === "done" || (job.runId && seen.has(job.runId)) || seen.has(job.id)) continue;
    records.push({
      id: job.id, dataset: job.dataset ?? "Evaluation", provider: job.provider, targetVersion: item.version, base: item.deployed,
      submittedAt: job.started, start: job.status === "pending" ? job.started : undefined,
      status: job.status === "pending" ? "Evaluating" : "Failed", reviewable: false,
    });
  }
  return records.sort((left, right) =>
    (Date.parse(right.submittedAt ?? "") || 0) - (Date.parse(left.submittedAt ?? "") || 0) || right.id.localeCompare(left.id));
}

const tones: Record<RecordStatus, string> = { Pending: "warning", Evaluating: "evaluating", Evaluated: "good", Failed: "bad" };

export function EvaluationRecords({ item, jobs = [], onReview }: {
  item: Entity;
  jobs?: ReadonlyArray<EvaluationJob> | undefined;
  onReview?: ((runId: string) => void) | undefined;
}) {
  const [filter, setFilter] = useState("All");
  const [page, setPage] = useState(1);
  const records = evaluationRecords(item, jobs);
  const versions = [...new Set([item.version, ...records.map(row => row.targetVersion)])].sort((a, b) => b - a);
  const rows = records.filter(row => filter === "All" || String(row.targetVersion) === filter);
  const pageSize = 5;
  const current = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)));
  useEffect(() => { setPage(1); }, [filter, records.length]);
  return <section className="nm-card" aria-label="Evaluation Records">
    <div className="nm-card-head">
      <h3>Evaluation Records</h3>
      <label className="nm-select">Version
        <select aria-label="Evaluation record version" value={filter} onChange={event => { setFilter(event.target.value); setPage(1); }}>
          <option value="All">All versions</option>
          {versions.map(version => <option key={version} value={version}>v{version}.0{version === item.version ? " · Current" : ""}</option>)}
        </select>
      </label>
    </div>
    <div className="nm-scroll">
      <table className="nm-test-records" aria-label="Evaluation Records">
        <thead>
          <tr><th>Evaluation</th><th>Status</th><th>Start Time</th><th>End Time</th><th>Last Updated</th></tr>
        </thead>
        <tbody>
          {rows.slice((current - 1) * pageSize, current * pageSize).map(row => {
            const review = row.reviewable && row.runId && onReview;
            return <tr key={row.id}>
              <td className="nm-benchmark-run-label">
                {review
                  ? <button type="button" aria-label={`Results for ${row.dataset}`} onClick={() => onReview(row.runId!)}><strong>{row.dataset}</strong></button>
                  : <strong>{row.dataset}</strong>}
                <small>{row.provider && row.provider + " · "}Target {row.targetVersion}.0 · Base {row.base === null ? "None" : row.base + ".0"} · {row.cases === undefined ? "-" : row.cases} cases</small>
                <small>Submitted <Timestamp value={row.submittedAt} /></small>
              </td>
              <td><span className={`nm-badge ${tones[row.status]}`}>{row.status}</span></td>
              <td><Timestamp value={row.start} /></td>
              <td><Timestamp value={row.end} /></td>
              <td><Timestamp value={row.end ?? row.start ?? row.submittedAt} /></td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {!rows.length && <p className="nm-empty">No evaluations recorded for this version.</p>}
    <footer className="nm-pagination">
      <span>{rows.length} records</span>
      <Button variant="outline" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</Button>
      <span>{current} / {Math.max(1, Math.ceil(rows.length / pageSize))}</span>
      <Button variant="outline" disabled={current * pageSize >= rows.length} onClick={() => setPage(current + 1)}>Next</Button>
    </footer>
  </section>;
}
