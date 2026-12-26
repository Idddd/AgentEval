import { ViewResults } from "./view-results";
import { CandidateProgress, type EvaluationJob } from "./evaluation-records";
import { attributeFacts, locationLabel } from "./locations";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { NmgrJob } from "../../../marketplace-server/nmgr";
import { catalogStatus, workspaceStatusLabel } from "./status-label";
import { WorkflowSteps } from "./studio";
import { currentProfileEvaluation, type Entity, type Role, type State } from "./model";
import { currentProfileRun, profileStatusTone, ProfileVersions } from "./profile-review";

export function ProfileSheet({ title, description, onClose, children, footer, labelledBy = "nm-pf-sheet-title" }: {
  title: string; description?: string | undefined; onClose: () => void; children: ReactNode; footer?: ReactNode; labelledBy?: string;
}) {
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return <div className="nm-pf-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside className="nm-pf-sheet" role="dialog" aria-modal="true" aria-labelledby={labelledBy}>
      <div className="nm-pf-sheet-head">
        <div><h2 id={labelledBy}>{title}</h2>{description && <p className="nm-muted">{description}</p>}</div>
        <Button size="icon" variant="ghost" aria-label="Close" onClick={onClose}><X size={18} /></Button>
      </div>
      <div className="nm-pf-sheet-body">{children}</div>
      {footer && <div className="nm-pf-sheet-footer">{footer}</div>}
    </aside>
  </div>;
}

function ActiveVersion({ item, evaluating }: { item: Entity; evaluating: boolean }) {
  return <div className="nm-pf-active">
    {evaluating ? <span className="nm-badge evaluating">Evaluating</span> :
      <span className={`nm-badge ${profileStatusTone(catalogStatus(item))}`}>{workspaceStatusLabel(catalogStatus(item))}</span>}
    <ProfileVersions item={item} />
  </div>;
}

function detailMessage(item: Entity, reportReady: boolean) {
  switch (item.status) {
    case "DRAFT": return "Request evaluation to send this configuration to Tech.";
    case "TEST READY": return "Evaluation ready. Tech can now run the Profile acceptance evaluation.";
    case "TEST FAILED": return "Review failed cases with Tech. Revise the Profile or ask Tech to rerun the evaluation.";
    case "TEST PASSED": return reportReady ? "Review the results before requesting sign-off." : "A complete evaluation of this revision is required.";
    case "SIGNOFF REQUESTED": return "Waiting for Control Unit Approver sign-off.";
    case "SIGNED OFF": return "Signed off. Waiting for Tech to deploy this revision.";
    default: return "";
  }
}

function FactList({ item }: { item: Entity }) {
  return <dl className="nm-info-facts">
    {[
      ["Control Unit", item.unit], ["Location", locationLabel(item.location)], ["Custodian", item.custodian],
      ["Deployed revision", item.deployed === null ? "-" : `v${item.deployed}`],
      ...attributeFacts(item.attributes),
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

function RequestEvaluationSheet({ item, state, busy, onClose, onConfirm }: {
  item: Entity; state: State; busy: boolean; onClose: () => void; onConfirm: () => Promise<boolean>;
}) {
  const submit = async () => {
    const saved = await onConfirm();
    if (saved) onClose();
  };
  return <ProfileSheet title="Request Profile Evaluation" description="Review the current revision before confirming this action." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={() => void submit()}>{busy ? "Sending…" : "Send to Tech"}</Button></>}>
    <div className="nm-pf-sheet-summary">
      <strong>{item.name}</strong>
      <p>Target v{item.version}.0{item.deployed != null && ` · Base v${item.deployed}.0`}</p>
      <p>Control Unit: {item.unit} · Location: {locationLabel(item.location)} · Approver: {item.approver}</p>
    </div>
    <p className="nm-pf-sheet-label">{item.refs.length} Guardrail{item.refs.length === 1 ? "" : "s"} included</p>
    <ul className="nm-pf-sheet-list">{item.refs.map(ref => <li key={ref}>{state.entities.find(entity => entity.id === ref)?.name ?? ref}</li>)}</ul>
  </ProfileSheet>;
}

function ConfirmSignoffSheet({ item, busy, onClose, onConfirm }: { item: Entity; busy: boolean; onClose: () => void; onConfirm: () => Promise<boolean> }) {
  const submit = async () => {
    const saved = await onConfirm();
    if (saved) onClose();
  };
  return <ProfileSheet title="Confirm sign-off request" description="Review the confirmed Profile revision before sending it to the approver." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={() => void submit()}>{busy ? "Sending…" : "Request Signoff"}</Button></>}>
    <div className="nm-pf-sheet-summary">
      <strong>{item.name}</strong>
      <ProfileVersions item={item} />
      {currentProfileRun(item)?.snapshot?.evaluationMode === "mock" && <p role="note">Mock Evaluation · Simulated results</p>}
      <p>Approver: {item.approver}</p>
    </div>
    <p>Submitting this request sends the evaluated configuration to your Control Unit Approver. Any later edit requires a new evaluation.</p>
  </ProfileSheet>;
}

export function ProfileDetail({ referenceLabel, needsValidation = false, item, state, role, busy, job, evaluationJobs = [], onBack, onEdit, onRevise, archiveAction, onRequestEvaluation, onRequestSignoff, onOpenGuardrail }: {
  evaluationJobs?: readonly EvaluationJob[];
  referenceLabel?: (id: string) => string | undefined; needsValidation?: boolean; item: Entity; state: State; role: Role; busy: boolean; job?: NmgrJob | undefined;
  onBack: () => void; onEdit: () => void; onRevise?: (() => void) | undefined; archiveAction?: ReactNode;
  onRequestEvaluation: (() => Promise<boolean>) | undefined; onRequestSignoff: (() => Promise<boolean>) | undefined;
  onOpenGuardrail: (id: string) => void;
}) {
  const [sheet, setSheet] = useState<"evaluation" | "signoff" | null>(null);
  const run = currentProfileRun(item);
  const reportReady = !needsValidation && currentProfileEvaluation(item);
  const currentJob = evaluationJobs.find(task => task.provider === item.provider && task.status !== "done");
  const evaluationOperationBlocked = currentJob?.status === "pending" || job?.purpose === "profile-evaluation" && job.status !== "done" && !job.canCorrect;
  const editable = role === "User" && !item.imported && !item.sourcePending && !!item.provider && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status) &&
    !evaluationOperationBlocked && !(job && (job.status === "pending" || job.status === "uncertain" || job.inflight) && job.purpose !== "profile-evaluation");
  const pendingEvaluation = job?.purpose === "profile-evaluation" && (job.status === "pending" || job.status === "uncertain" || job.inflight);
  const evaluating = currentJob?.status === "pending" || !!pendingEvaluation;
  const canReview = !currentJob && !!onRequestSignoff && reportReady && !!run?.report;
  const draft = item.status === "DRAFT";
  const message = needsValidation ? item.status === "SIGNOFF REQUESTED"
    ? "The previous report is no longer valid for sign-off. Waiting for the approver to return this request."
    : "Waiting for Tech to evaluate this revision again before a new sign-off."
    : job?.canCorrect ? "Edit and save this Profile to synchronize the selected Guardrails before requesting evaluation." : detailMessage(item, reportReady);
  const messageTone = needsValidation ? "" : item.status === "TEST FAILED" ? "nm-pf-failure-callout" : ["TEST READY", "TEST PASSED"].includes(item.status) ? "nm-pf-success-callout" : "";

  return <div className="space-y-5 nm-pf-page">
    <div className="nm-pf-topline">
      <Button variant="ghost" onClick={onBack}><ArrowLeft size={16} />Back to Configure Profiles</Button>
    </div>
    <section className="nm-card nm-padding nm-live-panel nm-pf-detail">
      <div className="nm-pf-title-row">
        <div><p className="nm-pf-eyebrow">Profile Details</p><h2>{item.name}</h2></div>
        <div className="nm-pf-head-actions">
          <ViewResults item={item} onSignoff={canReview && !busy && !needsValidation ? () => setSheet("signoff") : undefined} />
          {editable && <Button variant="outline" disabled={busy} onClick={onEdit}>Edit Profile</Button>}
          {role === "User" && item.status === "DEPLOYED" && onRevise && <Button disabled={busy} onClick={onRevise}>Create revision</Button>}
          {draft && onRequestEvaluation && <Button disabled={busy || !item.refs.length || !!job?.canCorrect || !!evaluationOperationBlocked} onClick={() => setSheet("evaluation")}>Request Evaluation</Button>}
          {archiveAction}
        </div>
      </div>
      <ActiveVersion item={item} evaluating={evaluating} />
      <div className="nm-live-workflow">
        <WorkflowSteps item={item} releaseProfile evaluating={evaluating} evaluationProvider={currentJob?.provider} />
        {currentJob && (currentJob.status !== "pending" || currentJob.message) && <CandidateProgress jobs={[currentJob]} />}
      </div>
      {!currentJob && message && <p role="status" className={`nm-callout ${messageTone}`}>{pendingEvaluation ? "Evaluation in progress… Tech is running the Profile acceptance evaluation." : message}</p>}
      {job?.status === "failed" && job.purpose !== "draft-sync" && <p role="alert" className="nm-callout nm-connection-error">{job.message ?? "The backend evaluation operation failed."}</p>}
      {job?.status === "uncertain" && job.purpose !== "draft-sync" && <p role="alert" className="nm-callout nm-connection-error">{job.message ?? "The backend evaluation outcome needs verification."}</p>}
    </section>
    <section className="nm-card nm-padding nm-live-panel nm-pf-detail-info">
      <div className="nm-info">
        <section><h3>Use Case</h3><p className="nm-info-description">{item.description}</p></section>
        <section><h3>Ownership &amp; scope</h3><FactList item={item} /></section>
        <section><h3>Guardrails in this Profile ({item.refs.length})</h3>
          <ul className="nm-live-refs nm-pf-guardrail-list">{item.refs.map(ref => <li key={ref}>
            <button type="button" className="nm-link" onClick={() => onOpenGuardrail(ref)}>{state.entities.find(entity => entity.id === ref)?.name ?? ref}</button>
            <small>{referenceLabel?.(ref)}</small>
          </li>)}</ul>
        </section>
      </div>
    </section>
    {sheet === "evaluation" && onRequestEvaluation && <RequestEvaluationSheet item={item} state={state} busy={busy} onClose={() => setSheet(null)} onConfirm={onRequestEvaluation} />}
    {sheet === "signoff" && canReview && <ConfirmSignoffSheet item={item} busy={busy} onClose={() => setSheet(null)} onConfirm={onRequestSignoff} />}
  </div>;
}
