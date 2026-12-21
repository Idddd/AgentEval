import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canonicalLocation, locationLabel, marketplaceLocations } from "./locations";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DeploymentQueues } from "./deployment-queues";
import { studioStatuses } from "./studio";
import { catalogStatus, statusLabel } from "./status-label";
import { isTerminalStatus, providerFilterValue, terminalStatuses, type Entity, type Kind, type Role } from "./model";
import type { View } from "./shell";

const pageSize = 10;
const updated = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Singapore",
});

const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Singapore", day: "2-digit", month: "2-digit", year: "numeric" });
function recordDate(item: Entity, archived: boolean) {
  return archived || !item.imported ? item.updated : item.imported.f5?.modifiedAt;
}
export const emptyFilters = { search: "", date: "", status: "", unit: "", location: "", provider: "", page: 1, scope: "active" };
export type RecordFilters = typeof emptyFilters;

function options(values: string[]) {
  return [...new Set(values.filter(Boolean))].sort().map(value => [value, value] as const);
}

function SelectFilter({ label, value, choices, onChange, defaultLabel = "All" }: {
  label: string; value: string; choices: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void; defaultLabel?: string;
}) {
  return <Select value={value || "all"} onValueChange={next => onChange(next === "all" ? "" : next)}>
    <SelectTrigger className="nm-record-select" aria-label={label}><SelectValue /></SelectTrigger>
    <SelectContent position="popper" align="start">
      <SelectItem value="all">{defaultLabel}</SelectItem>
      {choices.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
    </SelectContent>
  </Select>;
}

function locationOf(item: Entity) {
  return item.imported ? "" : canonicalLocation(item.location ?? "");
}

function statusOf(item: Entity) {
  if (isTerminalStatus(item.status) || !item.imported) return item.status;
  return item.imported.available ? catalogStatus(item) : "Missing from source";
}

export function LiveRecordList({ items, kind, view, role, onOpen, onCreate, renderStatus, renderBackend,
  taskFor, filters, onFilters }: {
  items: Entity[]; kind: Kind; view: View; role: Role;
  onOpen: (id: string) => void; onCreate: () => void;
  renderStatus: (item: Entity) => ReactNode; renderBackend: (item: Entity) => ReactNode;
  taskFor: (item: Entity) => string;
  filters: RecordFilters; onFilters: (value: RecordFilters) => void;
}) {
  const { search, status, unit, location, provider, page, scope } = filters;
  const repository = view === "repository";
  const archived = repository && scope === "archived";
  const taskMode = repository && !archived && scope !== "all" && role !== "User";
  const change = (patch: Partial<RecordFilters>) => onFilters({ ...filters, page: 1, ...patch });
  const keyword = search.trim().toLowerCase();
  const date = filters.date.trim();
  const [dd, mm, yyyy] = date.split("/");
  const parsed = new Date(`${yyyy}-${mm}-${dd}T00:00:00+08:00`);
  const validDate = Number.isFinite(parsed.getTime()) && day.format(parsed) === date;
  const matchesDate = (item: Entity) => {
    if (!validDate) return true;
    const timestamp = recordDate(item, archived);
    return timestamp && Number.isFinite(Date.parse(timestamp)) && day.format(new Date(timestamp)) === date;
  };
  const group = items.filter(item => (isTerminalStatus(item.status) || item.imported?.available === false) === archived && (!taskMode || !!taskFor(item)));
  const rows = group.filter(item =>
    matchesDate(item) &&
    (!provider || providerFilterValue(item) === provider) && (!unit || item.unit === unit) &&
    (!location || locationOf(item) === location || locationOf(item) === "ALL") &&
    (!status || statusOf(item) === status) &&
    [item.name, item.id, item.imported?.remoteId, item.description].some(value => value?.toLowerCase().includes(keyword)))
    .sort((a, b) => Number(a.imported?.available === false) - Number(b.imported?.available === false));
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(page, totalPages);
  const start = (current - 1) * pageSize;
  const statuses = archived ? terminalStatuses : studioStatuses;
  const statusChoices: Array<[string, string]> = statuses.filter(value => !taskMode || (role === "User Admin" ? value === "SIGNOFF REQUESTED" : ["DRAFT", "TEST READY", "TEST FAILED", "SIGNED OFF"].includes(value) || group.some(item => statusOf(item) === value))).map(value => [value, statusLabel(value)]);
  if (!archived && group.some(item => statusOf(item) === "Configured")) statusChoices.push(["Configured", "Configured"]);
  if (archived && group.some(item => statusOf(item) === "Missing from source")) statusChoices.push(["Missing from source", "Missing from source"]);
  const dirty = !!(search || provider || status || unit || location || filters.date);
  const providerChoices = [["F5", "F5"], ["NeMo", "NeMo"], ...(kind === "Guardrail" && items.some(item => item.sourcePending)
    ? [["pending", "Awaiting provider"]] : [])] as Array<[string, string]>;
  const filter = (label: string, key: "status" | "unit" | "location" | "provider", choices: ReadonlyArray<readonly [string, string]>) =>
    <SelectFilter label={label} value={filters[key]} choices={choices} onChange={value => change({ [key]: value })} />;
  return <section className="nm-card nm-records" aria-label={archived ? `Archived ${kind.toLowerCase()}s` : `${kind}s`}>
    <div className="nm-record-toolbar">
      <div className="nm-record-summary">
        {repository && !archived && role !== "User" && <Select value={taskMode ? "tasks" : "all"} onValueChange={value => change({ scope: value, status: "" })}>
          <SelectTrigger className="nm-record-select" aria-label="Show records"><SelectValue /></SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value="tasks">{role === "User Admin" ? "Awaiting my sign-off" : "Tech tasks"}</SelectItem>
            <SelectItem value="all">All records</SelectItem>
          </SelectContent>
        </Select>}
        {dirty && <button className="nm-link" onClick={() => onFilters({ ...emptyFilters, scope })}>Clear filters</button>}
      </div>
      <div className="nm-record-toolbar-actions">
        <label className="nm-record-query"><Search size={16} aria-hidden />
          <Input aria-label="Search records" placeholder={`Search ${kind.toLowerCase()}s`} value={search} onChange={event => change({ search: event.target.value })} />
        </label>
        {repository && !archived && role === "User" && <Button onClick={onCreate}>New {kind}</Button>}
      </div>
    </div>
    {view === "deploy" ? <DeploymentQueues items={rows} kind={kind} role={role} onOpen={onOpen} /> : <>
      <div className="nm-scroll"><table className="nm-record-table"><thead>
        <tr>
          <th scope="col">{kind}</th><th scope="col">Status</th><th scope="col">Control Unit</th>
          <th scope="col">{archived ? "Archived on" : "Last modified"} <small>UTC+8</small></th>
          <th scope="col">Location</th><th scope="col">Action</th>
        </tr>
        <tr className="nm-record-column-filters">
          <td>{filter("Provider", "provider", providerChoices)}</td>
          <td><SelectFilter label="Status" value={status} choices={statusChoices} defaultLabel="All"
            onChange={status => change({ status })} /></td>
          <td>{filter("Control Unit", "unit", options(items.map(item => item.unit)))}</td>
          <td><Input aria-label={archived ? "Archived on" : "Last modified"} placeholder="DD/MM/YYYY"
            value={filters.date} maxLength={10} aria-invalid={date.length === 10 && !validDate}
            onChange={event => change({ date: event.target.value })} />
            {date && !validDate && <small className="block text-red-700">Use DD/MM/YYYY</small>}</td>
          <td><SelectFilter label="Location" value={location} defaultLabel="ALL"
            choices={marketplaceLocations.slice(1).map(value => [value, locationLabel(value)])}
            onChange={location => change({ location })} /></td><td />
        </tr>
      </thead><tbody>{rows.slice(start, start + pageSize).map(item => {
        const timestamp = recordDate(item, archived);
        return <tr key={item.id}>
          <td><button className="nm-live-record-name" onClick={() => onOpen(item.id)}>{item.name}</button>
            <div className="nm-record-meta">{item.sourcePending ? "Awaiting provider" : providerFilterValue(item)}{!item.imported && ` · v${item.version}`}</div></td>
          <td>{renderStatus(item)}{!archived && renderBackend(item)}</td><td>{item.unit}</td>
          <td>{timestamp && Number.isFinite(Date.parse(timestamp)) ? <time dateTime={timestamp}>{updated.format(new Date(timestamp))}</time> : "—"}</td>
          <td>{locationLabel(locationOf(item)) || "—"}</td>
          <td><div className="nm-record-actions">
            <Button size="sm" variant="outline" aria-label={`View ${item.name}`} onClick={() => onOpen(item.id)}>View</Button>
          </div></td>
        </tr>;
      })}</tbody></table></div>
      {!rows.length && <p className="nm-empty">{dirty ? "No records match your filters."
        : archived ? "No archived records." : taskMode || view === "signoff"
          ? role === "User Admin" ? "No records are awaiting your sign-off." : "No records need configuration, evaluation or release."
          : "No records yet."}</p>}
      {totalPages > 1 && <footer className="nm-pagination">
        <Button size="sm" variant="outline" disabled={current === 1} onClick={() => change({ page: current - 1 })}>Previous</Button>
          <span>Page {current} / {totalPages}</span>
          <Button size="sm" variant="outline" disabled={current === totalPages} onClick={() => change({ page: current + 1 })}>Next</Button>
      </footer>}
    </>}
  </section>;
}
