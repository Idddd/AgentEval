import type { Entity, State } from "./model";
import { catalogType, isTerminalStatus } from "./model";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";

const setting = (value: boolean | undefined) => value === undefined ? "—" : value ? "Yes" : "No";

function UsedByProfiles({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const pkg = item.imported?.f5?.package;
  if (!pkg || !item.imported?.available || isTerminalStatus(item.status)) return null;
  const rows = state.entities.flatMap(profile => {
    const info = profile.imported?.f5;
    if (!info || !profile.imported?.available || profile.provider !== "F5" || profile.kind !== "Profile" ||
        profile.unit !== item.unit || profile.sourceInstanceId !== item.sourceInstanceId || isTerminalStatus(profile.status)) return [];
    const whole = info.packageBindings.filter(ref => ref.id === item.imported?.remoteId)
      .map(ref => ({ profile, ref, scope: "Entire package" }));
    const direct = info.scannerBindings.filter(ref => pkg.scannerIds.includes(ref.id))
      .map(ref => ({ profile, ref, scope: pkg.members.find(member => member.id === ref.id)?.name ?? ref.id }));
    return [...whole, ...direct];
  });
  return <section><h3>Used by Profiles</h3>
    {!rows.length ? <p className="nm-muted">No matching bindings in the current F5 catalog.</p> :
      <table className="nm-table" aria-label="F5 Profile bindings">
        <thead><tr><th>Profile</th><th>Binding</th><th>Bound version</th><th>Enabled</th></tr></thead>
        <tbody>{rows.map(({ profile, ref, scope }, i) => <tr key={profile.id + ":" + i}>
          <td><button className="nm-link" onClick={() => onOpen(profile)}>{profile.name}</button></td>
          <td>{scope}</td><td>{ref.version ?? "Not specified"}</td><td>{setting(ref.enabled)}</td>
        </tr>)}</tbody>
      </table>}
  </section>;
}
function F5PackageDetails({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const pkg = item.imported?.f5?.package;
  if (!pkg) return null;
  const members = pkg.members ?? [];
  const count = new Set([...pkg.scannerIds, ...members.map(member => member.id)]).size;
  return <section className="nm-f5-info">
    <h3>Guardrail Package contents</h3>
    <p className="nm-muted">{count} guardrail{count === 1 ? "" : "s"} in this package
      {pkg.direction ? ` · ${pkg.direction}` : ""}{pkg.vendored === true ? " · F5 built-in" : ""}.
    </p>
    {members.length > 0 ? <div className="overflow-x-auto"><table className="nm-table" aria-label="F5 Guardrail Package members">
      <thead><tr><th>Guardrail</th><th>Type</th><th>Direction</th><th>Version</th></tr></thead>
      <tbody>{members.map(member => <tr key={member.id}>
        <td><strong>{member.name === member.id ? "Name unavailable" : member.name}</strong><small className="block nm-muted">{member.id}</small></td>
        <td>{member.type ?? "—"}</td><td>{member.direction ?? "—"}</td><td>{member.version ?? "—"}</td>
      </tr>)}</tbody>
    </table></div> : <ul className="nm-live-refs">{pkg.scannerIds.map(member => <li key={member}><span>{member}</span></li>)}</ul>}
    <UsedByProfiles item={item} state={state} onOpen={onOpen} />
  </section>;
}

export function F5CatalogDetails({ item, state, bindings, onOpen }: { item: Entity; state: State; bindings: Record<string, NmgrBinding>; onOpen: (item: Entity) => void }) {
  const info = item.imported?.f5;
  if (!info) return null;
  if (catalogType(item) === "f5-guardrail-package") return <F5PackageDetails item={item} state={state} onOpen={onOpen} />;
  if (item.kind === "Guardrail") return <section className="nm-f5-info">
    <h3>Guardrail versions</h3>
    <p className="nm-muted">{info.configType ?? ""}{info.configType && info.direction ? " · " : ""}{info.direction ?? ""}</p>
    <div className="overflow-x-auto"><table className="nm-table" aria-label="Guardrail versions">
      <thead><tr><th>Version</th><th>Version ID</th><th>Status</th><th>Created</th></tr></thead>
      <tbody>{info.versions.map(version => <tr key={version.id}>
        <td>{version.name}{version.id === info.currentVersionId && <small className="block nm-muted">Current</small>}</td>
        <td>{version.id}</td><td>{!version.published ? "Draft" : info.currentVersionId && info.currentVersionId !== version.id ? "Historical" : "Deployed"}</td>
        <td>{version.createdAt ? new Date(version.createdAt).toLocaleString() : "—"}</td>
      </tr>)}</tbody>
    </table></div>
  </section>;
  return <section className="nm-f5-info">
    <h3>Guardrails in this Profile</h3>

    <div className="overflow-x-auto"><table className="nm-table" aria-label="Guardrails in this Profile">
      <thead><tr><th>Guardrail</th><th>Bound version</th><th>Direction</th><th>Enabled</th><th>Blocking</th><th>Mode</th><th>Force</th></tr></thead>
      <tbody>{info.scannerBindings.map((ref, index) => {
        const target = state.entities.find(e => e.kind === "Guardrail" && e.unit === item.unit && (e.imported || item.refs.includes(e.id)) && e.provider === "F5" && e.sourceInstanceId === item.sourceInstanceId &&
          (e.imported ? e.imported.remoteId === ref.id && e.imported.available
            : Object.entries(bindings).some(([key, b]) => key.startsWith(`${e.id}@`) && b.f5?.sourceId === item.sourceInstanceId && b.f5?.scannerId === ref.id)));
        const bound = target?.imported?.f5?.versions.find(version => version.id === ref.version || version.name === ref.version);
        const owningPackage = state.entities.find(e => item.refs.includes(e.id) && e.sourceInstanceId === item.sourceInstanceId &&
          e.imported?.available && e.imported.f5?.package?.scannerIds.includes(ref.id));
        const member = owningPackage?.imported?.f5?.package?.members.find(scanner => scanner.id === ref.id);
        return <tr key={`${ref.id}:${index}`}>
          <td>{target ? <button className="nm-link" onClick={() => onOpen(target)}>{target.name}</button> :
            owningPackage ? <><span>{member?.name ?? "Name unavailable"}</span><button className="nm-link block" onClick={() => onOpen(owningPackage)}>{owningPackage.name}</button></> :
              <span className="nm-muted" title={ref.id}>Name unavailable</span>}</td>
          <td><span title={ref.version}>{bound?.name ?? (ref.version && !/^[a-f0-9-]{36}$/i.test(ref.version) ? ref.version : "—")}</span></td>
          <td>{ref.direction ?? target?.imported?.f5?.direction ?? "—"}</td><td>{setting(ref.enabled)}</td><td>{setting(ref.blocking)}</td><td>{ref.mode ?? "—"}</td><td>{setting(ref.force)}</td>
        </tr>;
      })}</tbody>
    </table>{!info.scannerBindings.length && <p className="nm-muted">No individual Guardrails reported.</p>}</div>
    {info.packageBindings.length > 0 && !info.scannerBindings.length && <p className="nm-muted">F5 did not report individual Guardrail settings.</p>}
  </section>;
}
