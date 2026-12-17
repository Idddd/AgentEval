import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { NmgrJob } from "../../../marketplace-server/nmgr";
import { statusLabel } from "./status-label";
import { WorkflowSteps } from "./studio";
import type { Entity, Role, State } from "./model";
import { currentProfileEvaluationPassed, currentProfileRun, ProfileReviewReport, profileStatusTone } from "./profile-review";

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

function ActiveVersion({ item }: { item: Entity }) {
  return <div className="nm-pf-active">
    <span className={`nm-badge ${profileStatusTone(item.status)}`}>{statusLabel(item.status)}</span>
    <span>Active Ver.: {item.deployed === null ? "None" : `v${item.deployed}`} · {item.refs.length} Guardrail{item.refs.length === 1 ? "" : "s"} Set</span>
  </div>;
}

function detailMessage(item: Entity, runPassed: boolean) {
  switch (item.status) {
    case "DRAFT": return "Request evaluation to send this configuration to Tech.";
    case "TEST READY": return "Evaluation ready. Tech can now run the Profile acceptance evaluation.";
    case "TEST FAILED": return "Review failed cases with Tech. Revise the Profile or ask Tech to rerun the evaluation.";
    case "TEST PASSED": return runPassed ? "Review the results before requesting sign-off." : "The passing evaluation is for an older revision. Re-run the evaluation.";
    case "SIGNOFF REQUESTED": return "Waiting for Control Unit Approver sign-off.";
    case "SIGNED OFF": return "This revision has been signed off.";
    case "DEPLOYED": return "This signed-off Profile is released to the configured backend.";
    default: return "";
  }
}

function FactList({ item }: { item: Entity }) {
  return <dl className="nm-info-facts">
    {[
      ["Control Unit", item.unit], ["Location", item.location], ["Custodian", item.custodian],
      ["Published revision", item.deployed === null ? "Not published" : `v${item.deployed}`],
      ["BSU", item.attributes.bu || "—"], ["Agent type", item.attributes.agent || "—"], ["Data type", item.attributes.data || "—"],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

function RequestEvaluationSheet({ item, state, busy, onClose, onConfirm }: {
  item: Entity; state: State; busy: boolean; onClose: () => void; onConfirm: () => Promise<boolean>;
}) {
  const [localError, setLocalError] = useState("");
  const submit = async () => {
    setLocalError("");
    const saved = await onConfirm();
    if (saved) onClose();
  };
  return <ProfileSheet title="Request Profile Evaluation" description="Review the current revision before confirming this action." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={() => void submit()}>{busy ? "Sending…" : "Send to Tech"}</Button></>}>
    <div className="nm-pf-sheet-summary">
      <strong>{item.name}</strong>
      <p>Target 1.0 · Base {item.deployed === null ? "None" : `v${item.deployed}`}</p>
      <p>Control Unit: {item.unit} · Location: {item.location} · Approver: {item.approver}</p>
    </div>
    <p className="nm-pf-sheet-label">{item.refs.length} Guardrail{item.refs.length === 1 ? "" : "s"} included</p>
    <ul className="nm-pf-sheet-list">{item.refs.map(ref => <li key={ref}>{state.entities.find(entity => entity.id === ref)?.name ?? ref}</li>)}</ul>
    {localError && <p role="alert" className="nm-callout nm-connection-error">{localError}</p>}
  </ProfileSheet>;
}

function ConfirmSignoffSheet({ item, busy, onClose, onConfirm }: { item: Entity; busy: boolean; onClose: () => void; onConfirm: () => Promise<boolean> }) {
  const [localError, setLocalError] = useState("");
  const submit = async () => {
    setLocalError("");
    const saved = await onConfirm();
    if (saved) onClose();
  };
  return <ProfileSheet title="Confirm sign-off request" description="Review the confirmed Profile revision before sending it to the approver." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={() => void submit()}>{busy ? "Sending…" : "Request Signoff"}</Button></>}>
    <div className="nm-pf-sheet-summary">
      <strong>{item.name}</strong>
      <p>Revision {item.version} · Evaluation passed · {item.refs.length} Guardrail{item.refs.length === 1 ? "" : "s"} Set</p>
      <p>Approver: {item.approver}</p>
    </div>
    <p>Submitting this request sends the evaluated configuration to your Control Unit Approver. Any later edit requires a new evaluation.</p>
    {localError && <p role="alert" className="nm-callout nm-connection-error">{localError}</p>}
  </ProfileSheet>;
}

function ConfirmCancelSheet({ item, busy, onClose, onConfirm }: { item: Entity; busy: boolean; onClose: () => void; onConfirm: () => Promise<boolean> }) {
  const [localError, setLocalError] = useState("");
  const submit = async () => {
    setLocalError("");
    const saved = await onConfirm();
    if (saved) onClose();
  };
  return <ProfileSheet title="Cancel Profile" description="This ends the Profile lifecycle and hides it from the default list." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Keep Profile</Button><Button variant="destructive" disabled={busy} onClick={() => void submit()}>{busy ? "Canceling…" : "Confirm cancel"}</Button></>}>
    <div className="nm-pf-sheet-summary"><strong>{item.name}</strong><p>Revision {item.version} · {item.refs.length} Guardrail{item.refs.length === 1 ? "" : "s"} Set</p></div>
    <p>History and audit are retained. No backend resource is deleted.</p>
    {localError && <p role="alert" className="nm-callout nm-connection-error">{localError}</p>}
  </ProfileSheet>;
}

export function ProfileDetail({ item, state, role, busy, job, onBack, onEdit, onRevise, onCancelProfile, onRequestEvaluation, onRequestSignoff, onOpenGuardrail }: {
  item: Entity; state: State; role: Role; busy: boolean; job?: NmgrJob | undefined;
  onBack: () => void; onEdit: () => void; onRevise?: (() => void) | undefined; onCancelProfile?: (() => Promise<boolean>) | undefined;
  onRequestEvaluation: () => Promise<boolean>; onRequestSignoff: () => Promise<boolean>;
  onOpenGuardrail: (id: string) => void;
}) {
  const [sheet, setSheet] = useState<"evaluation" | "signoff" | "cancel" | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const run = currentProfileRun(item);
  const currentPass = currentProfileEvaluationPassed(item);
  useEffect(() => {
    if (!["TEST PASSED", "TEST FAILED"].includes(item.status)) setReviewing(false);
  }, [item.id, item.version, item.status]);
  const evaluationOperationBlocked = job?.purpose === "profile-evaluation" && job.status !== "done";
  const editable = role === "User" && !item.imported && !item.sourcePending && !!item.provider && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status) &&
    !evaluationOperationBlocked && !(job && (job.status === "pending" || job.status === "uncertain" || job.inflight) && job.purpose !== "profile-evaluation");
  const pendingEvaluation = job?.purpose === "profile-evaluation" && (job.status === "pending" || job.status === "uncertain" || job.inflight);
  const canReview = role === "User" && ["TEST PASSED", "TEST FAILED"].includes(item.status) && !!run?.report;
  const draft = item.status === "DRAFT";
  const cancellable = !!onCancelProfile && role === "User" && !item.imported && !evaluationOperationBlocked && !(job?.purpose === "draft-sync" && job.status !== "done") && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED", "SIGNOFF REQUESTED"].includes(item.status);
  const message = detailMessage(item, currentPass);
  const messageTone = item.status === "TEST FAILED" ? "nm-pf-failure-callout" : ["TEST READY", "TEST PASSED"].includes(item.status) ? "nm-pf-success-callout" : "";

  if (reviewing && run) return <>
    <ProfileReviewReport item={item} run={run} onBack={() => setReviewing(false)} onRequestSignoff={role === "User" ? () => setSheet("signoff") : undefined} />
    {sheet === "signoff" && <ConfirmSignoffSheet item={item} busy={busy} onClose={() => setSheet(null)} onConfirm={onRequestSignoff} />}
  </>;

  return <div className="space-y-5 nm-pf-page">
    <div className="nm-pf-topline">
      <Button variant="ghost" onClick={onBack}><ArrowLeft size={16} />Back to Configure Profiles</Button>
    </div>
    <section className="nm-card nm-padding nm-live-panel nm-pf-detail">
      <div className="nm-pf-title-row">
        <div><p className="nm-pf-eyebrow">Profile Details</p><h2>{item.name}</h2><p className="nm-muted">{item.description}</p></div>
        <div className="nm-pf-head-actions">
          {canReview && <Button variant="outline" disabled={busy} onClick={() => setReviewing(true)}>Review results</Button>}
          {editable && <Button variant="outline" disabled={busy} onClick={onEdit}>Edit Profile</Button>}
          {role === "User" && item.status === "DEPLOYED" && onRevise && <Button disabled={busy} onClick={onRevise}>Create revision</Button>}
          {draft && role === "User" && !item.imported && <Button disabled={busy || !item.refs.length} onClick={() => setSheet("evaluation")}>Request Evaluation</Button>}
          {cancellable && <Button variant="outline" disabled={busy} onClick={() => setSheet("cancel")}>Cancel Profile</Button>}
        </div>
      </div>
      <ActiveVersion item={item} />
      <WorkflowSteps item={item} releaseProfile />
      {message && <p role="status" className={`nm-callout ${messageTone}`}>{pendingEvaluation ? "Evaluation in progress… Tech is running the Profile acceptance evaluation." : message}</p>}
      {job?.status === "failed" && job.purpose !== "draft-sync" && <p role="alert" className="nm-callout nm-connection-error">{job.message ?? "The backend evaluation operation failed."}</p>}
      {job?.status === "uncertain" && job.purpose !== "draft-sync" && <p role="alert" className="nm-callout nm-connection-error">{job.message ?? "The backend evaluation outcome needs verification."}</p>}
      <div className="nm-pf-summary-strip">
        <div><span>Evaluation</span><strong>{item.status === "TEST PASSED" ? "Passed" : item.status === "TEST FAILED" ? "Failed" : item.status === "TEST READY" ? "Ready for Tech" : item.status === "DRAFT" ? "Not requested" : "—"}</strong></div>
        <div><span>Guardrails</span><strong>{item.refs.length} set</strong></div>
        <div><span>Revision</span><strong>v{item.version}</strong></div>
        <div><span>Data</span><strong>{item.attributes.data || "—"}</strong></div>
      </div>
    </section>
    <section className="nm-card nm-padding nm-live-panel nm-pf-detail-info">
      <div className="nm-info">
        <section><h3>Use Case</h3><p className="nm-info-description">{item.description}</p></section>
        <section><h3>Ownership &amp; scope</h3><FactList item={item} /></section>
        <section><h3>Guardrails ({item.refs.length})</h3>
          <ul className="nm-live-refs nm-pf-guardrail-list">{item.refs.map(ref => <li key={ref}>
            <button type="button" className="nm-link" onClick={() => onOpenGuardrail(ref)}>{state.entities.find(entity => entity.id === ref)?.name ?? ref}</button>
            <small>{ref}</small>
          </li>)}</ul>
        </section>
      </div>
    </section>
    {sheet === "evaluation" && <RequestEvaluationSheet item={item} state={state} busy={busy} onClose={() => setSheet(null)} onConfirm={onRequestEvaluation} />}
    {sheet === "signoff" && <ConfirmSignoffSheet item={item} busy={busy} onClose={() => setSheet(null)} onConfirm={onRequestSignoff} />}
    {sheet === "cancel" && onCancelProfile && <ConfirmCancelSheet item={item} busy={busy} onClose={() => setSheet(null)} onConfirm={onCancelProfile} />}
  </div>;
}
