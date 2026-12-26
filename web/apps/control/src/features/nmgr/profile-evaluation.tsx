import { ViewResults } from "./view-results";
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { NmgrJob } from "../../../marketplace-server/nmgr";
import { sourceLabel, type Entity, type State } from "./model";
import { catalogStatus, workspaceStatusLabel } from "./status-label";
import { CheckboxFilter, matchesFilters, studioStatuses, type Filters } from "./studio";
import { CandidateProgress, evaluationAction, type EvaluationJob } from "./evaluation-records";
import { profileStatusTone, ProfileVersions } from "./profile-review";

import { marketplaceLocations } from "./locations";
const evaluationFilterFields = [
  { key: "provider", label: "Provider", options: ["NeMo", "F5"] },
  { key: "status", label: "Status", options: studioStatuses },
  { key: "unit", label: "Control unit", options: ["ISS", "RMG", "LCS", "Line 1.5", "Line 2"] },
  { key: "bu", label: "BSU", options: ["CBG", "IBG", "ISS", "RMG", "Compliance", "GFM", "GFMT"] },
  { key: "location", label: "Location", options: marketplaceLocations },
  { key: "agent", label: "Agent type", options: ["Customer", "Employee", "Financials", "Security", "Productivity"] },
  { key: "data", label: "Data type", options: ["Financial data", "Personal data", "No sensitive data"] },
] as const;

function evaluationDate(value: string) {
  return new Date(value).toLocaleString("en-GB", { timeZone: "Asia/Shanghai" });
}

function EvaluationList({ kind, items, search, onSearch, filters, onFilters, onOpen }: {
  kind: "Guardrail" | "Profile";
  items: Entity[]; search: string; onSearch: (value: string) => void; filters: Filters; onFilters: (value: Filters) => void; onOpen: (id: string) => void;
}) {
  const [page, setPage] = useState(1);
  const rows = useMemo(() => items.filter(item =>
    `${item.name} ${item.description} ${item.id}`.toLowerCase().includes(search.trim().toLowerCase()) && matchesFilters(item, filters))
    .sort((a, b) => b.updated.localeCompare(a.updated)), [items, search, filters]);
  const pages = Math.max(1, Math.ceil(rows.length / 8));
  const current = Math.min(page, pages);
  useEffect(() => { setPage(1); }, [search, filters]);
  const singular = kind === "Profile" ? "profile" : "guardrail";
  return <section className="nm-card nm-pf-evaluation-list" aria-label={`${kind} Evaluation`}>
    <div className="nm-pf-evaluation-toolbar">
      <div className="nm-search"><Search size={17} /><Input aria-label={`Search ${kind === "Profile" ? "profiles" : "guardrails"}`} placeholder={`Search ${singular}s…`} value={search} onChange={event => onSearch(event.target.value)} /></div>
      <div className="nm-pf-filter-grid">{evaluationFilterFields.map(field => <CheckboxFilter formatStatus={workspaceStatusLabel} key={field.key} label={field.label} options={[...field.options]} selected={filters[field.key] ?? []} kind={kind}
        onChange={value => onFilters({ ...filters, [field.key]: value })} />)}</div>
    </div>
    <div className="nm-scroll"><table>
      <thead><tr><th>{kind}</th><th>Status</th><th>Ctrl Unit</th><th>Last Modified</th><th><span className="sr-only">Open</span></th></tr></thead>
      <tbody>{rows.slice((current - 1) * 8, current * 8).map(item => <tr key={item.id}>
        <td><button className="nm-live-record-name nm-pf-profile-link" onClick={() => onOpen(item.id)}>{item.name}</button><small>{kind === "Profile" ? <ProfileVersions item={item} /> : `${sourceLabel(item)} · ${item.imported ? "Imported" : `v${item.version}`}`}</small></td>
        <td><span className={`nm-badge ${profileStatusTone(catalogStatus(item))}`}>{workspaceStatusLabel(catalogStatus(item))}</span></td>
        <td>{item.unit}</td><td><time dateTime={item.updated}>{evaluationDate(item.updated)}</time></td>
        <td><Button size="icon" variant="ghost" aria-label={`Open ${item.name}`} onClick={() => onOpen(item.id)}><ChevronRight size={16} /></Button></td>
      </tr>)}</tbody>
    </table></div>
    {!rows.length && <p className="nm-empty">No {kind === "Profile" ? "Profiles" : "Guardrails"} match these filters.</p>}
    <footer className="nm-pagination"><span>{rows.length ? `${(current - 1) * 8 + 1}–${Math.min(current * 8, rows.length)}` : "0"} of {rows.length}</span>
      <Button size="sm" variant="outline" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</Button><span>Page {current} / {pages}</span>
      <Button size="sm" variant="outline" disabled={current === pages} onClick={() => setPage(current + 1)}>Next</Button></footer>
  </section>;
}

function ProfileEvaluationSide({ needsValidation, item, state, busy, job, canEvaluate, evaluationJobs, onBack, onRun, onReconcile, onOpenGuardrail }: {
  needsValidation: boolean; item: Entity; state: State; busy: boolean; job?: NmgrJob | undefined; onBack: () => void;
  evaluationJobs: readonly EvaluationJob[];
  canEvaluate: boolean;
  onRun: () => void; onReconcile: () => Promise<boolean>; onOpenGuardrail: (id: string) => void;
}) {
  const evaluating = job?.purpose === "profile-evaluation" && (job.status === "pending" || job.status === "uncertain" || job.inflight);
  const recovering = job?.purpose === "profile-evaluation" && job.status === "failed";
  const running = evaluating || evaluationJobs.some(task => task.status === "pending");
  const canRun = canEvaluate && !busy && !running && !recovering;
  const recoverable = job && !job.canCorrect && job.canResume !== false && job.purpose !== "draft-sync" && (["failed", "uncertain"].includes(job.status) || job.inflight === true);
  return <div className="nm-pf-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onBack(); }}>
    <aside className="nm-pf-sheet nm-pf-evaluation-side" role="dialog" aria-label="Profile Evaluation details">
      <div className="nm-pf-sheet-head">
        <div><Button variant="ghost" onClick={onBack} className="nm-pf-back-inline">← Back to Profiles</Button><h2>{item.name}</h2></div>
        <Button size="icon" variant="ghost" aria-label="Close" onClick={onBack}><X size={18} /></Button>
      </div>
      <div className="nm-pf-sheet-body">
        <div className="nm-pf-active"><span className={`nm-badge ${profileStatusTone(catalogStatus(item))}`}>{workspaceStatusLabel(catalogStatus(item))}</span><ProfileVersions item={item} /></div>
        <div className="nm-pf-side-facts">
          <span>{item.unit}</span><span>{item.location}</span><span>{item.provider ?? "NeMo"}</span>
        </div>
        <div className="nm-pf-side-actions">
          <Button disabled={!canRun} onClick={onRun}>{evaluationAction(item)}</Button>
          <ViewResults key={item.id} item={item} />
        </div>
        {item.status === "DRAFT" && <p className="nm-callout">Waiting for the Control Unit User to request evaluation for this revision.</p>}
        <CandidateProgress jobs={evaluationJobs} />
        {item.status === "TEST READY" && !needsValidation && canRun && <p className="nm-callout">Review this revision before starting the evaluation.</p>}
        {needsValidation && canRun &&
          <p className="nm-callout">Evaluate this revision again using the current settings before sign-off.</p>}
        {!needsValidation && item.status === "TEST PASSED" && <p className="nm-callout nm-pf-success-callout">Evaluation completed. The Control Unit User can now review the results and request signoff.</p>}
        {item.status === "TEST FAILED" && <p className="nm-callout nm-pf-failure-callout">Review the failed evaluation before trying again.</p>}
        {evaluating && <div role="status" className="nm-callout"><strong>{job.status === "uncertain" ? "Verifying the evaluation outcome…" : "Evaluation in progress…"}</strong>{job.dataset && <p>Dataset: {job.dataset}</p>}</div>}
        {job?.message && (["failed", "uncertain"].includes(job.status) || job.inflight) && <p role="alert" className="nm-callout nm-connection-error">{job.message}</p>}
        {recoverable && <div><Button variant="outline" disabled={busy} onClick={() => void onReconcile()}>Reconcile with {item.provider ?? "NeMo"}</Button></div>}
        <div><h3>Guardrails ({item.refs.length})</h3><ul className="nm-live-refs">{item.refs.map(ref => <li key={ref}><button type="button" className="nm-link" onClick={() => onOpenGuardrail(ref)}>{state.entities.find(entity => entity.id === ref)?.name ?? "Unavailable Guardrail"}</button></li>)}</ul></div>
      </div>
    </aside>
  </div>;
}

export function ProfileEvaluationWorkbench({ needsValidation = false, items, state, selectedId, busy, job, onSelect, onReconcile, onOpenGuardrail, onOpenEvaluation, canEvaluate, evaluationJobs = [] }: {
  needsValidation?: boolean; onOpenEvaluation: () => void; canEvaluate: boolean; evaluationJobs?: readonly EvaluationJob[];
  items: Entity[]; state: State; selectedId: string; busy: boolean; job?: NmgrJob | undefined;
  onSelect: (id: string) => void; onReconcile: (item: Entity) => Promise<boolean>; onOpenGuardrail: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const selected = items.find(item => item.id === selectedId);
  return <>
    <EvaluationList kind="Profile" items={items} search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} onOpen={onSelect} />
    {selected && <ProfileEvaluationSide needsValidation={needsValidation} item={selected} state={state} busy={busy} canEvaluate={canEvaluate} job={job} onBack={() => onSelect("")}
      evaluationJobs={evaluationJobs} onRun={onOpenEvaluation} onReconcile={() => onReconcile(selected)} onOpenGuardrail={onOpenGuardrail} />}
  </>;
}

/** The Guardrail Evaluation queue uses the same compact cards and filters as Profile Evaluation. */
export function GuardrailEvaluationList({ items, onOpen }: { items: Entity[]; onOpen: (id: string) => void }) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  return <EvaluationList kind="Guardrail" items={items} search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} onOpen={onOpen} />;
}
