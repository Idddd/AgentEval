import { useState } from "react";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { allowed, retirementBlockers, retirementWait, sourceLabel, type Entity, type Role, type State } from "./model";
import { statusLabel } from "./status-label";
import type { NmgrJob } from "../../../marketplace-server/nmgr";

export type Retirement = { item: Entity; action: "cancel" | "decommission"; revision: number };
export function ArchiveAction({ item, role, busy, onOpen }: {
  item: Entity; role: Role; busy: boolean;
  onOpen: (action: Retirement["action"]) => void;
}) {
  const action = role === "User Admin" ? "decommission" : "cancel";
  if (!allowed(item, action, role)) return null;
  const label = item.imported ? "Archive record" : action === "cancel" ? `Cancel ${item.kind}` : `Decommission ${item.kind}`;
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
  const blockers = item.kind === "Guardrail" && action === "decommission" ? retirementBlockers(state, item.id) : [];
  const blocked = !current || current.version !== item.version || current.updated !== item.updated || current.status !== item.status
    ? "This record changed. Close this dialog and review its latest status."
    : retirementWait(job) || (blockers.length ? "Remove active Profile references first, including deployed versions." : "");
  const title = item.imported ? "Archive" : action === "cancel" ? "Cancel" : "Decommission";
  return <Dialog open onOpenChange={open => { if (!open && !busy) onDismiss(); }}>
    <DialogContent role="alertdialog" aria-labelledby={undefined} aria-label={`Confirm ${action}`} showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle className="font-sans font-semibold">{title} {item.kind}?</DialogTitle>
        <DialogDescription>Move this record to Archived. History and audit entries are retained.</DialogDescription>
      </DialogHeader>
      <div className="nm-archive-body">
        <div><strong>{item.name}</strong><p>{sourceLabel(item)} · v{item.version} · {statusLabel(item.status)}</p><small>{item.id}</small></div>
        <p>This ends the Marketplace lifecycle. It cannot be undone here. No NeMo or F5 resource is deleted or disabled.</p>
        {blocked ? <div role="alert" className="nm-archive-warning"><AlertCircle size={16} />{blocked}
          {!!blockers.length && <ul>{blockers.map(entry => <li key={entry.id}>{entry.name}</li>)}</ul>}
        </div> : <label>Reason (optional)<Textarea maxLength={2000} value={note} disabled={busy}
          onChange={event => setNote(event.target.value)} placeholder="Add a note to the audit history" /></label>}
        {failure && <p role="alert" className="nm-archive-warning">{failure}</p>}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onDismiss}>Keep record</Button>
        <Button variant="destructive" disabled={busy || !!blocked}
          onClick={() => { setFailure(""); void onConfirm(note.trim(), setFailure); }}>Confirm {action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
