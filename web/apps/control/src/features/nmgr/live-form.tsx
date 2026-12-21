import { canonicalLocation, locationLabel, marketplaceLocations } from "./locations";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { Entity, Kind, State } from "./model";

export function toDraft(e: Entity) {
  return { id: e.id, kind: e.kind, name: e.name, description: e.description, location: canonicalLocation(e.location), mandatory: e.mandatory, refs: e.refs, attributes: e.attributes, threshold: e.threshold, approver: e.approver };
}

export function LiveForm({ kind, initial, mode, state, controlUnit, approvers, busy, onCancel, onSave, embedded = false }: {
  kind: Kind; initial?: Entity | undefined; mode: string; state: State;
  sources: Array<"NeMo" | "F5">; controlUnit: string; approvers?: string[]; busy: boolean;
  onCancel: () => void; onSave: (draft: ReturnType<typeof toDraft>, intent?: "save" | "request-evaluation") => Promise<void>;
  embedded?: boolean;
}) {
  const approverOptions = [...new Set([...(approvers?.length ? approvers : ["Control Unit Approver"]), ...(initial?.approver ? [initial.approver] : [])])];
  const [draft, setDraft] = useState(() => initial ? toDraft(initial) : { id: `${kind === "Profile" ? "pf" : "gr"}-${crypto.randomUUID()}`, kind, name: "", description: "", location: "ALL", mandatory: false, refs: [] as string[], attributes: { bu: "", agent: "", data: "" }, threshold: 5, approver: approverOptions[0] ?? "Control Unit Approver" });
  const [guardQuery, setGuardQuery] = useState("");
  const guards = state.entities.filter(e => e.kind === "Guardrail" && e.deployed != null && !e.imported?.f5?.package && e.status !== "CANCELED" && e.status !== "DECOMMISSIONED" && !e.sourcePending && (!e.imported || e.imported.available && e.imported.bindable !== false));
  const selectedGuard = guards.find(e => draft.refs.includes(e.id));
  const profileSource = initial ? initial.provider ?? "NeMo" : selectedGuard ? selectedGuard.provider ?? "NeMo" : undefined;
  const matches = guards.filter(e => `${e.name} ${e.id}`.toLowerCase().includes(guardQuery.trim().toLowerCase()));
  const providers = new Set(matches.map(e => e.provider ?? "NeMo"));
  const batchSource = profileSource ?? (providers.size === 1 ? matches[0]?.provider ?? "NeMo" : undefined);
  const batch = matches.filter(e => (e.provider ?? "NeMo") === batchSource && !draft.refs.includes(e.id));
  return <section className={embedded ? undefined : "nm-card nm-padding nm-request-page"}>
    <form className={`nm-form nm-create-form nm-create-${kind.toLowerCase()}`} onSubmit={event => { event.preventDefault(); if (!busy) { if (kind === "Profile") void onSave(draft, "request-evaluation"); else void onSave(draft); } }}>
      <fieldset disabled={busy} className="nm-live-form-fields">
        {mode === "revise" && <p className="nm-callout">Save as revision {(initial?.version ?? 0) + 1}. The published revision stays active until this revision is approved and released.</p>}
        <label>{kind} Name<Input aria-label="Name" value={draft.name} maxLength={100} required placeholder={kind === "Guardrail" ? "e.g. Customer Support - Confidential Marker Filter" : "e.g. Customer Service Assistant"} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label>{kind === "Guardrail" ? "Control Intent" : "Use Case"}<Textarea aria-label={kind === "Guardrail" ? "Control intent" : "Use case"} value={draft.description} maxLength={2000} required placeholder={kind === "Guardrail" ? "Describe the risk this Guardrail should detect and the expected protection." : "Describe the application and conversations this Profile will protect."} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
        <div className="nm-create-fields nm-live-business-fields">
          <label>Control Unit<Input value={controlUnit} readOnly /></label>
          <label>Location<select className="nm-record-select w-full rounded-md border px-3 py-2" value={draft.location}
            onChange={event => setDraft({ ...draft, location: event.target.value })}>
            {marketplaceLocations.map(location => <option key={location} value={location}>{locationLabel(location)}</option>)}
            {draft.location && !marketplaceLocations.some(location => location === draft.location) &&
              <option value={draft.location}>{draft.location} (existing)</option>}
          </select></label>
          <label>Sign-Off Approver<select aria-label="Sign-Off Approver" className="h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-base leading-5 transition-colors outline-none" value={draft.approver ?? approverOptions[0]} onChange={e => setDraft({ ...draft, approver: e.target.value })}>{approverOptions.map(name => <option key={name} value={name}>{name}</option>)}</select></label>
        </div>
        {kind === "Guardrail" ? <label className="nm-check"><input type="checkbox" checked={draft.mandatory} onChange={e => setDraft({ ...draft, mandatory: e.target.checked })} />Mandatory for this location</label> :
          <fieldset className="nm-live-guardrails"><legend>Available Guardrails</legend><p className="nm-muted">The source follows the Guardrails configured by Tech. Select Guardrails from the same source.{profileSource && ` Current source: ${profileSource}.`}</p><p className="nm-muted">{draft.refs.length} selected</p>
            <Input aria-label="Search available Guardrails" placeholder="Search Guardrails…" value={guardQuery} onChange={e => setGuardQuery(e.target.value)} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" size="sm" variant="outline" disabled={busy || !batch.length}
                onClick={() => setDraft({ ...draft, refs: [...draft.refs, ...batch.map(e => e.id)] })}>
                Add all matches{batchSource ? ` · ${batchSource} (${batch.length})` : ""}
              </Button>
              {!batchSource && providers.size > 1 && <small>Select a Guardrail to set the provider for bulk selection.</small>}
              {!matches.length && guards.length > 0 && <small>No matching Guardrails</small>}
            </div>
            <div className="nm-guardrail-picker-list" role="region" aria-label="Available Guardrails" tabIndex={0}>
              {!guards.length && <p className="nm-callout">No published Guardrails are available. Publish a Guardrail before creating a Profile.</p>}
              {matches.map(e => <div className="nm-guardrail-picker-card rounded-lg border p-3" key={e.id}><label className="nm-check"><input type="checkbox" checked={draft.refs.includes(e.id)} disabled={!!profileSource && (e.provider ?? "NeMo") !== profileSource} onChange={event => setDraft({ ...draft, refs: event.target.checked ? [...draft.refs, e.id] : draft.refs.filter(id => id !== e.id) })} />{e.name}{e.mandatory && <span className="nm-badge">Mandatory</span>}</label><p className="nm-muted">{e.imported?.f5?.packageId ? `Default · ${e.imported.f5.versions[0]?.name ?? "—"}` : e.imported ? e.imported.publishedVersion ?? `in ${e.provider ?? "NeMo"}` : `v${e.deployed}`} · {e.provider ?? "NeMo"} · {e.imported ? "—" : locationLabel(e.location)}</p><p className="nm-muted">{e.description}</p></div>)}
            </div>
          </fieldset>}
        <div className="nm-actions"><Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
          {kind === "Profile" ? <>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { if (!busy) void onSave(draft, "save"); }}>Save Draft</Button>
            <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save & Request Evaluation"}</Button>
          </> : <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>}
        </div>
      </fieldset>
    </form>
  </section>;
}
