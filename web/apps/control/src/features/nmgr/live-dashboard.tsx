import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ProtectionSummary, percentage } from "./protection-summary";
import { EnforcementList } from "./enforcement-list";
import { LiveProfileMode } from "./live-profile-mode";
import { useLiveDashboardRead } from "./use-live-dashboard-read";
import { deployedEntity, isTerminalStatus, type Entity, type State } from "./model";
import type { NmgrActor, NmgrBinding } from "../../../marketplace-server/nmgr";

import type { dashboardTelemetry } from "../../../marketplace-server/nmgr-dashboard";

type Summary = Awaited<ReturnType<typeof dashboardTelemetry>> & { counts: { profiles: number; guardrails: number } };
type Traffic = Summary["metrics"];
type ProfileStats = Summary["profiles"][string];
type PolicyStats = NonNullable<ProfileStats["policies"]>[string];
const unavailable: Traffic = { runtimeConnected: false, traffic: null, passed: null, blocked: null, modified: null, errors: null };
const noExecutions: PolicyStats = { scans: 0, avgMs: null, errors: 0, detected: 0, blocked: 0 };

type DashboardProps = {
  state: State; bindings: Record<string, NmgrBinding>; actor: NmgrActor; headers: HeadersInit; refresh: number;
  onCreate: () => void; onOpen: (item: Entity) => void;
};
export function LiveDashboard({ state, bindings, actor, headers, refresh, onCreate, onOpen }: DashboardProps) {
  const [unit, setUnit] = useState("All");
  const [expanded, setExpanded] = useState("");
  const available = state.entities.filter(item => item.imported?.available !== false);
  const published = available.filter(item => item.deployed != null && !isTerminalStatus(item.status)).map(deployedEntity);
  const units = [...new Set([...available.map(item => item.unit), ...published.map(item => item.unit)])].sort();
  const activeUnit = units.includes(unit) ? unit : "All";
  const visible = published.filter(item => activeUnit === "All" || item.unit === activeUnit);
  const profiles = visible.filter(item => item.kind === "Profile");
  const selected = profiles.find(item => item.id === expanded);
  const params = new URLSearchParams();
  if (activeUnit !== "All") params.set("unit", activeUnit);
  if (selected && selected.provider !== "F5") params.set("detailProfile", selected.id);
  const path = `/api/nmgr/v1/dashboard/summary${params.size ? `?${params}` : ""}`;
  const result = useLiveDashboardRead<Summary>(path, headers, refresh);
  const summary = result?.data?.metrics && result.data.counts ? result.data : undefined;
  const metrics = summary?.metrics ?? unavailable;
  return <>
    <div className="nm-card nm-padding mb-4"><label className="nm-select nm-live-unit-filter"><span>Control Unit</span>
      <select aria-label="Control Unit" value={activeUnit} onChange={event => { setUnit(event.target.value); setExpanded(""); }}>
        {["All", ...units].map(value => <option key={value}>{value}</option>)}
      </select></label></div>
    <ProtectionSummary metrics={metrics} profiles={summary?.counts.profiles ?? profiles.length} guardrails={summary?.counts.guardrails ?? visible.filter(item => item.kind === "Guardrail").length} onNewGuardrail={actor.role === "User" ? onCreate : undefined} />
    <div className="nm-muted nm-live-metrics-note">
      {result === undefined ? <p role="status">Loading traffic metrics…</p> : !metrics.runtimeConnected && <p>Traffic metrics unavailable.</p>}
      {!!result?.error && <p role="alert">{result.error}</p>}
      {summary?.issues?.map((issue, index) => <p key={index}>{issue}</p>)}
      <p>— indicates an unavailable measurement.</p>
    </div>
    <EnforcementList publishedCount={p => p.imported && !bindings[`${p.id}@${p.deployed}`]?.publishedRefs ? undefined : p.deployedRefs.length} profiles={profiles} state={state} role={actor.role} onModeChange={() => {}} live
      expandedProfile={selected?.id ?? ""} onExpandedProfileChange={setExpanded}
      renderOperations={profile => <LiveProfileOperations key={JSON.stringify([profile.id, profile.deployed, bindings[`${profile.id}@${profile.deployed}`]?.guardrailId])}
        profile={profile} state={state} bindings={bindings} actor={actor} headers={headers} refresh={refresh} stats={summary?.profiles?.[profile.id]} onOpen={onOpen} />} />
  </>;
}

function publishedGuardrail(guardrail: Entity | undefined, profile: Entity, bindings: Record<string, NmgrBinding>) {
  if (!guardrail) return undefined;
  const pinned = bindings[`${profile.id}@${profile.deployed}`]?.publishedRefs?.[guardrail.id];
  if (!pinned) return guardrail.deployed != null ? deployedEntity(guardrail) : undefined;
  // Profiles keep the approved remote version even after a Guardrail is published again.
  const candidates = Object.keys(guardrail.revisions ?? {});
  if (guardrail.version === guardrail.deployed) candidates.push(String(guardrail.version));
  const revision = candidates.find(version => {
    const binding = bindings[`${guardrail.id}@${version}`];
    return binding && (guardrail.provider === "F5"
      ? binding.f5?.scannerId === pinned.policyId && binding.f5?.versionId === pinned.policyVersion
      : binding.policyId === pinned.policyId && binding.publishedVersion === pinned.policyVersion);
  });
  return revision ? guardrail.revisions?.[Number(revision)] ?? (Number(revision) === guardrail.version ? guardrail : undefined) : undefined;
}

function LiveProfileOperations({ profile, state, bindings, actor, headers, refresh, stats, onOpen }: Omit<DashboardProps, "onCreate"> & { profile: Entity; stats: ProfileStats | undefined }) {
  const metrics = stats?.metrics;
  return <section className="nm-dashboard-profile-operations space-y-4" aria-label={`Operations for ${profile.name}`}>
    {profile.provider === "F5" ? <p className="nm-muted">Runtime protection mode unavailable for F5 Profiles.</p> : <LiveProfileMode profile={profile} actor={actor} headers={headers} refresh={refresh} />}
    <section aria-label="Profile traffic" className="nm-card nm-padding"><h3>Profile traffic · Last 10 minutes</h3>
      <dl className="nm-operation-card-metrics">
        {([["Scans", metrics?.traffic], ["Passed", metrics?.passed], ["Blocked", metrics?.blocked], ["Modified", metrics?.modified], ["Errors", metrics?.errors]] as const)
          .map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? "—"}</dd></div>)}
      </dl>
    </section>
    <div className="nm-operation-cards" data-profile-layout="cards">
      {profile.deployedRefs.map(id => {
        const guardrail = state.entities.find(item => item.id === id && item.kind === "Guardrail");
        const published = publishedGuardrail(guardrail, profile, bindings);
        const policyId = bindings[`${profile.id}@${profile.deployed}`]?.publishedRefs?.[id]?.policyId
          ?? bindings[`${id}@${guardrail?.deployed}`]?.policyId ?? guardrail?.imported?.remoteId;
        const policy = policyId && stats?.policies ? stats.policies[policyId] ?? noExecutions : undefined;
        return <article key={id} className="nm-operation-card rounded-lg border bg-white" aria-label={published?.name ?? id}>
          <header className="nm-operation-card-header"><div className="min-w-0 flex-1 space-y-2">
            <strong>{published?.name ?? id}</strong><div className="flex flex-wrap gap-2 text-xs"><span className="nm-badge">{published?.provider ?? profile.provider ?? "NeMo"}</span>{!published && <span className="nm-muted">Published metadata unavailable</span>}</div>
          </div></header>
          <dl className="nm-operation-card-metrics">
            <div><dt>Scans</dt><dd>{policy?.scans ?? "—"}</dd></div>
            <div><dt>Avg response</dt><dd>{policy?.avgMs == null ? "—" : `${Number(policy.avgMs.toFixed(2))} ms`}</dd></div>
            {([["Errors", policy?.errors], ["Detected", policy?.detected], ["Blocked", policy?.blocked]] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? "—"}<small>{percentage(value, policy?.scans)}</small></dd></div>)}
          </dl>
          {guardrail && <div className="border-t p-4"><Button size="sm" variant="outline" onClick={() => onOpen(guardrail)}>View Guardrail</Button></div>}
        </article>;
      })}
      {!profile.deployedRefs.length && <p className="nm-empty">{profile.imported && !bindings[`${profile.id}@${profile.deployed}`]?.publishedRefs ? "Published Guardrail references unavailable." : "No published Guardrail references."}</p>}
    </div>
    <Button variant="outline" onClick={() => onOpen(profile)}>View Profile configuration</Button>
  </section>;
}
