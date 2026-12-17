import type { Entity, State } from "./model";
import { catalogType, catalogTypeLabel } from "./model";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";

const setting = (value: boolean | undefined) => value === undefined ? "—" : value ? "Yes" : "No";

function UsedByProfiles({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const projects = state.entities.filter(profile =>
    profile.provider === "F5" && profile.kind === "Profile" && profile.sourceInstanceId === item.sourceInstanceId &&
    profile.imported?.f5?.packageBindings.some(ref => ref.id === item.imported?.remoteId));
  if (!projects.length) return null;
  return <section><h3>Used by F5 Profiles</h3><ul className="nm-live-refs">{projects.map(profile =>
    <li key={profile.id}><button className="nm-link" onClick={() => onOpen(profile)}>{profile.name}</button><small>{profile.id}</small></li>)}</ul></section>;
}

function F5PackageDetails({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const pkg = item.imported?.f5?.package;
  if (!pkg) return null;
  const members = pkg.members ?? [];
  const count = members.length || pkg.scannerIds.length;
  return <section className="nm-info">
    <h3>Guardrail Package contents</h3>
    <p className="nm-muted">{count} guardrail{count === 1 ? "" : "s"} in this package
      {pkg.direction ? ` · ${pkg.direction}` : ""}{pkg.sourceType ? ` · ${pkg.sourceType}` : ""}{pkg.vendored === true ? " · vendored" : ""}.
    </p>
    {members.length > 0 ? <div className="overflow-x-auto"><table className="nm-table" aria-label="F5 Guardrail Package members">
      <thead><tr><th>Guardrail</th><th>Type</th><th>Direction</th><th>Version</th></tr></thead>
      <tbody>{members.map(member => <tr key={member.id}>
        <td><strong>{member.name}</strong><small className="block nm-muted">{member.id}</small></td>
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
  if (item.kind === "Guardrail") return <section className="nm-info">
    <h3>F5 Custom Guardrail · Scanner versions</h3>
    <p className="nm-muted">{catalogTypeLabel(item)}{info.configType ? ` · ${info.configType}` : ""}{info.direction ? ` · ${info.direction}` : ""}</p>
    <div className="overflow-x-auto"><table className="nm-table" aria-label="F5 Scanner versions">
      <thead><tr><th>Version</th><th>Version ID</th><th>Status</th><th>Created</th></tr></thead>
      <tbody>{info.versions.map(version => <tr key={version.id}>
        <td>{version.name}{version.id === info.currentVersionId && <small className="block nm-muted">Current</small>}</td>
        <td>{version.id}</td><td>{version.published ? "Published" : "Draft"}</td>
        <td>{version.createdAt ? new Date(version.createdAt).toLocaleString() : "—"}</td>
      </tr>)}</tbody>
    </table></div>
  </section>;
  return <section className="nm-info">
    <h3>F5 Scanner bindings</h3>
    <p className="nm-muted">F5 Profile · Project deployment status: {info.deploymentStatus ?? "—"}</p>
    <div className="overflow-x-auto"><table className="nm-table" aria-label="F5 Scanner bindings">
      <thead><tr><th>Scanner</th><th>Bound version</th><th>Direction</th><th>Enabled</th><th>Blocking</th><th>Mode</th><th>Force</th></tr></thead>
      <tbody>{info.scannerBindings.map((ref, index) => {
        const target = state.entities.find(e => item.refs.includes(e.id) && e.provider === "F5" && e.sourceInstanceId === item.sourceInstanceId &&
          (e.imported ? e.imported.remoteId === ref.id && e.imported.available
            : Object.entries(bindings).some(([key, b]) => key.startsWith(`${e.id}@`) && b.f5?.sourceId === item.sourceInstanceId && b.f5?.scannerId === ref.id)));
        const bound = target?.imported?.f5?.versions.find(version => version.id === ref.version);
        return <tr key={`${ref.id}:${index}`}>
          <td>{target ? <button className="nm-link" onClick={() => onOpen(target)}>{target.name}</button> : <span>{ref.id}</span>}
            {!target && <small className="block nm-muted">Not in imported catalog</small>}</td>
          <td>{bound?.name && <span className="block">{bound.name}</span>}{ref.version ?? "—"}
            {target?.imported && ref.version && !bound && <small className="block nm-muted">Version not in imported catalog</small>}</td>
          <td>{ref.direction ?? "—"}</td><td>{setting(ref.enabled)}</td><td>{setting(ref.blocking)}</td><td>{ref.mode ?? "—"}</td><td>{setting(ref.force)}</td>
        </tr>;
      })}</tbody>
    </table>{!info.scannerBindings.length && <p className="nm-muted">No direct Scanner bindings.</p>}</div>
    {info.packageBindings.length > 0 && <section><h3>Guardrail Packages</h3><ul className="nm-live-refs">
      {info.packageBindings.map((ref, index) => {
        const pkg = state.entities.find(e => e.provider === "F5" && e.kind === "Guardrail" && e.imported?.f5?.package &&
          e.sourceInstanceId === item.sourceInstanceId && e.imported.remoteId === ref.id);
        return <li key={`${ref.id}:${index}`}>{pkg ? <button className="nm-link" onClick={() => onOpen(pkg)}>{pkg.name}</button> : <span>{ref.id}</span>}
          <small> {ref.version ?? "—"} · Enabled: {setting(ref.enabled)}</small></li>;
      })}</ul></section>}
  </section>;
}
