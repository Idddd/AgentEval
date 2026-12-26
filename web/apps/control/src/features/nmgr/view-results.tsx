import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { evaluationRuns, visibleEvaluation, type Entity, type Run } from "./model";
import { ProfileReviewReport } from "./profile-review";
import { datasetLabel } from "./benchmark-summary";
import { BenchmarkResultsDisclosure } from "./test-results-review";

import { LiveProviderReview, type ReviewProps } from "./live-provider-review";
import "./live-results.css";

const dialogClass = "nm-app nm-results-dialog z-[100] w-[min(94vw,68rem)] max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)]";

const timestamp = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function RunHeading({ run }: { run: Run }) {
  const provider = run.evidence?.source;
  const mock = run.snapshot?.evaluationMode === "mock";
  return <span className="nm-run-heading">
    <span className="nm-run-title">
      {provider && <span className="nm-run-source">{provider === "Evaluate" ? "Endpoint report" : provider}</span>}
      {mock && <span className="nm-badge nm-run-mock">Mock Evaluation</span>}
      <strong>{datasetLabel(run)}</strong>
      {run.selectedProvider && <span className="nm-selected-provider"><Check size={14} aria-hidden />Selected for sign-off</span>}
    </span>
    <span className="nm-run-meta">
      <time dateTime={run.end}>{Number.isFinite(Date.parse(run.end)) ? timestamp.format(new Date(run.end)) : "—"}</time>
      <span>{run.cases} {run.cases === 1 ? "case" : "cases"}</span>
      {run.base != null && <span>Base v{run.base}.0</span>}
    </span>
    {run.selectionFailure && <span className="nm-return-reason">Returned to Tech · {run.selectionFailure}</span>}
  </span>;
}

function ResultsBody({ item, onSignoff, initialRunId, onClose, ...review }: ReviewProps & {
  item: Entity;
  onSignoff?: (() => void) | undefined;
  initialRunId?: string | undefined;
  onClose?: (() => void) | undefined;
}) {
  const history = evaluationRuns(item).filter(visibleEvaluation);
  const latest = history[0];
  const initial = initialRunId ? history.find(run => run.id === initialRunId) : undefined;
  const [version, setVersion] = useState(review.onReview ? item.version : initial?.version ?? latest?.version ?? item.version);
  const versions = [...new Set([item.version, ...history.map(r => r.version)])].sort((a, b) => b - a);
  const runs = history.filter(r => r.version === version);
  const expandedId = runs.find(run => run.id === initial?.id)?.id ?? runs.find(run => run.selectedProvider)?.id ?? runs[0]?.id;
  return <>
    <DialogHeader className="nm-results-header">
      <div className="min-w-0">
        <DialogTitle>{item.kind} results</DialogTitle>
        <DialogDescription title={item.name}>{item.name}</DialogDescription>
      </div>
      <label className="nm-version-picker">Version
        <select aria-label="Evaluation result version" value={version} onChange={ev => setVersion(Number(ev.target.value))}>
          {versions.map(v => <option key={v} value={v}>v{v}.0{v === item.version ? " · Current" : ""}</option>)}
        </select>
      </label>
    </DialogHeader>
    <section className="nm-results-body" aria-label="Evaluation review">
      {review.onReview && onClose && version === item.version &&
        <LiveProviderReview key={JSON.stringify(review.candidates)} item={item} onClose={onClose} {...review} />}
      {!review.onReview && review.unsupported && version === item.version && runs.length > 0 &&
        !runs.some(run => run.evidence?.source === review.unsupported?.provider) &&
        <p className="nm-muted mb-3 text-sm"><strong>{review.unsupported.provider} · Not supported</strong> — {review.unsupported.reason}</p>}
      {!runs.length && <p className="nm-empty">No evaluations recorded for this version.</p>}
      {!!runs.length && <div className="nm-run-list">
        {runs.map(run => {
          const signoff = onSignoff && run === item.runs?.[0] && version === item.version
            ? () => { onClose?.(); onSignoff(); } : undefined;
          return item.kind === "Profile" && run.report
            ? <details key={run.id} open={run.id === expandedId}>
                <summary className="nm-benchmark-toggle">
                  <RunHeading run={run} />
                  <span className={run.passed ? "nm-badge good" : "nm-badge bad"}>{run.passed ? "Passed" : "Failed"}</span>
                  <ChevronDown size={16} aria-hidden />
                </summary>
                <div className="nm-profile-result"><ProfileReviewReport item={item} run={run} readOnly={!signoff} onRequestSignoff={signoff} /></div>
              </details>
            : <BenchmarkResultsDisclosure key={run.id} item={item} run={run} heading={<RunHeading run={run} />}
                allowMockResults={false} defaultExpanded={run.id === expandedId} />;
        })}
      </div>}
    </section>
  </>;
}

export function ViewResults({ item, onSignoff, ...review }: ReviewProps & { item: Entity; onSignoff?: (() => void) | undefined }) {
  const [open, setOpen] = useState(false);
  const latest = evaluationRuns(item).filter(visibleEvaluation)[0];
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button type="button" variant={review.onReview ? "default" : "outline"} disabled={!latest && !review.onReview}>
      {review.onReview ? "Review results" : "View results"}
    </Button></DialogTrigger>
    <DialogContent className={dialogClass}>
      {open && <ResultsBody {...review} item={item} onSignoff={onSignoff} onClose={() => setOpen(false)} />}
    </DialogContent>
  </Dialog>;
}

/** Sign-off applies only to the selected report. Keep the decision and its
 * evidence together so reviewing history can never approve another run. */
export function SignoffReview({ item, runId, busy, canApprove, onDecide }: {
  item: Entity; runId: string | undefined; busy: boolean; canApprove: boolean;
  onDecide: (action: "approve" | "reject", reason: string, onError: (message: string) => void) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const selected = evaluationRuns(item).find(r => r.id === runId && r.version === item.version && visibleEvaluation(r));
  async function submit() {
    if (busy || (rejecting ? !reason.trim() : !selected || !canApprove)) return;
    setError("");
    if (await onDecide(rejecting ? "reject" : "approve", reason.trim(), setError)) setOpen(false);
  }
  return <Dialog open={open} onOpenChange={next => {
    if (busy) return;
    setOpen(next); setRejecting(false); setReason(""); setError("");
  }}>
    <DialogTrigger asChild><Button disabled={busy}>Review for sign-off</Button></DialogTrigger>
    <DialogContent className={dialogClass + " nm-signoff-dialog"} showCloseButton={!busy}>
      <DialogHeader className="nm-results-header">
        <div className="min-w-0">
          <DialogTitle>Review {item.kind} for sign-off</DialogTitle>
          <DialogDescription>{item.name} · v{item.version}.0{item.kind === "Profile" && ` · ${item.provider}`}</DialogDescription>
        </div>
      </DialogHeader>
      <section className="nm-results-body">
        {selected ? <>
          {!canApprove && <p role="note">An independent approver must approve this revision.</p>}
          {selected.snapshot?.evaluationMode === "mock" && <p role="note" className="nm-callout">Simulated results for workflow testing only.</p>}
          {item.kind === "Guardrail" && !selected.passed && <p role="note" className="nm-callout">Some cases failed. Check the results before approving this revision.</p>}
          {item.kind === "Profile" && selected.report
            ? <ProfileReviewReport item={item} run={selected} readOnly />
            : <div className="nm-run-list">
                <BenchmarkResultsDisclosure item={item} run={selected} heading={<RunHeading run={selected} />}
                  allowMockResults={false} defaultExpanded />
              </div>}
        </> : <p className="nm-callout">The selected report is unavailable. Return this revision for a new evaluation.</p>}
      </section>
      <footer className="nm-decision-footer">
        {error && <p role="alert" className="nm-connection-error">{error}</p>}
        {rejecting && <label>Reason for rejection
          <Textarea value={reason} maxLength={2000} disabled={busy} onChange={event => setReason(event.target.value)} />
        </label>}
        <div className="nm-actions justify-end">
          <Button variant="outline" disabled={busy} onClick={() => { setRejecting(!rejecting); setError(""); }}>{rejecting ? "Cancel" : "Reject"}</Button>
          <Button disabled={busy || (rejecting ? !reason.trim() : !selected || !canApprove)} onClick={() => void submit()}>
            {rejecting ? "Confirm rejection" : "Approve revision"}
          </Button>
        </div>
      </footer>
    </DialogContent>
  </Dialog>;
}

/** Opens the same results view from one Evaluation Records row. */
export function RunResultsDialog({ item, runId, onClose }: { item: Entity; runId: string; onClose: () => void }) {
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className={dialogClass}>
      <ResultsBody item={item} initialRunId={runId} />
    </DialogContent>
  </Dialog>;
}
