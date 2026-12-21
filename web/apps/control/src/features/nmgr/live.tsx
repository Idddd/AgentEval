import { locationLabel } from "./locations";
import { F5CatalogDetails } from "./f5-catalog-info";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NmgrShell, type View } from "./shell";
import { TestResultsReview } from "./test-results-review";
import { LiveForm } from "./live-form";
import { LiveCreateSheet } from "./live-create-sheet";
import { ArrowLeft } from "lucide-react";
import { LiveDashboard } from "./live-dashboard";
import { ArchiveAction, RetirementDialog, type Retirement } from "./retirement-dialog";
import { catalogStatus, statusLabel } from "./status-label";
import "./live-records.css";
import { LiveRecordList, emptyFilters } from "./live-record-list";
import { WorkflowSteps } from "./studio";
import { GuardrailInfo } from "./guardrail-info";
import { LiveConfigurationSheet } from "./live-configuration-sheet";
import type { Entity, Kind, State, Role } from "./model";
import { profilesUsingGuardrail, isTerminalStatus, sourceLabel, roleForOwner, isGuardrailCatalogEntry } from "./model";
import type { NmgrActor, NmgrBinding, NmgrJob } from "../../../marketplace-server/nmgr";
import type { ResourceObservation } from "../../../marketplace-server/nmgr-observation";
import { runtimeFailure, runtimeRequest } from "@/lib/runtime-request";
import { ConnectionSetup } from "./connection-setup";
import { initialOwner, saveOwner } from "./demo-storage";
import { readLiveLocation, writeLiveLocation } from "./live-navigation";
import { canVisit, homeFor } from "./workbench";
import { useRouter } from "@tanstack/react-router";
import { IndependentEvaluation } from "./independent-evaluation";
import { ProfileDetail } from "./profile-detail";
import { GuardrailEvaluationList, ProfileEvaluationWorkbench } from "./profile-evaluation";
import { currentProfileEvaluationPassed } from "./profile-review";
import "./profile-evaluation.css";

type Snapshot = { approvers?: string[]; upstreams?: Partial<Record<"nemo" | "f5" | "evaluation", { host: string; local: boolean }>>; evaluationJobs?: Record<string, NmgrJob & { resourceId: string }>; sourceErrors?: Record<string, { code: string; message: string; requestId: string }>; accessMode?: "local" | "authenticated" | "demo"; sources?: Array<"NeMo" | "F5">; revision: number; actor: NmgrActor; state: State; jobs: Record<string, NmgrJob>; bindings: Record<string, NmgrBinding> };
// Expand historical whole-group approvals only from their frozen membership.
// Never attach newly added vendor rules to an existing Profile.
function profileDisplayState({ state, bindings }: Snapshot): State {
  const rules = state.entities.filter(e => e.kind === "Guardrail" && e.imported?.f5?.packageId);
  return { ...state, entities: state.entities.map(profile => {
    if (profile.kind !== "Profile" || profile.provider !== "F5" || profile.imported) return profile;
    const expand = (refs: string[], revision: number) => [...new Set(refs.flatMap(id => {
      const members = bindings[`${profile.id}@${revision}`]?.publishedRefs?.[id]?.members;
      if (!members?.length) return [id];
      const resolved = members.map(m => rules.find(g => g.unit === profile.unit &&
        g.sourceInstanceId === bindings[`${profile.id}@${revision}`]?.f5?.sourceId &&
        g.imported?.remoteId === m.id && g.imported.f5?.packageId === m.packageId)?.id);
      return resolved.every((value): value is string => !!value) ? resolved : [id];
    }))];
    return { ...profile, refs: expand(profile.refs, profile.version),
      deployedRefs: expand(profile.deployedRefs, profile.deployed ?? profile.version) };
  }) };
}
function hasPendingJob(job?: NmgrJob) {
  return job && (job.status === "pending" || job.status === "uncertain" || job.inflight || job.purpose === "draft-sync" && job.status !== "done");
}
function canCorrectDraft(job?: NmgrJob) {
  return job?.purpose === "draft-sync" && job.status === "failed" && job.canCorrect && !job.inflight;
}
function canConfigure(item: Entity, snapshot: Snapshot) {
  const job = snapshot.jobs[item.id];
  return snapshot.actor.role === "IT Admin" && item.kind === "Guardrail" && !item.imported &&
    ["DRAFT", "TEST FAILED"].includes(item.status) && (!hasPendingJob(job) || canCorrectDraft(job));
}
function sameObservationTarget(before: Snapshot | null, after: Snapshot | null, id: string) {
  if (!before || !after) return false;
  const target = (snapshot: Snapshot) => {
    const entity = snapshot.state.entities.find(e => e.id === id);
    if (!entity) return undefined;
    return JSON.stringify({ entity: { ...entity, updated: undefined, imported: entity.imported ? { ...entity.imported, checkedAt: undefined } : undefined }, binding: snapshot.bindings[`${id}@${entity.version}`] });
  };
  const previous = target(before);
  return previous !== undefined && previous === target(after);
}
function sameNemoState(before: Snapshot, after: Snapshot) {
  const select = (value: Snapshot) => {
    const entities = value.state.entities.filter(e => e.provider !== "F5");
    const ids = new Set(entities.map(e => e.id));
    return { actor: value.actor, entities, jobs: Object.fromEntries(Object.entries(value.jobs).filter(([id]) => ids.has(id))),
      bindings: Object.fromEntries(Object.entries(value.bindings).filter(([key]) => ids.has(key.split("@")[0]!))) };
  };
  return JSON.stringify(select(before)) === JSON.stringify(select(after));
}
const needsConnectionSetup = (status: { configured?: Record<string, boolean> }) =>
  !!status.configured && ["nemoUrl", "nemoToken", "databaseUrl"].some(field => !status.configured![field]);
export function NmgrMode(_props: { demo?: ReactNode } = {}) {
  const [config, setConfig] = useState<{ demoRoleSwitching?: boolean; connectionRevision?: string; independentEvaluation?: boolean; independentEvaluationMock?: boolean } | null>(null), [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0), [editing, setEditing] = useState(() => typeof window !== "undefined" && window.location.hash === "#connection"), [role, setRole] = useState(() => roleForOwner(initialOwner()));
  const connectionRoute = (open: boolean) => {
    const url = new URL(window.location.href);
    url.hash = open ? "connection" : "";
    window.history.replaceState(window.history.state, "", url);
    setEditing(open);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  };
  const reconnect = () => { setConfig(null); setError(""); connectionRoute(false); setAttempt(value => value + 1); };
  useEffect(() => {
    const readRoute = () => setEditing(window.location.hash === "#connection");
    window.addEventListener("hashchange", readRoute);
    window.addEventListener("popstate", readRoute);
    return () => { window.removeEventListener("hashchange", readRoute); window.removeEventListener("popstate", readRoute); };
  }, []);
  useEffect(() => {
    if (editing) return;
    let active = true;
    runtimeRequest("/api/marketplace-config?workspace=v3", { cache: "no-store" }).then(config => {
    if (config.mode !== "live") throw runtimeFailure({ code: "live_mode_required", component: "runtime", settings: ["MARKETPLACE_DATA_MODE"], message: "Real V3 requires live configuration on the API server. This host is configured for Mock/preview. Use Mock V2 for demonstrations." }, "/api/marketplace-config");
    if (active) {
      setError("");
      if (needsConnectionSetup(config)) connectionRoute(true);
      else setConfig(config);
    }
  }).catch(async e => {
    // Only an incomplete configuration opens setup automatically. A configured
    // instance stays on its workspace/error page until the URL is entered.
    let incomplete = false;
    try {
      const status = await runtimeRequest<{ configured?: Record<string, boolean> }>("/api/nmgr/connection", { cache: "no-store" });
      incomplete = needsConnectionSetup(status);
    } catch { /* Keep the original runtime error when status is unavailable. */ }
    if (active) { setError(e.message); if (incomplete) connectionRoute(true); }
  });
    return () => { active = false; };
  }, [attempt, editing]);
  if (editing) return <ConnectionSetup initialError={error} onConnected={reconnect} onRetry={reconnect} retryLabel="Back to workspace" />;
  if (error) return <ConnectionUnavailable error={error} onRetry={reconnect} />;
  if (!config) return <p className="p-8" role="status">Loading Marketplace V3… Checking runtime configuration.</p>;
  return <LiveWorkspace key={`${attempt}:${config.demoRoleSwitching ? role : "fixed"}`} demoRoles={!!config.demoRoleSwitching} role={role} independentEvaluation={!!config.independentEvaluation} independentEvaluationMock={!!config.independentEvaluationMock} connectionRevision={config.connectionRevision} onConfigure={config.demoRoleSwitching ? () => connectionRoute(true) : undefined} onRole={value => { saveOwner(value); setRole(value); }} onReconnect={reconnect} />;
}

function ConnectionUnavailable({ error, onRetry, retryLabel = "Retry" }: { error: string; onRetry: () => void; retryLabel?: string }) {
  return <main className="nm-app nm-live-login nm-connection-login"><section className="nm-card nm-padding nm-live-panel">
    <h1>Marketplace V3</h1>
    <p role="alert" className="nm-callout nm-connection-error">{error}</p>
    <Button variant="outline" onClick={onRetry}>{retryLabel}</Button>
    <a href="/v2/guardrails" className="underline">Open Mock workspace</a>
  </section></main>;
}

function LiveWorkspace({ demoRoles = false, role, independentEvaluation = false, independentEvaluationMock = false, connectionRevision, onConfigure, onRole, onReconnect }: { demoRoles?: boolean; role?: Role; independentEvaluation?: boolean; independentEvaluationMock?: boolean; connectionRevision?: string | undefined; onConfigure?: (() => void) | undefined; onRole?: (role: Role) => void; onReconnect?: () => void }) {
  // A mock Independent evaluation (no Evaluate URL configured) is supplemental
  // demo data; keep it out of the way so the provider acceptance tests above
  // remain the obvious path to sign-off.
  const independentEvaluationAvailable = independentEvaluation && !independentEvaluationMock;
  const router = useRouter({ warn: false });
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), current = useRef<Snapshot | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false), working = useRef(false);
  const [observations, setObservations] = useState<Record<string, ResourceObservation>>({});
  const [querying, setQuerying] = useState(false);
  const [importError, setImportError] = useState("");
  const f5Working = useRef(new Set<string>());
  const [f5Error, setF5Error] = useState("");
  const [f5ImportError, setF5ImportError] = useState("");
  const f5ImportAbort = useRef<AbortController | null>(null);
  const queryAbort = useRef<AbortController | null>(null);
  const [location, setLocation] = useState(readLiveLocation);
  const { kind, view, selected } = location;
  const setSelected = (id: string) => navigate(kind, view, id, location.archived === true);
  const [form, setForm] = useState<"create" | "edit" | "revise" | null>(null);
  const [createGuardrail, setCreateGuardrail] = useState(false);
  const [configuration, setConfiguration] = useState<{ item: Entity; base: Snapshot } | null>(null);
  const [savedConfiguration, setSavedConfiguration] = useState("");
  const savedJob = snapshot?.jobs[savedConfiguration];
  const syncNeedsAttention = savedJob?.purpose === "draft-sync" && savedJob.status !== "done";
  useEffect(() => {
    if (!savedConfiguration || syncNeedsAttention) return;
    const timer = window.setTimeout(() => setSavedConfiguration(""), 6000);
    return () => window.clearTimeout(timer);
  }, [savedConfiguration, syncNeedsAttention]);
  const [reason, setReason] = useState("");
  const [remoteId, setRemoteId] = useState("");
  const [retire, setRetire] = useState<Retirement | null>(null);
  const [filters, setFilters] = useState(emptyFilters);
  const mounted = useRef(true);
  useEffect(() => {
    const restore = () => {
      const next = readLiveLocation();
      // A pending browser history event must not clear a connection failure before the workspace loads.
      if (current.current) setError("");
      if (next.kind !== kind || next.view !== view || next.archived !== location.archived) setFilters(emptyFilters);
      setNotice(""); setRetire(null); setLocation(next); setForm(null);
      setCreateGuardrail(false); setConfiguration(null); setSavedConfiguration("");
      document.documentElement.scrollTop = 0; document.body.scrollTop = 0;
    };
    window.addEventListener("popstate", restore);
    window.addEventListener("hashchange", restore);
    return () => { window.removeEventListener("popstate", restore); window.removeEventListener("hashchange", restore); };
  }, [kind, view, location.archived]);
  const requestHeaders = useMemo(() => ({ "Content-Type": "application/json", ...(demoRoles && role ? { "X-Marketplace-Role": role } : {}), ...(connectionRevision ? { "X-Marketplace-Connection": connectionRevision } : {}) }), [demoRoles, role, connectionRevision]);
  const headers = () => requestHeaders;
  const [dashboardRefresh, setDashboardRefresh] = useState(0);
  // A role change can leave a bookmarked view behind from the previous
  // workbench. Keep only views the new role can use; Tech's old Profile
  // repository URL opens Profile Evaluation rather than the legacy list.
  useEffect(() => {
    if (!snapshot) return;
    const actorRole = snapshot.actor.role;
    if (location.view === "repository" || canVisit(actorRole, location.kind, location.view)) return;
    const next = actorRole === "IT Admin" && location.kind === "Profile"
      ? { kind: "Profile" as const, view: "tests" as const, selected: location.selected }
      : (() => { const [kind, view] = homeFor(actorRole); return { kind, view, selected: "" }; })();
    setLocation(next);
    setForm(null);
    setCreateGuardrail(false); setConfiguration(null); setSavedConfiguration("");
    writeLiveLocation(next, router?.history, true);
  }, [snapshot, location.kind, location.view, location.selected, router]);
  const apply = (value: Snapshot) => {
    if (mounted.current && (!current.current || value.revision >= current.current.revision)) {
      const previous = current.current;
      if (previous?.revision !== value.revision) setObservations(observations => Object.fromEntries(Object.entries(observations).filter(([id]) => sameObservationTarget(previous, value, id))));
      current.current = value; setSnapshot(value);
    }
  };
  async function read(discover = false): Promise<Snapshot> {
    let value: Snapshot;
    try {
      value = await runtimeRequest("/api/nmgr/workspace", { headers: { ...headers(), ...(discover ? { "X-Marketplace-Import": "true" } : {}) }, cache: "no-store" });
      if (discover && mounted.current) setImportError("");
    } catch (error) {
      if (!discover) throw error;
      if (mounted.current) setImportError(`NeMo import failed. Existing records are retained. ${error instanceof Error ? error.message : "Retry backend refresh."}`);
      return read();
    }
    if (!Number.isSafeInteger(value.revision) || !value.actor || !Array.isArray(value.state?.entities) || !value.jobs || !value.bindings) throw new Error("[workspace_response_invalid] API response is incompatible. Check the deployed UI/API release versions and /api routing.");
    return value as Snapshot;
  }
  function importF5(base: Snapshot) {
    if (!mounted.current || f5ImportAbort.current || !base.sources?.includes("F5")) return;
    const controller = new AbortController(); f5ImportAbort.current = controller;
    // This request never takes the workspace busy lock or delays NeMo interaction.
    void runtimeRequest("/api/nmgr/v1/integrations/f5/imports", { method: "POST", headers: headers(), body: "{}", signal: controller.signal }, 120_000)
      .then(async () => { if (mounted.current && !controller.signal.aborted) { await refreshSnapshot(); setF5ImportError(""); } })
      .catch(error => { if (mounted.current && !controller.signal.aborted) setF5ImportError(`F5 import failed. Existing records are retained. ${error instanceof Error ? error.message : "Retry backend refresh."}`); })
      .finally(() => { if (f5ImportAbort.current === controller) f5ImportAbort.current = null; });
  }
  async function send(command: Record<string, unknown>, base = current.current) {
    if (!mounted.current) throw new Error("Workspace closed. Reopen it before making changes.");
    if (!base) throw new Error("Connect before making changes.");
    const requestId = crypto.randomUUID();
    const submit = (revision: number) => runtimeRequest<Snapshot>("/api/nmgr/commands", { method: "POST", headers: headers(), body: JSON.stringify({ ...command, expectedRevision: revision, requestId }) });
    let value: Snapshot;
    try { value = await submit(base.revision); }
    catch (error) {
      // Only a definitely rejected revision conflict is retryable, and only when
      // every NeMo record, binding, job and actor remains exactly as reviewed.
      const id = (command.draft as { id?: string } | undefined)?.id ?? String(command.id);
      const target = base.state.entities.find(e => e.id === id);
      const refs = (command.draft as { refs?: string[] } | undefined)?.refs ?? target?.refs ?? [];
      const f5References = refs.some(ref => base.state.entities.find(e => e.id === ref)?.provider === "F5");
      if (command.action === "cancel" || command.action === "decommission" ||
          (error as { code?: string }).code !== "workspace_revision_changed" || target?.provider === "F5" || command.provider === "F5" || f5References) throw error;
      const latest = await read(); apply(latest);
      if (!sameNemoState(base, latest)) throw error;
      value = await submit(latest.revision);
    }
    apply(value); return value;
  }
  function advanceF5(command: Record<string, unknown>, base: Snapshot) {
    const id = String(command.id);
    if (f5Working.current.has(id)) return;
    f5Working.current.add(id); setF5Error("");
    // Keep the UI and NeMo command path free while F5 performs network I/O.
    void send(command, base).catch(async error => {
      // A second worker/tab can finish a phase between polling and advancing.
      // Refresh only, never replay a user action or a potentially accepted write.
      if (command.type === "advance" && (error as { code?: string }).code === "workspace_revision_changed") {
        const latest = await read().catch(() => null);
        if (latest && latest.actor.id === base.actor.id && latest.revision > base.revision) {
          apply(latest);
          return;
        }
      }
      if (mounted.current) setF5Error(`F5: ${error instanceof Error ? error.message : "Operation unavailable. Refresh and reconcile."}`);
    }).finally(() => { f5Working.current.delete(id); });
  }
  async function refresh(advance = false) {
    if (working.current || !mounted.current) return;
    working.current = true;
    try {
      const initial = !current.current;
      const value = await read(initial);
      if (!mounted.current) return;
      apply(value);
      if (initial) importF5(value);
      const activeEvaluations = new Set(Object.values(value.evaluationJobs ?? {}).filter(task => task.status === "pending").map(task => task.resourceId));
      const pending = Object.entries(value.jobs).find(([id, j]) => !activeEvaluations.has(id) && (j.canResume ?? j.actor === value.actor.id) && j.status === "pending" && !j.inflight);
      if (advance && pending) {
        const command = { type: "advance", id: pending[0] };
        if (value.state.entities.find(e => e.id === pending[0])?.provider === "F5") advanceF5(command, value);
        else await send(command, value);
      }
      if (mounted.current) setError("");
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : "Connection unavailable. No local changes were saved."); }
    finally { if (mounted.current) working.current = false; }
  }
  async function refreshBackend() {
    if (working.current || queryAbort.current) { setNotice("Workspace is synchronizing. Try again shortly."); return; }
    working.current = true; setBusy(true); setQuerying(true); setError(""); setNotice(""); setObservations({});
    setDashboardRefresh(value => value + 1);
    const controller = new AbortController(); queryAbort.current = controller;
    let ownsWorkspace = true;
    try {
      const base = await read(true); apply(base); importF5(base);
      working.current = false; ownsWorkspace = false; setBusy(false);
      // Catalog imports already check provider-owned resources. Query only managed
      // records here, so list-only provider resources need no detail endpoint.
      const targets = base.state.entities.filter(entity => !entity.imported && !isTerminalStatus(entity.status));
      let next = 0, completed = 0, stale = false;
      const active = () => mounted.current && !controller.signal.aborted;
      await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
        while (active()) {
          const entity = targets[next++]; if (!entity) return;
          let observation: ResourceObservation;
          try {
            observation = await runtimeRequest(`/api/nmgr/workspace?resource=${encodeURIComponent(entity.id)}`, { headers: headers(), cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]) });
            if (observation.id !== entity.id) { stale = true; continue; }
            if (observation.revision !== base.revision && observation.revision !== current.current?.revision) await refreshSnapshot();
            if (observation.revision !== base.revision && observation.revision !== current.current?.revision || !sameObservationTarget(base, current.current, entity.id)) { stale = true; continue; }
          } catch (error) {
            observation = { id: entity.id, revision: base.revision, checkedAt: new Date().toISOString(), status: "unavailable", message: error instanceof Error ? error.message : "Query failed; check permissions and connection" };
          }
          if (active() && sameObservationTarget(base, current.current, entity.id)) {
            setObservations(previous => ({ ...previous, [entity.id]: observation }));
            setNotice(`Checked ${++completed} of ${targets.length} managed records. See backend details for results.`);
          }
        }
      }));
      if (active() && stale) { setNotice("Workspace changed during the query. Refresh backend status again."); await refreshSnapshot(); }
      else if (active() && !base.state.entities.length) setNotice("No resources were returned by the configured backend.");
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : "Cannot query backend status."); }
    finally { if (queryAbort.current === controller) { queryAbort.current = null; if (mounted.current) { if (ownsWorkspace) { working.current = false; setBusy(false); } setQuerying(false); } } }
  }
  async function refreshSnapshot() { const value = await read(); apply(value); }
  useEffect(() => {
    try { sessionStorage.removeItem("marketplace-v2-token"); } catch {}
    mounted.current = true; void refresh();
    const timer = window.setInterval(() => { if (current.current && document.visibilityState !== "hidden") void refresh(true); }, 2500);
    return () => { mounted.current = false; queryAbort.current?.abort(); f5ImportAbort.current?.abort(); f5ImportAbort.current = null; window.clearInterval(timer); };
  }, []);
  useEffect(() => {
    setReason(""); setRemoteId(""); setRetire(null);
  }, [selected]);
  async function execute(command: Record<string, unknown>, onError?: (message: string) => void, reviewedRevision?: number) {
    if (command.type === "reconcile" && current.current?.state.entities.find(e => e.id === command.id)?.provider === "F5") {
      advanceF5(command, current.current); return true;
    }
    const ownsWorkspace = !working.current;
    if (!ownsWorkspace && command.type !== "evaluate") { (onError ?? setError)("Workspace is synchronizing. Try again shortly."); return false; }
    if (ownsWorkspace) working.current = true;
    setBusy(true); setError(""); setNotice("");
    try {
      const base = current.current;
      const saved = await send(command, base && reviewedRevision !== undefined ? { ...base, revision: reviewedRevision } : base);
      const id = (command.draft as { id?: string } | undefined)?.id ?? command.id as string | undefined;
      const sync = id ? saved.jobs[id] : undefined;
      if (command.action === "cancel" || command.action === "decommission") {
        const expected = command.action === "cancel" ? "CANCELED" : "DECOMMISSIONED";
        if (saved.state.entities.find(entry => entry.id === id)?.status !== expected)
          throw new Error("The server did not confirm archival. Refresh and review the record before retrying.");
      } else if (command.type === "create" || command.type === "edit" || command.type === "revise") {
        setNotice(sync?.purpose === "draft-sync" && sync.status === "done"
          ? "Saved and synchronized to an unpublished NeMo draft." : "Changes saved successfully.");
      }
      return true;
    }
    catch (e) { const message = e instanceof Error ? e.message : "Connection lost. Refresh to check the saved result before retrying."; (onError ?? setError)(message); try { apply(await read()); } catch {} return false; }
    finally { if (ownsWorkspace) working.current = false; setBusy(false); }
  }
  if (!snapshot) return error ? <ConnectionUnavailable error={error} retryLabel="Retry connection" onRetry={onReconnect ?? (() => { setError(""); void refresh(); })} /> : <p className="p-8" role="status">Connecting to the configured backend…</p>;
  const actor = snapshot.actor, state = profileDisplayState(snapshot), item = state.entities.find(e => e.id === selected && e.kind === kind), job = item ? snapshot.jobs[item.id] : undefined;
  const pending = hasPendingJob(job);
  const runningResources = new Set(Object.values(snapshot.evaluationJobs ?? {}).filter(task => task.status === "pending").map(task => task.resourceId));
  const runningEvaluation = item && runningResources.has(item.id);
  const canCorrect = canCorrectDraft(job);
  const canEvaluateIndependently = (e: Entity) => independentEvaluationAvailable && actor.role === "IT Admin" && e.kind === "Guardrail" &&
    !e.imported && !e.sourcePending && !!e.provider && ["TEST READY", "TEST FAILED", "TEST PASSED", "DEPLOYED"].includes(e.status);
  const rows = state.entities.filter(e => e.kind === kind && (view === "repository" || !isTerminalStatus(e.status)) && (kind !== "Guardrail" || isGuardrailCatalogEntry(e)) &&
    (view === "tests" ? (kind === "Profile" ? ["IT Admin", "User Admin"].includes(actor.role) : actor.role === "IT Admin" && (["TEST READY", "TEST PASSED", "TEST FAILED"].includes(e.status) || canEvaluateIndependently(e)))
      : view === "signoff" ? e.status === "SIGNOFF REQUESTED" : view === "deploy" ? e.status === "SIGNED OFF" : true));
  const localF5 = snapshot.upstreams?.f5?.host === "127.0.0.1:18098" && !!snapshot.upstreams.f5.local;
  const evaluationPanel = item && localF5 && item.provider === "F5" && item.kind === "Guardrail" &&
    !item.imported && actor.role === "IT Admin" && ["TEST READY","TEST FAILED","TEST PASSED"].includes(item.status) ?
    <section className="nm-card nm-padding nm-live-panel">
      <h3>F5 Scanner evaluation</h3>
      <p className="nm-muted">Local Mock · Two cases per direction. Block “secret” and allow “hello”.</p>
      <Button disabled={busy || pending} onClick={() => void execute({ type: "evaluate", id: item.id, dataset: "F5 local acceptance",
        cases: (item.config?.direction === "both" ? ["input", "output"] : [item.config?.direction === "response" ? "output" : "input"])
          .flatMap(phase => [{ input: "secret", expected: "block", phase }, { input: "hello", expected: "allow", phase }]) })}>Run F5 evaluation</Button>
    </section> : item && canEvaluateIndependently(item) ? <div className="nm-card nm-padding nm-live-panel">
    {view === "tests" && <h2>{item.name}</h2>}
    <IndependentEvaluation key={`${item.id}@${item.version}:${connectionRevision ?? ""}`} guardrail={item.id} version={item.version}
      roleHeader={demoRoles ? role : undefined} connectionRevision={connectionRevision} upstream={snapshot.upstreams?.evaluation}
      direction={item.config?.direction === "both" ? "both" : item.config?.direction === "response" ? "response" : "request"}
      onResult={() => { void refreshSnapshot(); }} />
  </div> : null;
  const upstreamStrip = snapshot.upstreams && (["nemo", "f5", "evaluation"] as const).some(key => snapshot.upstreams?.[key]) ? <p className="nm-muted nm-upstreams" aria-label="Upstream hosts">
    {([["nemo", "NeMo"], ["f5", "F5"], ["evaluation", "Evaluate"]] as const).map(([key, label]) => {
      const value = snapshot.upstreams?.[key];
      return value ? <span key={key} className="nm-upstream-chip">{label} <code>{value.host}</code>{value.local && <span className="nm-badge">Local/Mock</span>}</span> : null;
    })}
  </p> : null;
  const binding = item ? snapshot.bindings[`${item.id}@${item.version}`] : undefined;
  function navigate(kind: Kind, view: View, selected = "", archived = false) {
    if (kind !== location.kind || view !== location.view || archived !== !!location.archived) setFilters(emptyFilters);
    setNotice(""); setRetire(null); setError("");
    const next = { kind, view, selected, ...(archived ? { archived: true as const } : {}) }; writeLiveLocation(next, router?.history); setLocation(next); setForm(null); setCreateGuardrail(false); setConfiguration(null); setSavedConfiguration(""); }
  function openGuardrailCreate() { setError(""); setCreateGuardrail(true); }
  function openRecord(record: Entity) { navigate(record.kind, "repository", record.id); }
  const configurationJob = configuration?.base.jobs[configuration.item.id];
  const staleConfiguration = !!configuration && (!sameObservationTarget(configuration.base, snapshot, configuration.item.id)
    || !canConfigure(configuration.item, snapshot) || configuration.base.actor.id !== actor.id);
  const configureButton = (entry: Entity) => canConfigure(entry, snapshot) && <Button
    size={item ? "default" : "sm"} variant={item ? "default" : "outline"} disabled={busy}
    onClick={() => { setSavedConfiguration(""); setConfiguration({ item: entry, base: snapshot }); }}>Configure</Button>;
  const savedItem = state.entities.find(entry => entry.id === savedConfiguration);
  const action = (name: string) => item && execute({ type: "action", id: item.id, action: name, ...(name === "reject" ? { reason } : {}) });
  const archiveAction = (entry: Entity) =>
    <ArchiveAction item={entry} role={actor.role} busy={busy}
      onOpen={action => setRetire({ item: entry, action, revision: snapshot.revision })} />;
  const archiveDialog = retire && <RetirementDialog review={retire} state={state} job={snapshot.jobs[retire.item.id]}
    busy={busy} onDismiss={() => setRetire(null)} onConfirm={async (note, onError) => {
      const { item: target, action, revision } = retire;
      if (await execute({ type: "action", id: target.id, action, ...(note && { reason: note }) }, onError, revision)) {
        if (selected || view !== "repository") navigate(target.kind, "repository");
        setRetire(null);
        setNotice(`${target.name} ${target.imported ? "archived" : action === "cancel" ? "canceled" : "decommissioned"}. View it in Archived.`);
      }
    }} />;
  const pageTitle = form ? `${form === "create" ? "New" : form === "revise" ? "Revise" : "Edit"} ${kind}`
    : view === "dashboard" || view === "operations" ? "Guardrail Dashboard"
    : view === "audit" || view === "logs" ? "Trace"
    : location.archived ? `Archived ${kind.toLowerCase()}s`
    : view === "tests" && item ? `${kind} Evaluation`
    : `${kind}s`;
  // Sign-off only exists while this revision can still be submitted. Once it
  // is requested, signed off or deployed the revision is finished, so the
  // button disappears instead of staying greyed out forever.
  const signoffInPlay = !!item && actor.role === "User" && !item.imported && (item.kind === "Profile" ? item.status === "TEST PASSED" : ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status));
  const signoffReachable = item ? (item.kind === "Guardrail" ? item.status === "TEST PASSED" : item.status === "TEST PASSED" && currentProfileEvaluationPassed(item)) : false;
  const canRequestSignoff = signoffInPlay && !pending && signoffReachable;
  const signoffReason = !signoffInPlay || canRequestSignoff ? "" : pending
    ? "Wait for the current operation to finish."
    : item?.sourcePending ? "Waiting for Tech to select a provider."
    : "Needs a passing evaluation";
  // The action bar sits right under the workflow stepper so the next step is
  // visible without scrolling.
  const itemActions = item && !item.imported && !isTerminalStatus(item.status) ? <div className="nm-lifecycle-actions flex flex-wrap items-center gap-2">
    {actor.role === "User" && (!pending || canCorrect) && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status) && <Button variant="outline" disabled={busy} onClick={() => setForm("edit")}>Edit requirements</Button>}
    {actor.role === "User" && !pending && item.status === "DEPLOYED" && <Button disabled={busy} onClick={() => setForm("revise")}>Create revision</Button>}
    {actor.role === "IT Admin" && !pending && item.status === "SIGNED OFF" && <Button disabled={busy} onClick={() => void action("deploy")}>Release to {item.provider ?? "NeMo"}</Button>}
    {configureButton(item)}
    {archiveAction(item)}
    {(signoffInPlay || (actor.role === "User Admin" && item.status === "SIGNOFF REQUESTED")) && <div className="ml-auto flex flex-wrap items-center gap-2">
      {signoffInPlay && <Button variant={canRequestSignoff ? "default" : "outline"} disabled={busy || !canRequestSignoff} title={canRequestSignoff ? undefined : signoffReason} aria-disabled={!canRequestSignoff} onClick={() => { if (canRequestSignoff) void action("request"); }}>Request sign-off</Button>}
      {signoffInPlay && !canRequestSignoff && signoffReason && <span className="nm-muted">{signoffReason}</span>}
      {actor.role === "User Admin" && item.status === "SIGNOFF REQUESTED" && <Button disabled={busy} onClick={() => void action("approve")}>Approve revision</Button>}
    </div>}
  </div> : null;
  function taskFor(entry: Entity) {
    if (entry.imported || isTerminalStatus(entry.status)) return "";
    if (actor.role === "User Admin") return entry.status === "SIGNOFF REQUESTED" ? "Review" : "";
    if (actor.role !== "IT Admin") return "";
    if (canConfigure(entry, snapshot!)) return "Configure";
    const job = snapshot!.jobs[entry.id];
    if (job?.status === "uncertain" || job?.status === "failed" || job?.inflight) return "Review operation";
    if (entry.status === "TEST READY" || entry.status === "TEST FAILED") return "Evaluate";
    if (entry.status === "SIGNED OFF") return "Release";
    return "";
  }
  const backendStatusFor = (entry: Entity) => {
    const operation = snapshot.jobs[entry.id];
    const observed = observations[entry.id]?.status;
    const needsReview = observed && !["available", "local_only"].includes(observed);
    if (operation?.status !== "failed" && operation?.status !== "uncertain" && !operation?.inflight && !needsReview) return null;
    return <small className="nm-record-attention">Needs review</small>;
  };
  const jobNeedsAttention = !!job && (runningEvaluation || job.status === "failed" || job.status === "uncertain" || job.inflight);
  return <NmgrShell kind={kind} view={view} owner={actor.role} identity={actor.name} controlUnit={actor.unit} busy={busy} allowRoleSwitch={demoRoles} onOwner={value => { const nextRole = value as Role; if (nextRole !== actor.role) navigate("Guardrail", "repository"); onRole?.(nextRole); }} onNavigate={(kind, view) => { setFilters(emptyFilters); navigate(kind, view); }}
    title={pageTitle} description={error ? "Marketplace V3 · Connection or action requires attention" : `Marketplace V3${snapshot.accessMode === "local" ? " · Local test identity" : snapshot.accessMode === "demo" ? " · Demo role switching" : ""} · Sources: ${(snapshot.sources ?? ["NeMo"]).join(" / ")}`} actions={<div className="nm-actions">{onConfigure && <Button variant="outline" disabled={busy} onClick={onConfigure}>Connections</Button>}{!["dashboard", "operations", "audit", "logs"].includes(view) && <Button variant="outline" aria-pressed={!!location.archived} onClick={() => navigate(kind, "repository", "", !location.archived)}>{location.archived ? `Back to ${kind.toLowerCase()}s` : "Archived"}</Button>}<Button variant="outline" disabled={busy} onClick={() => void refreshBackend()}>{querying ? "Querying backends…" : "Refresh backend status"}</Button></div>}>
    {archiveDialog}
    {snapshot.sourceErrors?.F5 && <p role="alert" className="nm-callout nm-connection-error mb-4">F5 unavailable: [{snapshot.sourceErrors.F5.code}] {snapshot.sourceErrors.F5.message} Reference: {snapshot.sourceErrors.F5.requestId}. NeMo remains available.</p>}
    {f5ImportError && <p role="alert" className="nm-callout nm-connection-error mb-4">{f5ImportError}</p>}
    {f5Error && <p role="alert" className="nm-callout nm-connection-error mb-4">{f5Error}</p>}
    {importError && <p role="alert" className="nm-callout nm-connection-error mb-4">{importError}</p>}
    {error && !createGuardrail && <p role="alert" className="nm-callout nm-connection-error mb-4">{error}</p>}{notice && <p role="status" className="nm-callout mb-4">{notice}</p>}
    {view === "dashboard" || view === "operations" ? <LiveDashboard key={JSON.stringify([actor.id, actor.role, actor.unit])} state={state} bindings={snapshot.bindings} actor={actor} headers={requestHeaders} refresh={dashboardRefresh} onCreate={openGuardrailCreate} onOpen={openRecord} />
    : view === "audit" || view === "logs" ? <section className="nm-card"><div className="nm-card-head"><h3>Operation History</h3><span>{state.audit.length} recorded actions</span></div><p className="nm-muted nm-padding">Marketplace configuration history. Runtime traffic traces are not connected (0).</p><div className="nm-scroll"><table><thead><tr><th>Time</th><th>Record</th><th>Actor</th><th>Action</th></tr></thead><tbody>{state.audit.map(a => <tr key={a.id}><td>{new Date(a.time).toLocaleString()}</td><td>{a.entity}</td><td>{a.actor}</td><td>{a.action}</td></tr>)}</tbody></table></div>{!state.audit.length && <p className="nm-empty">No recorded actions.</p>}</section>
    : form ? <LiveForm key={`${form}:${selected}`} kind={kind} initial={form === "create" ? undefined : item} state={state} sources={snapshot.sources ?? ["NeMo"]} mode={form} controlUnit={actor.unit} approvers={snapshot.approvers ?? ["Control Unit Approver"]} busy={busy} onCancel={() => setForm(null)} onSave={async (draft, intent) => {
      const saved = await execute({ type: form, draft });
      if (!saved) return;
      setSelected(draft.id); setForm(null);
      if (kind === "Profile") {
        if (intent === "request-evaluation") {
          const requested = await execute({ type: "action", id: draft.id, action: "request-evaluation" });
          setNotice(requested ? "Changes saved successfully. Profile sent to Tech for evaluation." : "Changes saved as a draft. Request evaluation from Profile Details to retry.");
        } else setNotice("Changes saved successfully.");
      }
      else setNotice("Changes saved successfully.");
    }} />
    : kind === "Profile" && view === "tests" && actor.role === "IT Admin" ? <ProfileEvaluationWorkbench localF5={localF5} items={rows.filter(entry => !entry.imported)} state={state} role={actor.role} selectedId={selected} busy={busy} job={job} commandError={error}
      onSelect={id => id ? setSelected(id) : navigate("Profile", "repository")} onOpenGuardrail={id => { const target = state.entities.find(entry => entry.id === id); if (target) openRecord(target); }}
      onRunEvaluation={async (target, input) => { const ok = await execute({ type: "evaluate", id: target.id, dataset: input.dataset, ...(input.cases ? { cases: input.cases } : {}) }); if (ok) setNotice("Profile evaluation started."); return ok; }}
      onReconcile={async target => !!await execute({ type: "reconcile", id: target.id })} />
    : kind === "Guardrail" && view === "tests" && actor.role === "IT Admin" && !item ? <GuardrailEvaluationList items={rows} onOpen={setSelected} />
    : kind === "Profile" && view === "repository" && item && !item.imported && !isTerminalStatus(item.status) && actor.role === "User" ? <ProfileDetail key={`${item.id}:${item.version}`} item={item} state={state} role={actor.role} busy={busy} job={job}
      onBack={() => setSelected("")} onEdit={() => setForm("edit")} onRevise={() => setForm("revise")} onOpenGuardrail={id => { const target = state.entities.find(entry => entry.id === id); if (target) openRecord(target); }}
      archiveAction={archiveAction(item)}
      onRequestEvaluation={async () => { const ok = !!await action("request-evaluation"); if (ok) setNotice("Changes saved successfully. Profile sent to Tech for evaluation."); return ok; }}
      onRequestSignoff={async () => { const ok = !!await action("request"); if (ok) setNotice("Sign-off requested."); return ok; }} />
    : item ? <div className="space-y-3"><Button variant="ghost" onClick={() => view === "tests" ? navigate(kind, "repository") : setSelected("")}><ArrowLeft size={16} />Back to list</Button>
      {view === "tests" && evaluationPanel}
      <section className="nm-card nm-padding nm-full-detail nm-live-panel">
        <div className="nm-detail-head">
          <div><h2>{item.name}</h2>
            <p className="nm-muted">{sourceLabel(item)} · {item.imported ? "External resource" : `Revision ${item.version}`}
              <span className="nm-detail-id">ID · {item.id}</span></p>
          </div>
          <LiveStatus item={item} />
        </div>
        {isTerminalStatus(item.status) ? <p className="nm-callout">Archived · This record is read-only. Remote resources are unchanged.</p>
          : item.imported && !item.imported.available ? <p className="nm-callout">This resource was missing from the last complete {item.provider ?? "NeMo"} import. Refresh to check again.</p>
          : item.imported ? null
          : <WorkflowSteps item={item} releaseProfile />}
        {itemActions}
        {item.imported && !item.imported.available && archiveAction(item)}
        {kind === "Profile" && view === "repository" && taskFor(item) === "Evaluate" && <Button onClick={() => navigate(kind, "tests", item.id)}>Evaluate Profile</Button>}
        {item.imported ? <ImportedInfo item={item} state={state} onOpen={openRecord} /> : item.kind === "Guardrail" ? <GuardrailInfo item={item} state={state} policyJson={item.provider !== "F5" && item.config?.scannerType === "custom"} onProfile={id => { const profile = state.entities.find(e => e.id === id); if (profile) openRecord(profile); }} /> : <div className="nm-info"><section><h3>Use Case</h3><p className="nm-info-description">{item.description}</p></section><section><h3>Ownership &amp; scope</h3><dl className="nm-info-facts">{[["Control Unit", item.unit], ["Location", locationLabel(item.location)], ["Custodian", item.custodian], ["Published revision", item.deployed === null ? "Not published" : `v${item.deployed}`]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></section></div>}
      {item.imported?.f5 && <F5CatalogDetails item={item} state={state} bindings={snapshot.bindings} onOpen={openRecord} />}
      {item.kind === "Profile" && !item.imported?.f5 && <section><h3>{item.imported ? "NeMo Policy bindings (draft)" : "Guardrails in this Profile"}</h3><ul className="nm-live-refs">{item.imported ? item.imported.policyBindings.map((ref, index) => {
        const target = state.entities.find(e => e.kind === "Guardrail" && Object.entries(snapshot.bindings).some(([key, b]) => key.startsWith(`${e.id}@`) && b.policyId === ref.policyId));
        return <li key={`${ref.policyId}:${index}`}>{target ? <button className="nm-link" onClick={() => openRecord(target)}>{target.name}</button> : <span>{ref.policyId} · Not available in this workspace</span>}<small>{ref.policyId} · Version {ref.policyVersion}</small></li>;
      }) : item.refs.map(id => <li key={id}><button className="nm-link" onClick={() => { const target = state.entities.find(e => e.id === id); if (target) openRecord(target); }}>{state.entities.find(e => e.id === id)?.name ?? id}</button><small>{id}</small></li>)}</ul></section>}
      {item.sourcePending && !isTerminalStatus(item.status) && <p className="nm-callout">Source is pending Tech selection. No backend resource has been created.</p>}
      {!isTerminalStatus(item.status) && jobNeedsAttention && job && <div className="nm-callout" role="status"><p>{runningEvaluation ? "Evaluation running" : <>{item.provider ?? "NeMo"} operation: {job.phase} · {job.inflight ? "outcome pending verification" : job.status}</>}</p>{job.message && <p className="nm-connection-error">{job.message}</p>}{(job.canResume ?? job.actor === actor.id) && (job.status === "uncertain" || job.status === "failed" || job.inflight) && <div className="space-y-2">{(item.provider === "F5" && job.phase.endsWith("-create") || job.phase === "sync-profile-save" && !binding?.guardrailId) && <label>Remote resource ID<Input value={remoteId} onChange={event => setRemoteId(event.target.value)} placeholder="Exact resource ID from the source backend" /></label>}<Button disabled={busy} onClick={() => void execute({ type: "reconcile", id: item.id, ...(remoteId.trim() ? { remoteId: remoteId.trim() } : {}) })}>Reconcile with {item.provider ?? "NeMo"}</Button></div>}</div>}
      {!item.sourcePending && (item.imported || binding || job || item.provider !== "F5") && <details className="nm-backend-details">
        <summary>Backend details</summary>
        <div className="nm-backend-details-body">
          {upstreamStrip}
          <BackendObservation value={observations[item.id]} />
          {item.imported ? <ImportedStatus item={item} /> : item.provider !== "F5" && <DraftSyncStatus job={job} binding={binding} />}
          {binding && <div className="nm-callout"><p>{item.provider ?? "NeMo"} resource: {binding.f5?.scannerId ?? binding.f5?.packageId ?? binding.f5?.projectId ?? binding.policyId ?? binding.guardrailId ?? "Awaiting release"}</p>{binding.f5?.versionId && <p>Evaluated version: {binding.f5.versionId}</p>}<p>Published version: {binding.publishedVersion ?? binding.version ?? "None"}</p>{binding.publishedRefs && <p>Approved policy versions: {Object.values(binding.publishedRefs).map(ref => `${ref.policyId}@${ref.policyVersion}`).join(", ")}</p>}{binding.released && <p>Configuration saved in {item.provider ?? "NeMo"}. Application traffic integration is configured separately.</p>}</div>}
          {job && !jobNeedsAttention && <div className="nm-callout"><p>{item.provider ?? "NeMo"} operation: {job.phase} · {job.status}</p>{job.traceId && <p>Operation reference: {job.traceId}</p>}</div>}
        </div>
      </details>}
      {!item.imported && actor.role === "User Admin" && item.status === "SIGNOFF REQUESTED" && <div className="space-y-2"><label>Reason for rejection<Textarea value={reason} onChange={e => setReason(e.target.value)} /></label><Button variant="outline" disabled={busy || !reason.trim()} onClick={() => void action("reject")}>Reject</Button></div>}
    </section>
    {view !== "tests" && evaluationPanel}
    {!item.imported && actor.role !== "User" && <TestResultsReview key={item.id} item={item} allowMockResults={false} defaultExpanded />}</div>
    : <LiveRecordList key={`${kind}:${view}`} items={rows} kind={kind} view={view} role={actor.role}
      filters={{ ...filters, ...(location.archived ? { scope: "archived" } : {}) }} onFilters={setFilters}
      onOpen={setSelected} onCreate={() => kind === "Guardrail" ? openGuardrailCreate() : setForm("create")}
      renderStatus={e => <LiveStatus item={e} />} renderBackend={backendStatusFor} taskFor={taskFor} />}
    {configuration && <LiveConfigurationSheet item={configuration.item} sources={snapshot.sources ?? ["NeMo"]}
      busy={busy} stale={staleConfiguration} onClose={() => setConfiguration(null)}
      rejection={canCorrectDraft(configurationJob) ? configurationJob?.message || "Check your scanner settings." : undefined}
      onSave={async (provider, config, onError) => {
        const id = configuration.item.id;
        const ok = await execute({ type: "action", action: "implement", id, config, provider }, onError);
        const base = current.current;
        if (!ok || !base) return;
        const updated = base.state.entities.find(entry => entry.id === id);
        if (updated && canCorrectDraft(base.jobs[id])) {
          setConfiguration({ item: updated, base });
          return;
        }
        setConfiguration(null);
        setSavedConfiguration(id);
      }} />}
    {savedItem && <div role="status" className="fixed bottom-5 right-5 z-40 flex max-w-[min(30rem,90vw)] items-center gap-3 rounded-lg border bg-white p-4 shadow-lg">
      <div className="min-w-0"><strong className="block truncate">{savedItem.name}</strong>
        {savedItem.provider === "F5" ? "F5 configuration saved to Marketplace." :
          savedJob?.purpose !== "draft-sync" ? "Configuration saved to Marketplace." :
          savedJob.status === "done" ? "Saved and synced to an unpublished NeMo draft." :
          savedJob.status === "pending" && !savedJob.inflight ? "Saved locally. Syncing the NeMo draft…" :
          <>Saved locally. NeMo sync needs verification. <button className="nm-link" onClick={() => openRecord(savedItem)}>Review details</button></>}
      </div>
      <Button size="sm" variant="ghost" onClick={() => setSavedConfiguration("")}>Dismiss</Button>
    </div>}
    {createGuardrail && <LiveCreateSheet state={state} sources={snapshot.sources ?? ["NeMo"]} controlUnit={actor.unit} approvers={snapshot.approvers ?? ["Control Unit Approver"]} busy={busy} error={error} onClose={() => setCreateGuardrail(false)} onSave={async draft => { if (await execute({ type: "create", draft })) { navigate("Guardrail", "repository", draft.id); setFilters(emptyFilters); setNotice("Guardrail request saved."); } }} />}
  </NmgrShell>;
}

function ImportedInfo({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const profiles = profilesUsingGuardrail(state, item.id);
  return <div className="nm-info"><section><h3>Description</h3><p className="nm-info-description">{item.description}</p></section><section><h3>Source information</h3><dl className="nm-info-facts">{[[`${item.provider ?? "NeMo"} resource ID`, item.imported?.remoteId], ["Workspace control unit", item.unit], ["Custodian", "—"], ["Target regions", "—"], ["Last imported", item.imported?.checkedAt ? new Date(item.imported.checkedAt).toLocaleString() : "—"]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></section>{item.kind === "Guardrail" && !item.imported?.f5?.package && <section><h3>Used by Profiles</h3>{profiles.length ? profiles.map(profile => <button className="nm-link block" key={profile.id} onClick={() => onOpen(profile)}>{profile.name}</button>) : <p className="nm-muted">No deployed Profile references this Guardrail.</p>}</section>}</div>;
}

function ImportedStatus({ item }: { item: Entity }) {
  return <div className="nm-live-draft-sync"><p>{item.imported?.available ? `Imported from ${item.provider ?? "NeMo"}` : `No longer available in ${item.provider ?? "NeMo"}`}</p><small>{item.provider ?? "NeMo"} resource: {item.imported?.remoteId}</small></div>;
}

function LiveStatus({ item }: { item: Entity }) {
  if (item.imported?.available === false && !isTerminalStatus(item.status)) {
    return <span className="nm-badge warning">Missing from source</span>;
  }
  const tone = ["DEPLOYED", "SIGNED OFF", "TEST PASSED"].includes(item.status) ? "good" : item.status === "TEST FAILED" ? "bad" : item.status === "SIGNOFF REQUESTED" ? "warning" : "";
  return <span className={`nm-badge ${tone}`}>{statusLabel(catalogStatus(item))}</span>;
}

function BackendObservation({ value }: { value?: ResourceObservation | undefined }) {
  if (!value) return null;
  return <div className="nm-live-observation"><p className="nm-connection-error">{value.message}</p>{value.remoteVersion && <small>Remote version: {value.remoteVersion}</small>}<small className="block">Checked: {new Date(value.checkedAt).toLocaleString()}</small></div>;
}


function DraftSyncStatus({ job, binding }: { job?: NmgrJob | undefined; binding?: NmgrBinding | undefined }) {
  const status = job?.purpose === "draft-sync" ? job.inflight ? "outcome needs verification" : job.status === "done" ? "synchronized" : job.status === "uncertain" ? "outcome needs verification" : job.status === "failed" ? job.canCorrect ? "rejected; correct the draft or reconcile" : "failed; reconcile required" : "pending" : binding?.draftSyncedAt ? "synchronized" : "not synchronized";
  return <div className="nm-live-draft-sync"><p>NeMo draft sync: {status}</p>{binding?.draftSyncedAt && <small>Confirmed: {new Date(binding.draftSyncedAt).toLocaleString()}</small>}</div>;
}
