import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { runtimeRequest } from "@/lib/runtime-request";
import type { NmgrActor } from "../../../marketplace-server/nmgr";
import type { profileProtectionMode } from "../../../marketplace-server/nmgr-dashboard-mode";
import type { Entity } from "./model";
import { useLiveDashboardRead } from "./use-live-dashboard-read";

type ModeResponse = Awaited<ReturnType<typeof profileProtectionMode>>;
type Mode = ModeResponse["settings"]["mode"];
const modeLabels: Record<Mode, string> = { monitor: "Monitoring", enforce: "Preventing", bypass: "Bypass" };
type ModeAction = { action: "propose"; mode: Mode; reason: string; expectedGeneration: number } | { action: "approve" | "reject"; proposalId: string };

export function LiveProfileMode({ profile, actor, headers, refresh }: { profile: Entity; actor: NmgrActor; headers: HeadersInit; refresh: number }) {
  const path = `/api/nmgr/v1/profiles/${encodeURIComponent(profile.id)}/protection-mode`;
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [change, setChange] = useState<{ mode: Mode; generation: number }>();
  const [reason, setReason] = useState("");
  const [actionError, setActionError] = useState("");
  const write = useRef<AbortController | null>(null);
  const lastRequest = useRef<{ body: string; id: string } | null>(null);
  const result = useLiveDashboardRead<ModeResponse>(path, headers, refresh + reload, busy);
  useEffect(() => () => { write.current?.abort(); }, []);
  const response = result?.data;
  const settings = response?.profileId === profile.id && response.settings && Array.isArray(response.proposals) ? response.settings : undefined;
  const proposals = settings ? response!.proposals : [];

  async function submit(action: ModeAction) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setActionError("");
    const body = JSON.stringify(action);
    const requestId = lastRequest.current?.body === body ? lastRequest.current.id : crypto.randomUUID();
    lastRequest.current = { body, id: requestId };
    try {
      await runtimeRequest(path, { method: "POST", headers, body: JSON.stringify({ ...action, requestId }), signal: controller.signal });
      if (!controller.signal.aborted) { lastRequest.current = null; setReason(""); setChange(undefined); }
    } catch (error) {
      if (!controller.signal.aborted) setActionError(error instanceof Error ? error.message : "Mode request failed.");
    } finally {
      if (!controller.signal.aborted) { write.current = null; setReload(value => value + 1); setBusy(false); }
    }
  }

  const sameUnit = actor.unit === profile.unit;
  const pending = proposals.some(p => p.expectedGeneration === settings?.generation && ["pending", "applying", "uncertain"].includes(p.status));
  return <section aria-label="Profile protection mode" className="nm-card nm-padding space-y-3">
    <h3>Profile protection mode</h3>
    {settings ? <>
      <dl className="nm-operation-card-metrics">
        <div><dt>Desired mode</dt><dd>{modeLabels[settings.mode]}</dd></div>
        <div><dt>Applied mode</dt><dd>{settings.appliedMode ? modeLabels[settings.appliedMode] : "Unavailable"}</dd></div>
        <div><dt>Generation</dt><dd>{settings.generation}</dd></div>
        <div><dt>Rollout</dt><dd>{settings.status}</dd></div>
        <div><dt>Runners applied</dt><dd>{settings.applied} / {settings.total}</dd></div>
      </dl>
      <p className="nm-muted">Runtime readiness · {settings.ready ? "Ready" : "Not ready"}</p>
      {proposals.map(proposal => {
        const canReview = sameUnit && actor.role === "User Admin" && actor.id !== proposal.requestedBy;
        const retry = ["applying", "uncertain"].includes(proposal.status) && actor.id === proposal.reviewedBy;
        return <div key={proposal.id} className="border-t pt-3 space-y-2">
          <strong>{modeLabels[proposal.mode]} request · {proposal.status}</strong>
          <p>{proposal.reason}</p><p className="nm-muted">Requested by {proposal.requestedBy} · Generation {proposal.expectedGeneration}</p>
          {canReview && (proposal.status === "pending" || retry) && <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !settings.ready || proposal.expectedGeneration !== settings.generation} onClick={() => void submit({ action: "approve", proposalId: proposal.id })}>{retry ? "Retry approval" : "Approve mode change"}</Button>
            {proposal.status === "pending" && <Button variant="outline" size="sm" disabled={busy} onClick={() => void submit({ action: "reject", proposalId: proposal.id })}>Reject mode change</Button>}
          </div>}
        </div>;
      })}
      {actor.role === "User" && sameUnit && settings.ready && !pending && <form className="space-y-2 border-t pt-3" onSubmit={event => {
        event.preventDefault();
        if (change && change.generation === settings.generation && reason.trim()) void submit({ action: "propose", mode: change.mode, expectedGeneration: change.generation, reason: reason.trim() });
      }}>
        <label className="nm-select"><span>Proposed mode</span><select aria-label="Proposed mode" disabled={busy}
          value={change?.generation === settings.generation ? change.mode : ""} onChange={event => setChange(event.target.value ? { mode: event.target.value as Mode, generation: settings.generation } : undefined)}>
          <option value="">Select a mode</option>{(Object.keys(modeLabels) as Mode[]).filter(mode => mode !== settings.mode).map(mode => <option value={mode} key={mode}>{modeLabels[mode]}</option>)}
        </select></label>
        <label>Reason for mode change<Textarea disabled={busy} value={reason} required maxLength={450} onChange={event => setReason(event.target.value)} /></label>
        <Button type="submit" size="sm" disabled={busy || !change || change.generation !== settings.generation || !reason.trim()}>Request mode change</Button>
      </form>}
    </> : <p className="nm-muted" role="status">{result ? `Protection mode unavailable. ${result.error ?? "The backend response is incomplete."}` : "Loading protection mode…"}</p>}
    {actionError && <p className="nm-connection-error" role="alert">{actionError}</p>}
  </section>;
}
