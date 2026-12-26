import { normalizeAttributes, normalizeLocation, locationLabel, marketplaceLocations } from "./locations";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { Entity, Kind, State } from "./model";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";

type Bindings = Record<string, NmgrBinding>;
type RuleBinding = NonNullable<NmgrBinding["publishedRefs"]>[string];

// Use the same binding identity as the server. F5's display name alone may
// be identical for two distinct scanner versions.
export function boundRuleVersion(rule: Entity, pinned: RuleBinding, bindings: Bindings) {
  const active = bindings[rule.id + "@" + rule.deployed];
  const latestId = active?.f5?.scannerId ?? active?.policyId ?? rule.imported?.remoteId;
  const latest = active?.f5?.versionId ?? active?.publishedVersion ?? rule.imported?.publishedVersion;
  const label = rule.imported?.f5?.versions.find(version => version.id === pinned.policyVersion)?.name;
  const released = !rule.imported && Object.entries(bindings).find(([key, binding]) =>
    key.startsWith(rule.id + "@") && binding.released && (pinned.f5
      ? binding.f5?.scannerId === pinned.policyId && binding.f5.versionId === pinned.policyVersion
      : binding.policyId === pinned.policyId && binding.publishedVersion === pinned.policyVersion));
  return {
    label: label || (released ? "v" + released[0].split("@")[1] : pinned.policyVersion),
    changed: !!latest && (latest !== pinned.policyVersion || (!!latestId && latestId !== pinned.policyId)),
  };
}

function copiedRefs(initial: Entity | undefined, guards: Entity[], bindings: Bindings) {
  if (!initial) return [];
  if (!initial.imported?.f5 || initial.deployed != null) {
    const refs = initial.imported?.f5 ? initial.deployedRefs : initial.refs;
    return refs.filter(id => guards.some(g => g.id === id));
  }
  // An external draft has no deployedRefs. Its catalog membership can also
  // include rules whose enabled flag was never reported.
  const enabled = new Set(initial.imported.f5.scannerBindings.filter(r => r.enabled === true).map(r => r.id));
  return initial.refs.filter(id => {
    const rule = guards.find(g => g.id === id);
    if (rule?.provider !== "F5" || rule.unit !== initial.unit || !initial.sourceInstanceId ||
      rule.sourceInstanceId !== initial.sourceInstanceId) return false;
    if (rule.imported) return rule.imported.bindable === true && enabled.has(rule.imported.remoteId);
    const binding = bindings[id + "@" + rule.deployed];
    return !!binding?.released && binding.f5?.sourceId === initial.sourceInstanceId &&
      !!binding.f5.scannerId && enabled.has(binding.f5.scannerId);
  });
}

export function toDraft(e: Entity) {
  return { id: e.id, kind: e.kind, name: e.name, description: e.description, location: normalizeLocation(e.location), mandatory: e.mandatory, refs: e.refs, attributes: normalizeAttributes(e.attributes), threshold: e.threshold, approver: e.approver,
    ...(e.kind === "Profile" && e.deployed !== e.version && e.upgradeRefs?.length ? { upgradeRefs: e.upgradeRefs } : {}) };
}

export function LiveForm({ kind, initial, mode, state, bindings = {}, controlUnit, approvers, busy, onCancel, onSave, embedded = false }: {
  kind: Kind; initial?: Entity | undefined; mode: string; state: State;
  bindings?: Bindings;
  sources: Array<"NeMo" | "F5">; controlUnit: string; approvers?: string[]; busy: boolean;
  onCancel: () => void; onSave: (draft: ReturnType<typeof toDraft>, intent?: "save" | "request-evaluation") => Promise<void>;
  embedded?: boolean;
}) {
  const approverOptions = [...new Set([...(approvers?.length ? approvers : ["Control Unit Approver"]), ...(mode !== "copy" && initial?.approver ? [initial.approver] : [])])];
  const selectable = (e: Entity) => e.kind === "Guardrail" && e.deployed != null && !e.imported?.f5?.package && e.status !== "CANCELED" && e.status !== "DECOMMISSIONED" && !e.sourcePending && (!e.imported || e.imported.available && e.imported.bindable !== false);
  const guards = state.entities.filter(selectable);
  const base = initial?.deployed != null && mode !== "copy" ? bindings[initial.id + "@" + initial.deployed] : undefined;
  const [draft, setDraft] = useState<ReturnType<typeof toDraft>>(() => initial && mode !== "copy" ? toDraft(initial) : { id: `${kind === "Profile" ? "pf" : "gr"}-${crypto.randomUUID()}`, kind,
    name: initial ? (initial.name.slice(0, 90) + " - managed") : "", description: initial?.description ?? "",
    location: normalizeLocation(initial?.location), mandatory: initial?.mandatory ?? false,
    refs: copiedRefs(initial, guards, bindings),
    attributes: normalizeAttributes(initial?.attributes), threshold: initial?.threshold ?? 5, approver: approverOptions[0] ?? "Control Unit Approver" });
  const [guardQuery, setGuardQuery] = useState("");
  const selectedGuard = guards.find(e => draft.refs.includes(e.id));
  const profileSource = initial ? initial.provider ?? "NeMo" : selectedGuard ? selectedGuard.provider ?? "NeMo" : undefined;
  const matches = guards.filter(e => `${e.name} ${e.id}`.toLowerCase().includes(guardQuery.trim().toLowerCase()));
  const providers = new Set(matches.map(e => e.provider ?? "NeMo"));
  const batchSource = profileSource ?? (providers.size === 1 ? matches[0]?.provider ?? "NeMo" : undefined);
  const batch = matches.filter(e => (e.provider ?? "NeMo") === batchSource && !draft.refs.includes(e.id));
  function selectRule(id: string, selected: boolean) {
    setDraft({ ...draft, refs: selected ? [...draft.refs, id] : draft.refs.filter(ref => ref !== id),
      ...(!selected && draft.upgradeRefs?.length ? { upgradeRefs: draft.upgradeRefs.filter(ref => ref !== id) } : {}) });
  }
  return <section className={embedded ? undefined : "nm-card nm-padding nm-request-page"}>
    <form className={`nm-form nm-create-form nm-create-${kind.toLowerCase()}`} onSubmit={event => { event.preventDefault(); if (!busy) { if (kind === "Profile") void onSave(draft, "request-evaluation"); else void onSave(draft); } }}>
      <fieldset disabled={busy} className="nm-live-form-fields">
        {mode === "copy" && <p className="nm-callout">New draft based on {initial?.name}. {kind === "Profile"
          ? "Review the available Guardrails and their current versions before evaluation."
          : "Only requirements are copied. Tech must configure the new Guardrail."} The original stays unchanged.</p>}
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
          <fieldset className="nm-live-guardrails"><legend>Available Guardrails</legend>
            <p className="nm-muted"><span>{draft.refs.length} selected</span> · {profileSource ?? "Choose Guardrails from a single provider"}</p>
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
              {matches.map(e => {
                const checked = draft.refs.includes(e.id);
                const retained = checked && mode !== "copy" && initial?.deployed != null && initial.deployedRefs.includes(e.id);
                const previous = retained && base?.released && base.publishedRefs?.[e.id];
                const bound = previous ? boundRuleVersion(e, previous, bindings) : undefined;
                const latest = e.imported?.f5?.versions.find(v => v.id === e.imported?.f5?.currentVersionId)?.name
                  ?? e.imported?.publishedVersion ?? `v${e.deployed}`;
                const upgrades = draft.upgradeRefs ?? [];
                return <div className="nm-guardrail-picker-card rounded-lg border p-3" key={e.id}>
                  <label className="nm-check"><input type="checkbox" checked={checked} disabled={!!profileSource && (e.provider ?? "NeMo") !== profileSource}
                    onChange={event => selectRule(e.id, event.target.checked)} />{e.name}{e.mandatory && <span className="nm-badge">Mandatory</span>}</label>
                  <p className="nm-muted">{e.imported?.f5?.packageId && "Default · "}
                    {retained ? bound ? `Bound version · ${bound.label}` : "Bound version unavailable" : latest} · {e.provider ?? "NeMo"} · {locationLabel(e.location)}</p>
                  <p className="nm-muted">{e.description}</p>
                  {retained && (!bound || bound.changed) && <label className="nm-check nm-rule-upgrade">
                    <input type="checkbox" checked={upgrades.includes(e.id)} aria-label={`Use latest version of ${e.name}`}
                      onChange={event => setDraft({ ...draft, upgradeRefs: event.target.checked
                        ? [...upgrades, e.id] : upgrades.filter(id => id !== e.id) })} />
                    Use latest version · {latest}
                  </label>}
                </div>;
              })}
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
