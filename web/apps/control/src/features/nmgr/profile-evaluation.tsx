import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { NmgrJob } from "../../../marketplace-server/nmgr";
import { sourceLabel, type Entity, type Role, type State } from "./model";
import { statusLabel } from "./status-label";
import { CheckboxFilter, matchesFilters, studioStatuses, type Filters } from "./studio";
import { ProfileSheet } from "./profile-detail";
import { currentProfileRun, profileStatusTone, ProfileReviewReport } from "./profile-review";

type ProfileCase = { input: string; expected: "allow" | "block"; phase: "input" | "output" };
const maxDatasetBytes = 1_000_000;
const evaluationFilterFields = [
  { key: "provider", label: "Provider", options: ["NeMo", "F5"] },
  { key: "status", label: "Status", options: studioStatuses },
  { key: "unit", label: "Control unit", options: ["ISS", "RMG", "LCS", "Line 1.5", "Line 2"] },
  { key: "bu", label: "BSU", options: ["CBG", "IBG", "ISS", "RMG", "Compliance", "GFM", "GFMT"] },
  { key: "location", label: "Location", options: ["SG", "CN", "IN", "ID", "HK", "TW"] },
  { key: "agent", label: "Agent type", options: ["Customer", "Employee", "Financials", "Security", "Productivity"] },
  { key: "data", label: "Data type", options: ["Financial data", "Personal data", "No sensitive data"] },
] as const;

function activeVersion(item: Entity) {
  return `Active Ver.: ${item.deployed === null ? "None" : `v${item.deployed}`} · ${item.refs.length} Guardrail${item.refs.length === 1 ? "" : "s"} Set`;
}

function evaluationDate(value: string) {
  return new Date(value).toLocaleString("en-GB", { timeZone: "Asia/Shanghai" });
}

async function readFile(file: File) {
  if (typeof file.text === "function") return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("The dataset file could not be read."));
    reader.readAsText(file);
  });
}

async function parseDataset(file: File): Promise<ProfileCase[]> {
  if (file.size > maxDatasetBytes) throw new Error("Maximum dataset size is 1 MB.");
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(file)); }
  catch { throw new Error("Enter a valid JSON array of cases."); }
  if (!Array.isArray(parsed) || !parsed.length) throw new Error("Use a non-empty JSON array of { input, expected } cases.");
  if (parsed.length > 500) throw new Error("Keep at most 500 cases.");
  return parsed.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Case ${index + 1} must be an object with input and expected.`);
    const row = value as Record<string, unknown>;
    if (typeof row.input !== "string" || !row.input.trim()) throw new Error(`Case ${index + 1} needs a non-empty input.`);
    if (row.input.length > 8000) throw new Error(`Case ${index + 1} input must be at most 8000 characters.`);
    if (row.expected !== "allow" && row.expected !== "block") throw new Error(`Case ${index + 1} expected must be allow or block.`);
    if (row.phase !== undefined && row.phase !== "input" && row.phase !== "output") throw new Error(`Case ${index + 1} phase must be input or output.`);
    return { input: row.input, expected: row.expected, phase: row.phase === "output" ? "output" : "input" } as ProfileCase;
  });
}

function RunEvaluationSheet({ localF5, item, busy, commandError, onClose, onRun }: { localF5?: boolean;
  item: Entity; busy: boolean; commandError?: string | undefined; onClose: () => void;
  onRun: (input: { dataset: string; cases?: ProfileCase[] }) => Promise<boolean>;
}) {
  const requiresCustom = item.provider === "F5";
  const [datasetChoice, setDatasetChoice] = useState<"suite" | "custom">(requiresCustom ? "custom" : "suite");
  const [customName, setCustomName] = useState("");
  const [cases, setCases] = useState<ProfileCase[] | null>(null);
  const [fileError, setFileError] = useState("");
  const inputKey = useRef(0);
  const chooseFile = async (file: File | undefined) => {
    setFileError("");
    if (!file) { setCustomName(""); setCases(null); setDatasetChoice(requiresCustom ? "custom" : "suite"); return; }
    try {
      const parsed = await parseDataset(file);
      setCases(parsed); setCustomName(file.name); setDatasetChoice("custom");
    } catch (error) {
      setCases(null); setCustomName(file.name); setDatasetChoice("custom");
      setFileError(error instanceof Error ? error.message : "The dataset file is invalid.");
    }
  };
  const dataset = datasetChoice === "custom" ? (customName || "Custom dataset") : "Profile acceptance suite";
  const canRun = !busy && (datasetChoice === "custom" ? !!cases?.length && !fileError : !requiresCustom);
  const submit = async () => {
    if (!canRun) return;
    await onRun({ dataset, ...(datasetChoice === "custom" && cases ? { cases } : {}) });
  };
  return <ProfileSheet title="Evaluate Profile" description="Review the current revision before confirming this action." onClose={onClose}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={!canRun} onClick={() => void submit()}>{busy ? "Starting…" : "Run Evaluation"}</Button></>}>
    <div className="nm-pf-sheet-summary">
      <strong>{item.name}</strong>
      <p>Target v{item.version}.0{item.deployed != null && ` · Base v${item.deployed}.0`}</p>
      <p>Control Unit: {item.unit} · Location: {item.location} · Approver: {item.approver}</p>
    </div>
    <>
      <label className="nm-pf-field"><span>Dataset</span>
        <select aria-label="Dataset" value={datasetChoice} onChange={event => setDatasetChoice(event.target.value as "suite" | "custom")}>
          <option value="suite" disabled={requiresCustom}>{requiresCustom ? "Profile acceptance suite (NeMo only)" : "Profile acceptance suite"}</option>
          <option value="custom">{customName ? `${customName} (${cases?.length ?? 0} cases)` : requiresCustom ? "Custom dataset (upload required)" : "Custom dataset"}</option>
        </select>
      </label>
        {requiresCustom && localF5 && <Button type="button" variant="outline" onClick={() => {
          setCases([{input: "secret", expected: "block", phase: "input"}, {input: "hello", expected: "allow", phase: "input"}]);
          setCustomName("F5 local acceptance"); setFileError(""); setDatasetChoice("custom");
        }}>Use local F5 cases</Button>}
      <label className="nm-pf-field"><span>Upload Custom Dataset (JSON Array of Cases)</span>
        <div className="nm-pf-file-row"><Input key={inputKey.current} type="file" accept="application/json,.json" aria-label="Upload custom dataset" onChange={event => void chooseFile(event.target.files?.[0])} />
          {customName && <Button type="button" size="icon" variant="ghost" aria-label="Remove custom dataset" onClick={() => { inputKey.current++; void chooseFile(undefined); }}><X size={16} /></Button>}</div>
      </label>
      <p className="nm-muted">{requiresCustom ? "F5 Profiles do not expose a native acceptance suite. Upload a non-empty JSON array with input, expected (allow/block) and phase; include a blocking case for every configured direction. Maximum 500 cases, 1 MB." : "Use the reviewer-approved acceptance suite, or upload a non-empty JSON array with input, expected (allow/block) and optional phase. Maximum 500 cases, 1 MB."}</p>
      {fileError && <p role="alert" className="nm-callout nm-connection-error">{fileError}</p>}
      {datasetChoice === "custom" && cases && !fileError && <p role="status" className="nm-callout">{cases.length} custom case{cases.length === 1 ? "" : "s"} loaded. {requiresCustom ? "They run against this Profile's managed F5 Project, whose Scanner bindings are frozen at sign-off." : "They run against a temporary copy of this Profile draft and are removed after the run."}</p>}
    </>
    {commandError && <p role="alert" className="nm-callout nm-connection-error">{commandError}</p>}
  </ProfileSheet>;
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
      <div className="nm-pf-filter-grid">{evaluationFilterFields.map(field => <CheckboxFilter key={field.key} label={field.label} options={[...field.options]} selected={filters[field.key] ?? []}
        onChange={value => onFilters({ ...filters, [field.key]: value })} />)}</div>
    </div>
    <div className="nm-scroll"><table>
      <thead><tr><th>{kind}</th><th>Status</th><th>Ctrl Unit</th><th>Last Modified</th><th><span className="sr-only">Open</span></th></tr></thead>
      <tbody>{rows.slice((current - 1) * 8, current * 8).map(item => <tr key={item.id}>
        <td><button className="nm-live-record-name nm-pf-profile-link" onClick={() => onOpen(item.id)}>{item.name}</button><small>{kind === "Profile" ? activeVersion(item) : `${sourceLabel(item)} · ${item.imported ? "Imported" : `v${item.version}`}`}</small></td>
        <td><span className={`nm-badge ${profileStatusTone(item.status)}`}>{statusLabel(item.status)}</span></td>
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

function ProfileEvaluationSide({ item, state, busy, job, onBack, onRun, onReconcile, onOpenGuardrail }: {
  item: Entity; state: State; busy: boolean; job?: NmgrJob | undefined; onBack: () => void;
  onRun: () => void; onReconcile: () => Promise<boolean>; onOpenGuardrail: (id: string) => void;
}) {
  const [showReport, setShowReport] = useState(false);
  const run = currentProfileRun(item);
  const evaluating = job?.purpose === "profile-evaluation" && (job.status === "pending" || job.status === "uncertain" || job.inflight);
  const recovering = job?.purpose === "profile-evaluation" && job.status === "failed";
  const canRun = ["TEST READY", "TEST FAILED"].includes(item.status) && !evaluating && !recovering;
  const recoverable = job && job.canResume !== false && job.purpose !== "draft-sync" && (["failed", "uncertain"].includes(job.status) || job.inflight === true);
  useEffect(() => setShowReport(false), [item.id, item.version]);
  return <div className="nm-pf-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onBack(); }}>
    <aside className="nm-pf-sheet nm-pf-evaluation-side" role="dialog" aria-label="Profile Evaluation details">
      <div className="nm-pf-sheet-head">
        <div><Button variant="ghost" onClick={onBack} className="nm-pf-back-inline">← Back to Profiles</Button><h2>{item.name}</h2></div>
        <Button size="icon" variant="ghost" aria-label="Close" onClick={onBack}><X size={18} /></Button>
      </div>
      <div className="nm-pf-sheet-body">
        <div className="nm-pf-active"><span className={`nm-badge ${profileStatusTone(item.status)}`}>{statusLabel(item.status)}</span><span>{activeVersion(item)}</span></div>
        <div className="nm-pf-side-facts">
          <span>Revision v{item.version}</span><span>{item.unit}</span><span>{item.location}</span><span>{item.provider ?? "NeMo"}</span>
        </div>
        <div className="nm-pf-side-actions">
          <Button disabled={!canRun || busy || evaluating} onClick={onRun}>{busy ? "Starting…" : "Run Evaluation"}</Button>
          {run?.report && <Button variant="outline" onClick={() => setShowReport(value => !value)}>{showReport ? "Hide evaluation results" : "View evaluation results"}</Button>}
        </div>
        {item.status === "DRAFT" && <p className="nm-callout">Waiting for the Control Unit User to request evaluation for this revision.</p>}
        {item.status === "TEST READY" && !evaluating && <p className="nm-callout">Evaluation ready. Review the current revision, choose a dataset and run the Profile acceptance evaluation.</p>}
        {item.status === "TEST PASSED" && <p className="nm-callout nm-pf-success-callout">Evaluation passed. The Control Unit User can now review the results and request signoff.</p>}
        {item.status === "TEST FAILED" && <p className="nm-callout nm-pf-failure-callout">Evaluation failed. Review the failed cases and rerun the evaluation after any agreed changes.</p>}
        {evaluating && <div role="status" className="nm-callout"><strong>{job.status === "uncertain" ? "Verifying the evaluation outcome…" : "Evaluation in progress…"}</strong><p>Dataset: {job.dataset ?? "Profile acceptance suite"}</p></div>}
        {job?.message && (["failed", "uncertain"].includes(job.status) || job.inflight) && <p role="alert" className="nm-callout nm-connection-error">{job.message}</p>}
        {recoverable && <div><Button variant="outline" disabled={busy} onClick={() => void onReconcile()}>Reconcile with {item.provider ?? "NeMo"}</Button></div>}
        {showReport && run?.report && <div className="nm-pf-side-report"><ProfileReviewReport item={item} run={run} readOnly /></div>}
        <div><h3>Guardrails ({item.refs.length})</h3><ul className="nm-live-refs">{item.refs.map(ref => <li key={ref}><button type="button" className="nm-link" onClick={() => onOpenGuardrail(ref)}>{state.entities.find(entity => entity.id === ref)?.name ?? ref}</button><small>{ref}</small></li>)}</ul></div>
      </div>
    </aside>
  </div>;
}

export function ProfileEvaluationWorkbench({ localF5, items, state, role, selectedId, busy, job, commandError, onSelect, onRunEvaluation, onReconcile, onOpenGuardrail }: { localF5?: boolean;
  items: Entity[]; state: State; role: Role; selectedId: string; busy: boolean; job?: NmgrJob | undefined; commandError?: string | undefined;
  onSelect: (id: string) => void; onRunEvaluation: (item: Entity, input: { dataset: string; cases?: ProfileCase[] }) => Promise<boolean>;
  onReconcile: (item: Entity) => Promise<boolean>; onOpenGuardrail: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const [runOpen, setRunOpen] = useState(false);
  const selected = items.find(item => item.id === selectedId);
  useEffect(() => { setRunOpen(false); }, [selectedId]);
  return <>
    <EvaluationList kind="Profile" items={items} search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} onOpen={onSelect} />
    {selected && !runOpen && <ProfileEvaluationSide item={selected} state={state} busy={busy} job={job} onBack={() => onSelect("")}
      onRun={() => setRunOpen(true)} onReconcile={() => onReconcile(selected)} onOpenGuardrail={onOpenGuardrail} />}
    {selected && runOpen && <RunEvaluationSheet localF5={!!localF5} item={selected} busy={busy} commandError={commandError} onClose={() => setRunOpen(false)}
      onRun={async input => {
        const saved = await onRunEvaluation(selected, input);
        if (saved) setRunOpen(false);
        return saved;
      }} />}
  </>;
}

/** The Guardrail Evaluation queue uses the same compact cards and filters as Profile Evaluation. */
export function GuardrailEvaluationList({ items, onOpen }: { items: Entity[]; onOpen: (id: string) => void }) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  return <EvaluationList kind="Guardrail" items={items} search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} onOpen={onOpen} />;
}
