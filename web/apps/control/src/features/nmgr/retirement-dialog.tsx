import { useState } from "react";
import { AlertCircle, Info, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { allowed, retirementBlockers, retirementWait, sourceLabel, type Entity, type Role, type State } from "./model";
import { catalogStatus, workspaceStatusLabel } from "./status-label";
import type { NmgrJob } from "../../../marketplace-server/nmgr";

export type Retirement = { item: Entity; action: "cancel" | "decommission"; revision: number };
export function ArchiveAction({ item, role, busy, onOpen }: {
  item: Entity; role: Role; busy: boolean;
  onOpen: (action: Retirement["action"]) => void;
}) {
  const action = role === "User Admin" ? "decommission" : "cancel";
  const retireActive = role === "User Admin" && item.deployed !== null;
  if (item.imported || (action === "cancel" && (item.deployed !== null || item.canDeleteDraft === false)) ||
      (!retireActive && !allowed(item, action, role))) return null;
  const label = action === "cancel" ? `Delete ${item.kind}` : `Decommission ${item.kind}`;
  return <Button variant="outline" disabled={busy} onClick={() => onOpen(action)}>{label}</Button>;
}

export function RetirementDialog({ review, state, job, busy, onDismiss, onConfirm }: {
  review: Retirement; state: State; job: NmgrJob | undefined; busy: boolean;
  onDismiss: () => void;
  onConfirm: (note: string, onError: (message: string) => void) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [failure, setFailure] = useState("");
  const { item, action } = review;
  const current = state.entities.find(row => row.id === item.id);
  const blockers = item.kind === "Guardrail" ? retirementBlockers(state, item.id) : [];
  const blocked = !current || current.version !== item.version || current.updated !== item.updated || current.status !== item.status
    ? "This record changed. Close this dialog and review its latest status."
    : retirementWait(job) || (blockers.length ? "Remove active Profile references first, including deployed versions." : "");
  const title = action === "cancel" ? "Delete" : "Decommission";
  return <Dialog open onOpenChange={open => { if (!open && !busy) onDismiss(); }}>
    <DialogContent role="alertdialog" aria-labelledby={undefined} aria-label={`Confirm ${action === "cancel" ? "delete" : action}`} showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle className="font-sans font-semibold">{title} {item.kind}?</DialogTitle>
        <DialogDescription>Move this record to Trash. You can restore it as a new draft.</DialogDescription>
      </DialogHeader>
      <div className="nm-archive-body">
        <div><strong>{item.name}</strong><p>{sourceLabel(item)} · v{item.version} · {workspaceStatusLabel(catalogStatus(item))}</p><small>{item.id}</small></div>
        <p>Audit history is retained. This does not delete resources in NeMo or F5.</p>
        {blocked ? <div role="alert" className="nm-archive-warning"><AlertCircle size={16} />{blocked}
          {!!blockers.length && <ul>{blockers.map(entry => <li key={entry.id}>{entry.name}</li>)}</ul>}
        </div> : <label>Reason (optional)<Textarea maxLength={2000} value={note} disabled={busy}
          onChange={event => setNote(event.target.value)} placeholder="Add a note to the audit history" /></label>}
        {failure && <p role="alert" className="nm-archive-warning">{failure}</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onDismiss}>Keep record</Button>
        <Button variant="destructive" disabled={busy || !!blocked}
          onClick={() => { setFailure(""); void onConfirm(note.trim(), setFailure); }}>Confirm {action === "cancel" ? "delete" : action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export type PurgeReview = { items: Entity[]; revision: number };

export function PurgeDialog({ review, busy, onDismiss, onConfirm }: {
  review: PurgeReview; busy: boolean; onDismiss: () => void;
  onConfirm: (onError: (message: string) => void) => Promise<void>;
}) {
  const [failure, setFailure] = useState("");
  const nemo = review.items.reduce((total, row) => total + (row.cleanup?.nemo ?? 0), 0);
  const f5 = review.items.reduce((total, row) => total + (row.cleanup?.f5 ?? 0), 0);
  const upstream = nemo + f5 > 0;
  const single = review.items.length === 1;
  const unverified = review.items.some(item => item.cleanup?.unverified);
  const backupLabel = single ? "backup" : "backups";
  return <Dialog open onOpenChange={open => { if (!open && !busy) onDismiss(); }}>
    <DialogContent role="alertdialog" showCloseButton={!busy} className="nm-purge-dialog font-sans">
      <DialogHeader>
        <DialogTitle className="font-sans text-lg font-semibold">
          Delete {single ? "backup" : review.items.length + " backups"} permanently?
        </DialogTitle>
        <DialogDescription>Evaluation history will also be deleted. Audit entries are kept.</DialogDescription>
      </DialogHeader>
      <div className="nm-purge-body">
        {failure && <div role="alert" className="nm-purge-notice nm-purge-danger"><AlertCircle aria-hidden="true" />{failure}</div>}
        {upstream && <div className="nm-purge-notice nm-purge-danger">
          <AlertCircle aria-hidden="true" />
          <div>
            <strong>Upstream deletion · {[nemo && "NeMo × " + nemo, f5 && "F5 × " + f5].filter(Boolean).join(" · ")}</strong>
            <p>This includes verified Workspace resources and evaluation sandboxes. If cleanup stops, backups are kept, but completed deletions cannot be undone.</p>
          </div>
        </div>}
        {unverified && <div className="nm-purge-notice">
          <Info aria-hidden="true" />
          <div>
            <strong>{upstream ? "Unverified resources will be kept" : "F5 and NeMo resources will be kept"}</strong>
            <p>{upstream ? "Resources without a verified Workspace creation record are excluded." : "Workspace has no verified creation record for the linked resources."} Their names may remain in use.</p>
          </div>
        </div>}
        {review.items.some(item => item.cleanup?.partial) && <p className="text-muted-foreground">Previously removed resources are excluded from this cleanup.</p>}
        <ul className="nm-purge-list" aria-label="Selected backups">
          {review.items.map(item => <li key={item.id}>
            <strong>{item.name}</strong>
            <div className="nm-purge-meta">
              <span>{sourceLabel(item)} · v{item.version}</span>
              <span>ID · {item.id}</span>
            </div>
          </li>)}
        </ul>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onDismiss}>{failure ? "Close and review" : "Keep " + backupLabel}</Button>
        <Button variant="destructive" disabled={busy || !!failure} onClick={() => void onConfirm(setFailure)}>
          <Trash2 aria-hidden="true" />
          {busy ? "Deleting…" : upstream ? "Delete backups and resources" : "Delete " + backupLabel + " only"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
