import { useState } from "react";
import { Button } from "@/components/ui/button";
import { datasetLabel, metricCells, metricNames } from "./benchmark-summary";
import type { Entity } from "./model";
import type { EvaluationJob, unsupportedFormat } from "./evaluation-records";

export type ProviderCandidate = { provider: "NeMo" | "F5"; runId: string };
export type ProviderDecision = { reviewRunId: string } & ({ provider: ProviderCandidate["provider"] } | { reason: string });
export type ReviewProps = {
  unsupported?: ReturnType<typeof unsupportedFormat>;
  candidates?: ProviderCandidate[] | undefined;
  jobs?: readonly EvaluationJob[] | undefined;
  busy?: boolean | undefined;
  onReview?: ((decision: ProviderDecision, onError: (message: string) => void) => Promise<boolean>) | undefined;
};

export function LiveProviderReview({ item, candidates = [], jobs = [], unsupported, onReview, busy, onClose }: ReviewProps & {
  item: Entity; onClose: () => void;
}) {
  const [selection, setSelection] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const active = candidates[0];
  if (!active || !onReview) return null;
  const currentRun = (candidate: ProviderCandidate) => item.runs.find(run => run.id === candidate.runId &&
    run.version === item.version && run.evidence?.source === candidate.provider);
  const chosen = candidates.find(candidate => candidate.runId === selection && currentRun(candidate));
  const providers = new Set([...(item.evaluationProviders ?? ["NeMo", "F5"] as const), ...candidates.map(option => option.provider)]);
  if (unsupported) providers.add(unsupported.provider);
  const returning = selection === "none";
  const canReturn = !jobs.some(job => job.provider && job.status === "pending" && !["launch", "report"].includes(job.phase));
  function choose(value: string) {
    setSelection(value); setError(""); setConfirm(false);
  }
  async function submit() {
    if (busy || !onReview || !active) return;
    const decision = chosen ? { reviewRunId: chosen.runId, provider: chosen.provider } :
      canReturn && returning && reason.trim() ? { reviewRunId: active.runId, reason: reason.trim() } : null;
    if (!decision) return;
    if (chosen && !confirm) { setConfirm(true); return; }
    if (await onReview(decision, setError)) onClose();
    else setConfirm(false);
  }
  return <section className="nm-live-provider-review" aria-label="Select a provider">
    <h3>Select a provider</h3>
    <div className="overflow-x-auto">
      <table className="nm-score-table" aria-label="Provider comparison">
        <thead><tr>{["Provider", unsupported ? "Dataset or reason" : "Dataset", ...metricNames].map(label => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{[...providers].map(provider => {
          const candidate = candidates.find(option => option.provider === provider);
          const run = candidate && currentRun(candidate);
          const job = jobs.find(row => row.provider === provider);
          const excluded = !run && !job && unsupported?.provider === provider;
          const unavailable = job?.status === "pending" ? "Evaluating" : job?.status === "failed" ? "Failed" :
            job?.status === "uncertain" ? "Awaiting confirmation" : "Not evaluated";
          return <tr key={provider} data-selected={chosen?.provider === provider}>
            <td><label><input type="radio" name="provider" disabled={busy || !run}
              checked={chosen?.provider === provider} onChange={() => run && choose(run.id)} />{provider}</label>
              {!run && <small className="nm-muted block">{excluded ? "Not supported" : unavailable}</small>}
              {run && <small className="nm-muted block">{run.passed ? "Passed" : "Failed"}{run.snapshot?.evaluationMode === "mock" && " · Simulated"}</small>}</td>
            <td data-field={excluded ? "Reason" : "Dataset"} className="break-words">{excluded ? unsupported.reason : run ? datasetLabel(run) : "-"}</td>
            {metricCells(run?.scores?.overall).map((value, i) => <td className="tabular-nums" data-field={metricNames[i]} key={i}>{value}</td>)}
          </tr>;
        })}</tbody>
      </table>
    </div>
    {candidates.length === 1 && jobs.some(job => job.status === "pending") &&
      <p className="nm-muted">Choose the completed result now or wait to compare both providers.</p>}
    <div className="nm-review-actions">
      <label><input type="radio" name="provider" disabled={busy || !canReturn} checked={returning} onChange={() => choose("none")} />No suitable provider</label>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {confirm && <><span>Request sign-off for <strong>{chosen?.provider}</strong> · v{item.version}?</span>
          <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button></>}
        <Button disabled={busy || (!chosen && !(canReturn && returning && reason.trim()))} onClick={() => void submit()}>
          {returning ? "Return to Tech" : confirm ? "Confirm" : "Request Signoff"}
        </Button>
      </div>
    </div>
    {returning && <textarea className="block w-full rounded-md border p-3" aria-label="Reason" placeholder="Explain what Tech should change"
      disabled={busy} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />}
    {error && <p role="alert" className="nm-connection-error">{error}</p>}
  </section>;
}
