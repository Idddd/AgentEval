import { useState, type ReactNode } from "react";
import { Search, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { allowed, type Entity, type Role, type State } from "./model";
import { EntitySummary } from "./operation-history";
import { operatingProfile, operatingModeLabel } from "./profile-operations-state";
import { Sheet, SheetTitle } from "@/components/ui/sheet";
import { ResizableSheetContent } from "./resizable-sheet";

export function EnforcementList({ profiles, state, role, alertCounts, publishedCount, onModeChange, renderOperations, initialTime = Date.now(), live = false, expandedProfile, onExpandedProfileChange }: {
  profiles: Entity[];
  state: State;
  role: Role;
  alertCounts: ReadonlyMap<string, { critical: number | null; warning: number | null }>;
  publishedCount?: (profile: Entity) => number | undefined;
  onModeChange: (item: Entity, mode: Entity["mode"]) => void;
  renderOperations?: (item: Entity) => ReactNode;
  initialTime?: number;
  live?: boolean;
  expandedProfile?: string;
  onExpandedProfileChange?: (id: string) => void;
}) {
  const [localExpanded, setLocalExpanded] = useState("");
  const expanded = expandedProfile ?? localExpanded;
  const setExpanded = (id: string) => {
    setLocalExpanded(id);
    onExpandedProfileChange?.(id);
  };
  const [search, setSearch] = useState("");
  const [location, setLocation] = useState("All");
  const [requestedPage, setPage] = useState(1);
  const rows = profiles.filter((item) =>
    `${item.name} ${item.description}`.toLowerCase().includes(search.trim().toLowerCase()) &&
    (location === "All" || item.location === location || item.location === "ALL"));
  const pages = Math.max(1, Math.ceil(rows.length / 6));
  const page = Math.min(requestedPage, pages);
  const selected = profiles.find((item) => item.id === expanded);
  return <>
    <div className="nm-filters nm-monitor-filters">
      <div className="nm-search">
        <Search size={17} />
        <Input aria-label="Search" placeholder="Search Profiles by keywords…" value={search}
          onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
      </div>
      <label className="nm-select"><span>Location</span>
        <select aria-label="Location" value={location} onChange={(event) => { setLocation(event.target.value); setPage(1); }}>
          {["All", "SG", "CN", "IN", "ID", "HK", "TW"].map((value) => <option key={value}>{value}</option>)}
        </select>
      </label>
    </div>
    <section className="nm-card">
      <div className="nm-card-head"><h3>Enforce &amp; Prevent</h3><span>{rows.length} profiles</span></div>
      <div className="nm-scroll">
        <table aria-label="Enforce & Prevent">
          <thead><tr><th>Profile</th><th>Mode</th><th>Ctrl Unit</th><th>Last Modified</th><th>Action</th></tr></thead>
          <tbody>{rows.slice((page - 1) * 6, page * 6).map((item) => <tr key={item.id}>
            <td><div className="nm-profile-identity"><div>
              <div className="nm-profile-title"><strong>{renderOperations ? <button className="nm-entity-name-link" aria-expanded={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? "" : item.id)}>{item.name}</button> : item.name}</strong>
                <span className="nm-profile-alert-counts">{(["critical", "warning"] as const).map(level => {
                  const count = alertCounts.get(item.id)?.[level] ?? (!live ? 0 : null);
                  const label = !live ? `${level.toUpperCase()} alerts` : (level === "critical" ? "Critical severity findings" : "High severity findings");
                  return <span key={level} className={`nm-alert-badge nm-alert-count ${level}`}
                    aria-label={`${count ?? "Unavailable"} ${label} for ${item.name}`}
                    title={`${label}: ${count ?? "Unavailable"}`}>{count ?? "—"}</span>;
                })}</span>
              </div>
              {!live ? <EntitySummary item={item} state={state} /> : <small>Published Ver.: <strong>{item.deployed}.0</strong> · {(publishedCount ? publishedCount(item) : item.deployedRefs.length) ?? "—"} Guardrails Set · {item.provider ?? "NeMo"}</small>}
            </div></div></td>
            <td>{live
              ? item.provider === "F5" ? <span className="nm-muted">Unavailable</span> : <button className="nm-entity-name-link" onClick={() => setExpanded(item.id)} aria-label={`View protection mode for ${item.name}`}>View mode</button>
              : <span className={`nm-badge ${item.mode === "Pass all" ? "warning" : "good"}`}>{renderOperations ? operatingModeLabel(operatingProfile(item, state, initialTime)) : item.mode}</span>}</td>
            <td>{item.unit}</td>
            <td>{new Date(item.updated).toLocaleString("en-GB", { timeZone: "Asia/Shanghai" })}</td>
            <td>{renderOperations ? <button className="nm-entity-open-link" aria-label={`View operations for ${item.name}`} aria-expanded={expanded === item.id} onClick={() => setExpanded(expanded === item.id ? "" : item.id)}><ArrowRight size={17} aria-hidden="true" /></button> : <div className="nm-select">
              <select aria-label={`Mode for ${item.name}`} value={item.mode}
                disabled={live || !["Normal", "Pass all", "Block all"].some((mode) => allowed(item, mode as Entity["mode"], role))}
                onChange={(event) => onModeChange(item, event.target.value as Entity["mode"])}>
                {(["Normal", "Pass all", "Block all"] as const).map((mode) =>
                  <option key={mode} value={mode} disabled={mode !== item.mode && !allowed(item, mode, role)}>{mode}</option>)}
              </select>
            </div>}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {!rows.length && <div className="nm-empty">No matching records.</div>}
      <footer className="nm-pagination">
        <span>{rows.length ? `${(page - 1) * 6 + 1}–${Math.min(page * 6, rows.length)}` : "0"} of {rows.length}</span>
        <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page} / {pages}</span>
        <Button size="sm" variant="outline" disabled={page === pages} onClick={() => setPage(page + 1)}>Next</Button>
      </footer>
    </section>
    {renderOperations && <Sheet open={!!selected} onOpenChange={(open) => { if (!open) setExpanded(""); }}>
      <ResizableSheetContent storageKey="nmgr-operations-width" aria-describedby={undefined} className="nm-app nm-drawer gap-0 bg-white">
        <div className="border-b px-6 py-5 pr-14"><SheetTitle className="text-xl">{selected?.name}</SheetTitle>
          <p className="nm-muted">Profile operations · v{selected?.deployed}.0</p>
        </div>
        <div className="nm-detail-scroll overflow-y-auto px-6 py-5">{selected && renderOperations(selected)}</div>
      </ResizableSheetContent>
    </Sheet>}
  </>;
}
