import type { WorkflowAction } from "../../../marketplace-server/nmgr-workflow";
import { attributeFacts, locationLabel } from "./locations";
import { scannerDirection } from "./nemo-policy";
import { F5CatalogDetails } from "./f5-catalog-info";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NmgrShell, type View } from "./shell";
import { evaluationRuns, visibleEvaluation } from "./model";
import { CandidateProgress, EvaluationRecords, evaluationAction, unsupportedFormat, type EvaluationJob } from "./evaluation-records";
import type { ProviderCandidate, ProviderDecision } from "./live-provider-review";
import { RunResultsDialog, SignoffReview, ViewResults } from "./view-results";
import { boundRuleVersion, LiveForm } from "./live-form";
import { LiveCreateSheet } from "./live-create-sheet";
import { ArrowLeft, Clock3 } from "lucide-react";
import { LiveDashboard } from "./live-dashboard";
import { ArchiveAction, RetirementDialog, PurgeDialog, type PurgeReview, type Retirement } from "./retirement-dialog";
import { catalogStatus, workspaceStatusLabel } from "./status-label";
import "./live-records.css";
import { LiveRecordList, emptyFilters } from "./live-record-list";
import { WorkflowSteps } from "./studio";
import { GuardrailInfo } from "./guardrail-info";
import { LiveConfigurationSheet } from "./live-configuration-sheet";
import { EvaluationSheet } from "./evaluation-sheet";
import type { Entity, Kind, State, Role } from "./model";
import { profilesUsingGuardrail, isTerminalStatus, sourceLabel, roleForOwner, isGuardrailCatalogEntry } from "./model";
import type { NmgrActor, NmgrBinding, NmgrJob } from "../../../marketplace-server/nmgr";
import type { ResourceObservation } from "../../../marketplace-server/nmgr-observation";
import { runtimeFailure, runtimeRequest } from "@/lib/runtime-request";
import { ConnectionSetup } from "./connection-setup";
import { initialOwner, saveOwner } from "./demo-storage";
import { type LiveLocation, readLiveLocation, writeLiveLocation } from "./live-navigation";
import { canVisit, homeFor } from "./workbench";
import { useRouter } from "@tanstack/react-router";
import { IndependentEvaluation } from "./independent-evaluation";
import { ProfileDetail } from "./profile-detail";
import { GuardrailEvaluationList, ProfileEvaluationWorkbench } from "./profile-evaluation";
import "./profile-evaluation.css";

type LiveItem = Entity & { availableActions?: WorkflowAction[]; evaluationCurrent?: boolean; providerCandidates?: ProviderCandidate[] };
type Snapshot = { approvers?: string[]; upstreams?: Partial<Record<"nemo" | "f5" | "evaluation", { host: string; local: boolean }>>; evaluationJobs?: Record<string, NmgrJob & { resourceId: string }>; sourceErrors?: Record<string, { code: string; message: string; requestId: string }>; sources?: Array<"NeMo" | "F5">; revision: number; actor: NmgrActor; state: State; jobs: Record<string, NmgrJob>; bindings: Record<string, NmgrBinding> };
function can(entry: LiveItem | undefined, action: WorkflowAction) {
  return entry?.availableActions?.includes(action) === true;
}
function workspaceDisplayState({ state, bindings }: Snapshot): State {
  const rules = state.entities.filter(e => e.kind === "Guardrail" && e.imported?.f5?.packageId);
  return { ...state, entities: state.entities.map((profile: LiveItem) => {
    if (profile.kind !== "Profile" || profile.provider !== "F5" || profile.imported) return profile;
    // Expand historical whole-group approvals only from their frozen membership.
    // Never attach newly added vendor rules to an existing Profile.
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
// Use the same deployed versions as profileBindings on the server. A Guardrail
// may already have another draft with different directions.
export function evaluationDirection(item: Entity, state: State, bindings: Snapshot["bindings"]) {
  if (item.kind === "Guardrail") return scannerDirection(item.config, item.provider);
  const rails = new Set<string>();
  for (const id of item.refs) {
    const rule = state.entities.find(entry => entry.id === id);
    if (!rule?.deployed) return "both";
    const binding = bindings[id + "@" + rule.deployed];
    const previous = item.deployed != null && item.deployed !== item.version && !item.upgradeRefs?.includes(id)
      ? bindings[item.id + "@" + item.deployed]?.publishedRefs?.[id] : undefined;
    const boundRails = previous?.enabledRails ?? binding?.rails;
    if (rule.provider !== "F5" && boundRails?.length) {
      for (const rail of boundRails) rails.add(rail);
    } else {
      const direction = previous?.f5?.direction ?? rule.imported?.f5?.direction ?? (rule.revisions?.[rule.deployed] ?? rule).config?.direction;
      if (direction !== "request" && direction !== "response") return "both";
      rails.add(direction === "request" ? "input" : "output");
    }
  }
  return rails.size === 1 ? (rails.has("output") ? "response" : "request") : "both";
}
function hasPendingJob(job?: NmgrJob) {
  return job && (job.status === "pending" || job.status === "uncertain" || job.inflight || job.purpose === "draft-sync" && job.status !== "done");
}
function canCorrectDraft(job?: NmgrJob) {
  return (job?.purpose === "draft-sync" || job?.purpose === "profile-evaluation") && job.status === "failed" && job.canCorrect && !job.inflight;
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
  const [config, setConfig] = useState<{ demoRoleSwitching?: boolean; connectionRevision?: string; evaluationMock?: boolean; evaluationMockAvailable?: boolean } | null>(null), [error, setError] = useState("");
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
  if (editing) return <ConnectionSetup roleHeader={role} initialError={error} onConnected={reconnect} onRetry={reconnect} retryLabel="Back to workspace" />;
  if (error) return <ConnectionUnavailable error={error} onRetry={reconnect} />;
  if (!config) return <p className="p-8" role="status">Loading Marketplace V3… Checking runtime configuration.</p>;
  return <LiveWorkspace key={`${attempt}:${config.demoRoleSwitching ? role : "fixed"}`} demoRoles={!!config.demoRoleSwitching} role={role} evaluationMock={!!config.evaluationMock} connectionRevision={config.connectionRevision} onConfigure={config.demoRoleSwitching || config.evaluationMockAvailable ? () => connectionRoute(true) : undefined} onRole={value => { saveOwner(value); setRole(value); }} onReconnect={reconnect} />;
}

function ConnectionUnavailable({ error, onRetry, retryLabel = "Retry" }: { error: string; onRetry: () => void; retryLabel?: string }) {
  return <main className="nm-app nm-live-login nm-connection-login"><section className="nm-card nm-padding nm-live-panel">
    <h1>Marketplace V3</h1>
    <p role="alert" className="nm-callout nm-connection-error">{error}</p>
    <Button variant="outline" onClick={onRetry}>{retryLabel}</Button>
    <a href="/v2/guardrails" className="underline">Open Mock workspace</a>
  </section></main>;
}

// Discovery can lose a race with a refresh in another tab. Only a rejected
// catalog merge is safe to repeat. Never replay actions or uncertain writes.
async function discoverCatalog<T>(provider: "nemo" | "f5", request: () => Promise<T>, active: () => boolean) {
  try { return await request(); }
  catch (error) {
    const failure = error as { status?: number; code?: string };
    if (failure?.status !== 409 || failure.code !== provider + "_import_conflict" || !active()) throw error;
    return request();
  }
}

function ImportAlert({ provider, detail }: { provider: string; detail: string }) {
  return <div role="alert" className="nm-callout mb-4">
    <strong>{provider} import failed.</strong> Showing saved records. Refresh backend status to try again.
    <details className="mt-2">
      <summary className="cursor-pointer">Technical details</summary>
      <pre className="nm-connection-error mt-2">{detail}</pre>
    </details>
  </div>;
}

function LiveWorkspace({ demoRoles = false, role, evaluationMock = false, connectionRevision, onConfigure, onRole, onReconnect }: { demoRoles?: boolean; role?: Role; evaluationMock?: boolean; connectionRevision?: string | undefined; onConfigure?: (() => void) | undefined; onRole?: (role: Role) => void; onReconnect?: () => void }) {
  const router = useRouter({ warn: false });
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), current = useRef<Snapshot | null>(null);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false), working = useRef(false);
  const polling = useRef(false);
  const [pollError, setPollError] = useState("");
  const [observations, setObservations] = useState<Record<string, ResourceObservation>>({});
  const [querying, setQuerying] = useState(false);
  const [importError, setImportError] = useState("");
  const f5Working = useRef(new Set<string>());
  const [f5Error, setF5Error] = useState("");
  const [f5ImportError, setF5ImportError] = useState("");
  const f5ImportAbort = useRef<AbortController | null>(null);
  const queryAbort = useRef<AbortController | null>(null);
  const [location, setLocation] = useState(readLiveLocation);
  const { kind, view, selected, trash = false } = location;
  const setSelected = (id: string) => navigate(kind, view, id, trash);
  const [form, setForm] = useState<"copy" | "create" | "edit" | "revise" | null>(null);
  const [createGuardrail, setCreateGuardrail] = useState(false);
  const [configuration, setConfiguration] = useState<{ item: LiveItem; base: Snapshot } | null>(null);
  const [savedConfiguration, setSavedConfiguration] = useState("");
  const savedJob = snapshot?.jobs[savedConfiguration];
  const syncNeedsAttention = savedJob?.purpose === "draft-sync" && savedJob.status !== "done";
  useEffect(() => {
    if (!savedConfiguration || syncNeedsAttention) return;
    const timer = window.setTimeout(() => setSavedConfiguration(""), 6000);
    return () => window.clearTimeout(timer);
  }, [savedConfiguration, syncNeedsAttention]);
  const [remoteId, setRemoteId] = useState("");
  const [reviewRunId, setReviewRunId] = useState("");
  const [evaluationOpen, setEvaluationOpen] = useState(false);
  const [purge, setPurge] = useState<PurgeReview | null>(null);
  const [retire, setRetire] = useState<Retirement | null>(null);
  const [filters, setFilters] = useState(emptyFilters);
  const mounted = useRef(true);
  useEffect(() => {
    const restore = () => {
      const next = readLiveLocation();
      // A pending browser history event must not clear a connection failure before the workspace loads.
      if (current.current) setError("");
      if (next.kind !== kind || next.view !== view || next.trash !== location.trash) setFilters(emptyFilters);
      setNotice(""); setRetire(null); setPurge(null); setReviewRunId(""); setEvaluationOpen(false); setLocation(next); setForm(null);
      setCreateGuardrail(false); setConfiguration(null); setSavedConfiguration("");
      document.documentElement.scrollTop = 0; document.body.scrollTop = 0;
    };
    window.addEventListener("popstate", restore);
    window.addEventListener("hashchange", restore);
    return () => { window.removeEventListener("popstate", restore); window.removeEventListener("hashchange", restore); };
  }, [kind, view, location.trash]);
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
      const request = () => runtimeRequest<Snapshot>("/api/nmgr/workspace", {
        headers: { ...headers(), ...(discover ? { "X-Marketplace-Import": "true" } : {}) }, cache: "no-store",
      });
      value = discover ? await discoverCatalog("nemo", request, () => mounted.current) : await request();
      if (discover && mounted.current) setImportError("");
    } catch (error) {
      if (!discover) throw error;
      if (mounted.current) setImportError(error instanceof Error ? error.message : "Retry backend refresh.");
      return read();
    }
    if (!Number.isSafeInteger(value.revision) || !value.actor || !Array.isArray(value.state?.entities) || !value.jobs || !value.bindings) throw new Error("[workspace_response_invalid] API response is incompatible. Check the deployed UI/API release versions and /api routing.");
    return value as Snapshot;
  }
  function importF5(base: Snapshot) {
    if (!mounted.current || f5ImportAbort.current || !base.sources?.includes("F5")) return;
    const controller = new AbortController(); f5ImportAbort.current = controller;
    // This request never takes the workspace busy lock or delays NeMo interaction.
    const request = () => runtimeRequest("/api/nmgr/v1/integrations/f5/imports", {
      method: "POST", headers: headers(), body: "{}", signal: controller.signal,
    }, 120_000);
    void discoverCatalog("f5", request, () => mounted.current && !controller.signal.aborted)
      .then(async () => { if (mounted.current && !controller.signal.aborted) { await refreshSnapshot(); setF5ImportError(""); } })
      .catch(error => { if (mounted.current && !controller.signal.aborted) setF5ImportError(error instanceof Error ? error.message : "Retry backend refresh."); })
      .finally(() => { if (f5ImportAbort.current === controller) f5ImportAbort.current = null; });
  }
  async function send(command: Record<string, unknown>, base = current.current) {
    if (!mounted.current) throw new Error("Workspace closed. Reopen it before making changes.");
    if (!base) throw new Error("Connect before making changes.");
    const requestId = crypto.randomUUID();
    const submit = (revision: number) => runtimeRequest<Snapshot>("/api/nmgr/commands", {
      method: "POST", headers: headers(), body: JSON.stringify({ ...command, expectedRevision: revision, requestId }),
    }, command.type === "purge" ? 120_000 : undefined);
    let value: Snapshot;
    try { value = await submit(base.revision); }
    catch (error) {
      // Only a definitely rejected revision conflict is retryable, and only when
      // every NeMo record, binding, job and actor remains exactly as reviewed.
      const id = (command.draft as { id?: string } | undefined)?.id ?? String(command.id);
      const target = base.state.entities.find(e => e.id === id);
      const refs = (command.draft as { refs?: string[] } | undefined)?.refs ?? target?.refs ?? [];
      const f5References = refs.some(ref => base.state.entities.find(e => e.id === ref)?.provider === "F5");
      if (command.type === "restore" || command.type === "purge" || command.action === "cancel" || command.action === "decommission" ||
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
    // A background read must not swallow an approval or release click.
    if (working.current || polling.current || !mounted.current) return;
    polling.current = true;
    try {
      const initial = !current.current;
      const value = await read(initial);
      if (!mounted.current) return;
      apply(value);
      if (initial) importF5(value);
      const activeEvaluations = new Set(Object.values(value.evaluationJobs ?? {}).filter(task => task.status === "pending").map(task => task.resourceId));
      // A different, unselected provider may still be evaluating. Its worker
      // must not stall a deployment of the signed candidate.
      const pending = Object.entries(value.jobs).find(([id, j]) =>
        j.status === "pending" && !j.inflight && (j.canResume ?? j.actor === value.actor.id) &&
        (!activeEvaluations.has(id) || value.state.entities.some(e => e.id === id && e.status === "SIGNED OFF")));
      if (advance && pending && !working.current && value.revision === current.current?.revision) {
        const command = { type: "advance", id: pending[0] };
        if (value.state.entities.find(e => e.id === pending[0])?.provider === "F5") advanceF5(command, value);
        else await send(command, value);
      }
      if (mounted.current) setPollError("");
    } catch (e) {
      if (mounted.current) (current.current ? setPollError : setError)(e instanceof Error ? e.message : "Connection unavailable. No local changes were saved.");
    } finally { polling.current = false; }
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
    setRemoteId(""); setRetire(null); setPurge(null);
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
      if (command.type === "restore" && saved.state.entities.find(entry => entry.id === id)?.status !== "DRAFT")
        throw new Error("The server did not confirm restoration. Refresh before retrying.");
      if (command.type === "purge" && saved.state.entities.some(entry => (command.ids as string[]).includes(entry.id)))
        throw new Error("The server did not confirm removal. Refresh before retrying.");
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
  const actor = snapshot.actor, state = workspaceDisplayState(snapshot), item: LiveItem | undefined = state.entities.find(e => e.id === selected && e.kind === kind), job = item ? snapshot.jobs[item.id] : undefined;
  const pending = hasPendingJob(job);
  const runningResources = new Set(Object.values(snapshot.evaluationJobs ?? {}).filter(task => task.status === "pending").map(task => task.resourceId));
  const isEvaluating = (entry: Entity) => runningResources.has(entry.id) &&
    ["TEST READY", "TEST FAILED", "TEST PASSED"].includes(entry.status);
  const runningEvaluation = item && isEvaluating(item);
  const canCorrect = canCorrectDraft(job);
  const hasCurrentEvidence = (e: LiveItem) => e.evaluationCurrent === true;
  const needsValidation = (e: Entity) => !e.imported && ["SIGNED OFF", "TEST PASSED"].includes(e.status) && !hasCurrentEvidence(e);
  const statusBadge = (e: Entity) => {
    const operation = snapshot.jobs[e.id];
    if (isEvaluating(e)) return <span className="nm-badge evaluating">Evaluating</span>;
    if (operation?.status === "pending" && operation.purpose !== "draft-sync")
      return <span className="nm-badge">{operation.dataset || operation.purpose === "profile-evaluation" ? "Evaluating" : "Deploying"}</span>;
    return <LiveStatus item={e} />;
  };
  const rows = state.entities.filter(e => e.kind === kind && (view === "repository" || !isTerminalStatus(e.status)) && (kind !== "Guardrail" || isGuardrailCatalogEntry(e)) &&
    (view === "tests" ? (kind === "Profile" ? ["IT Admin", "User Admin"].includes(actor.role) :
      actor.role === "IT Admin" && !e.imported && (["TEST READY", "TEST PASSED", "TEST FAILED"].includes(e.status) || needsValidation(e)))
      : view === "signoff" ? e.status === "SIGNOFF REQUESTED" : view === "deploy" ? e.status === "SIGNED OFF" : true));
  const evaluationPanel = can(item, "evaluate");
  const openEvaluation = () => { setError(""); setSavedConfiguration(""); setEvaluationOpen(true); };
  const hasResults = item && evaluationRuns(item).some(visibleEvaluation);
  const recordJobs: EvaluationJob[] = item ? Object.entries(snapshot.evaluationJobs ?? {}).filter(([, job]) => job.resourceId === item.id).map(([jobId, job]) => ({ ...job, id: jobId })) : [];
  const unsupported = item && unsupportedFormat(item, snapshot.sources);
  const evaluationLabel = item ? evaluationAction(item) : "Evaluate";
  const upstreamStrip = snapshot.upstreams && (["nemo", "f5", "evaluation"] as const).some(key => snapshot.upstreams?.[key]) ? <p className="nm-muted nm-upstreams" aria-label="Upstream hosts">
    {([["nemo", "NeMo"], ["f5", "F5"], ["evaluation", "Evaluate"]] as const).map(([key, label]) => {
      const value = snapshot.upstreams?.[key];
      return value ? <span key={key} className="nm-upstream-chip">{label} <code>{value.host}</code>{value.local && <span className="nm-badge">Local</span>}</span> : null;
    })}
  </p> : null;
  const binding = item ? snapshot.bindings[`${item.id}@${item.version}`] : undefined;
  const deployedProject = item?.kind === "Profile" && item.provider === "F5" && !item.imported && item.deployed != null
    ? snapshot.bindings[`${item.id}@${item.deployed}`]?.f5?.projectId : undefined;
  function referenceLabel(id: string) {
    const guard = state.entities.find(entry => entry.id === id);
    if (!guard || !item) return undefined;
    const evaluated = binding?.validatedRunId && binding.evaluatedRefs?.[id];
    if (!evaluated && item.upgradeRefs?.includes(id)) return "Upgrade to latest version";
    const pinned = evaluated || (item.deployed != null && snapshot!.bindings[item.id + "@" + item.deployed]?.publishedRefs?.[id]);
    if (!pinned) return undefined;
    const version = boundRuleVersion(guard, pinned, snapshot!.bindings);
    return (evaluated && item.deployed !== item.version ? "Evaluated version · " : "Bound version · ") +
      version.label + (version.changed ? " · Newer version available" : "");
  }
  function navigate(kind: Kind, view: View, selected = "", showTrash = false) {
    if (kind !== location.kind || view !== location.view || showTrash !== trash) setFilters(emptyFilters);
    setNotice(""); setRetire(null); setPurge(null); setReviewRunId(""); setEvaluationOpen(false); setError("");
    const next: LiveLocation = { kind, view, selected, ...(showTrash ? { trash: true } : {}) };
    writeLiveLocation(next, router?.history); setLocation(next); setForm(null); setCreateGuardrail(false); setConfiguration(null); setSavedConfiguration("");
  }
  function openGuardrailCreate() { setError(""); setCreateGuardrail(true); }
  function openRecord(record: Entity) { navigate(record.kind, "repository", record.id); }
  const configurationJob = configuration?.base.jobs[configuration.item.id];
  const staleConfiguration = !!configuration && (!sameObservationTarget(configuration.base, snapshot, configuration.item.id)
    || !can(state.entities.find(e => e.id === configuration.item.id), "implement") || configuration.base.actor.id !== actor.id);
  const savedItem = state.entities.find(entry => entry.id === savedConfiguration);
  const action = (name: string) => item && execute({ type: "action", id: item.id, action: name });
  const archiveAction = (entry: Entity) =>
    <ArchiveAction item={entry} role={actor.role} busy={busy}
      onOpen={action => setRetire({ item: entry, action, revision: snapshot.revision })} />;
  const archiveDialog = retire && <RetirementDialog review={retire} state={state} job={snapshot.jobs[retire.item.id]}
    busy={busy} onDismiss={() => setRetire(null)} onConfirm={async (note, onError) => {
      const { item: target, action, revision } = retire;
      if (await execute({ type: "action", id: target.id, action, ...(note && { reason: note }) }, onError, revision)) {
        if (selected || view !== "repository") navigate(target.kind, "repository");
        setRetire(null); setPurge(null);
        setNotice(target.name + " moved to Trash.");
      }
    }} />;
  const reviewPurge = (items: Entity[]) => setPurge({ items, revision: snapshot.revision });
  const collectionActions = !["dashboard", "operations", "audit", "logs"].includes(view) && (
    trash ? <Button variant="outline" onClick={() => navigate(kind, "repository")}>Back to {kind.toLowerCase()}s</Button>
      : <Button variant="outline" onClick={() => navigate(kind, "repository", "", true)}>Trash</Button>
  );
  const pageTitle = form ? `${form === "copy" ? "New managed" : form === "create" ? "New" : form === "revise" ? "Revise" : "Edit"} ${kind}`
    : view === "dashboard" || view === "operations" ? "Guardrail Dashboard"
    : view === "audit" || view === "logs" ? "Trace"
    : trash ? kind + " trash"
    : view === "tests" && item ? `${kind} Evaluation`
    : `${kind}s`;
  const candidates = item?.providerCandidates ?? [];
  const canRequestSignoff = can(item, "request");
  const canReview = canRequestSignoff && item?.kind === "Guardrail" && candidates.length > 0;
  const reviewProvider = async (decision: ProviderDecision, onError: (message: string) => void) => {
    if (!item || !canReview) return false;
    const request = "provider" in decision;
    const ok = await execute({ type: "action", id: item.id, action: request ? "request" : "return-to-tech", ...decision }, onError, snapshot.revision);
    if (ok) setNotice(request ? "Sign-off requested for " + decision.provider + "." : "Returned to Tech for configuration.");
    return ok;
  };
  const nextEvaluation = item && view === "repository" &&
    ["TEST READY", "TEST FAILED"].includes(catalogStatus(item));
  const waitingMessage = item && item.kind === "Guardrail" && actor.role === "User" && !item.imported &&
    !runningEvaluation && !pending && !isTerminalStatus(item.status)
    ? item.sourcePending || item.status === "DRAFT" ? "Waiting for Tech to configure this Guardrail."
      : nextEvaluation ? "Waiting for Tech to evaluate this revision."
      : item.status === "SIGNOFF REQUESTED" ? hasCurrentEvidence(item) ? "Waiting for the Control Unit Approver to review this revision." : ""
      : item.status === "SIGNED OFF" ? needsValidation(item) ? "Waiting for Tech to evaluate this revision again before a new sign-off." : "Signed off. Waiting for Tech to deploy this revision." : ""
    : "";
  const reviewingSignoff = can(item, "reject");
  const deployStep = item && !item.imported && actor.role === "IT Admin" && item.status === "SIGNED OFF";
  const deploying = deployStep && job?.status === "pending";
  const deployBlocked = !can(item, "deploy");
  // Keep the next action beside the current revision, above the stepper.
  const itemActions = item && !item.imported && !isTerminalStatus(item.status) ? <div className="nm-lifecycle-actions flex flex-wrap items-center gap-2">
    {actor.role === "User" && !runningEvaluation && (!pending || canCorrect) && ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status) && <Button variant="outline" disabled={busy} onClick={() => setForm("edit")}>Edit requirements</Button>}
    {actor.role === "User" && !pending && item.status === "DEPLOYED" && <Button disabled={busy} onClick={() => setForm("revise")}>Create revision</Button>}
    {archiveAction(item)}
    <div className="ml-auto flex flex-wrap items-center gap-2">
      {(hasResults || canReview) && (!reviewingSignoff || !hasCurrentEvidence(item)) && <ViewResults key={item.id} item={item} candidates={candidates} jobs={recordJobs} unsupported={unsupported}
        onReview={canReview ? reviewProvider : undefined} busy={busy} />}
      {evaluationPanel && <Button variant={nextEvaluation && !can(item, "implement") ? "default" : "outline"} aria-haspopup="dialog" disabled={busy || !!pending || !!runningEvaluation}
        onClick={openEvaluation}>
        {nextEvaluation && evaluationLabel === "Evaluate" ? "Go Evaluate" : evaluationLabel}
      </Button>}
      {canRequestSignoff && item.kind === "Profile" && <Button disabled={busy} onClick={() => void action("request")}>Request sign-off</Button>}
      {!runningEvaluation && can(item, "implement") && <Button disabled={busy} aria-haspopup="dialog"
        onClick={() => { setSavedConfiguration(""); setConfiguration({ item, base: snapshot }); }}>Configure</Button>}
      {reviewingSignoff && <SignoffReview key={JSON.stringify([item.id, item.version, binding?.validatedRunId])}
        item={item} busy={busy} canApprove={can(item, "approve")} runId={hasCurrentEvidence(item) ? binding?.validatedRunId : undefined}
        onDecide={async (decision, reason, onError) => {
          const ok = await execute({ type: "action", action: decision, id: item.id, ...(decision === "reject" && { reason }) }, onError, snapshot.revision);
          if (ok) setNotice(decision === "approve" ? "Signed off. Tech can now deploy the revision." : "Revision returned for changes.");
          return ok;
        }} />}
      {deployStep && <Button disabled={busy || deployBlocked} aria-describedby="deployment-guidance"
        onClick={() => void execute({ type: "action", action: "deploy", id: item.id }, undefined, snapshot.revision)}>
        {deploying ? "Deploying…" : "Deploy"}
      </Button>}
    </div>
  </div> : null;
  function taskFor(entry: Entity) {
    if (entry.imported || isTerminalStatus(entry.status)) return "";
    if (actor.role === "User Admin") return can(entry, "reject") ? "Review" : "";
    if (actor.role !== "IT Admin") return "";
    if (isEvaluating(entry)) return "In progress";
    if (can(entry, "implement")) return "Configure";
    const job = snapshot!.jobs[entry.id];
    if (job?.status === "pending" || job?.inflight) return "In progress";
    if (job?.status === "uncertain") return "Review operation";
    if (can(entry, "evaluate")) return evaluationAction(entry);
    if (job?.status === "failed") return "Review operation";
    if (can(entry, "deploy")) return "Deploy";
    return "";
  }
  const backendStatusFor = (entry: Entity) => {
    const operation = snapshot.jobs[entry.id];
    const observed = observations[entry.id]?.status;
    const needsReview = (observed && !["available", "local_only"].includes(observed)) ||
      (!entry.imported && ["SIGNOFF REQUESTED", "SIGNED OFF"].includes(entry.status) && !hasCurrentEvidence(entry));
    if (operation?.status !== "failed" && operation?.status !== "uncertain" && !operation?.inflight && !needsReview) return null;
    return <small className="nm-record-attention">Needs review</small>;
  };
  const jobNeedsAttention = !!job && (runningEvaluation || job.status === "failed" || job.status === "uncertain" || job.inflight);
  return <NmgrShell kind={kind} view={view} owner={actor.role} identity={actor.name} controlUnit={actor.unit} busy={busy} allowRoleSwitch={demoRoles} onOwner={value => { const nextRole = value as Role; if (nextRole !== actor.role) navigate("Guardrail", "repository"); onRole?.(nextRole); }} onNavigate={(kind, view) => { setFilters(emptyFilters); navigate(kind, view); }}
    title={pageTitle} description="" actions={<div className="nm-actions">
      {onConfigure && (demoRoles || actor.role === "IT Admin") && <Button variant="outline" disabled={busy} onClick={onConfigure}>Connections</Button>}
      {collectionActions}
      <Button variant="outline" disabled={busy} onClick={() => void refreshBackend()}>{querying ? "Querying backends…" : "Refresh backend status"}</Button>
    </div>}>
    {archiveDialog}
    {evaluationOpen && evaluationPanel && item && <EvaluationSheet item={item} onClose={() => setEvaluationOpen(false)}>
      {error && <p className="mb-4 text-red-700" role="alert">{error}</p>}
      {unsupported && <p className="nm-muted mb-4 text-sm"><strong>{unsupported.provider} · Not supported</strong> — {unsupported.reason}</p>}
      <fieldset disabled={!!(busy || pending || runningEvaluation)}>
        <IndependentEvaluation key={`${item.id}@${item.version}:${item.configurationRevision}:${connectionRevision ?? ""}`}
          guardrail={item.id} version={item.version} roleHeader={demoRoles ? role : undefined} connectionRevision={connectionRevision}
          actionLabel={evaluationLabel} evaluationMock={evaluationMock} direction={evaluationDirection(item, state, snapshot.bindings)}
          onEvaluate={async (dataset, evaluation) => {
            if (await execute({ type: "evaluate", id: item.id, dataset, evaluation }, undefined, snapshot.revision)) {
              setEvaluationOpen(false);
              setNotice(`${item.kind} evaluation submitted.`);
            }
          }} />
      </fieldset>
    </EvaluationSheet>}
    {purge && <PurgeDialog review={purge} busy={busy} onDismiss={() => setPurge(null)} onConfirm={async onError => {
      const upstream = purge.items.some(row => row.cleanup && (row.cleanup.nemo > 0 || row.cleanup.f5 > 0));
      if (await execute({ type: "purge", ids: purge.items.map(row => row.id), ...(upstream && { deleteUpstream: true }) }, onError, purge.revision)) {
        navigate(kind, "repository", "", true);
        setNotice(purge.items.some(row => row.cleanup?.unverified)
          ? "Backups deleted. Upstream resources without a verified creation record were retained."
          : upstream ? "Backups and verified upstream resources removed." : "Backups deleted permanently.");
      }
    }} />}
    {snapshot.sourceErrors?.F5 && <p role="alert" className="nm-callout nm-connection-error mb-4">F5 unavailable: [{snapshot.sourceErrors.F5.code}] {snapshot.sourceErrors.F5.message} Reference: {snapshot.sourceErrors.F5.requestId}. NeMo remains available.</p>}
    {f5ImportError && <ImportAlert provider="F5" detail={f5ImportError} />}
    {f5Error && <p role="alert" className="nm-callout nm-connection-error mb-4">{f5Error}</p>}
    {importError && <ImportAlert provider="NeMo" detail={importError} />}
    {pollError && <p role="alert" className="nm-callout nm-connection-error mb-4">{pollError}</p>}
    {error && !createGuardrail && !evaluationOpen && <p role="alert" className="nm-callout nm-connection-error mb-4">{error}</p>}{notice && <p role="status" className="nm-callout mb-4">{notice}</p>}
    {view === "dashboard" || view === "operations" ? <LiveDashboard key={JSON.stringify([actor.id, actor.role, actor.unit])} state={state} bindings={snapshot.bindings} actor={actor} headers={requestHeaders} refresh={dashboardRefresh} onCreate={openGuardrailCreate} onOpen={openRecord} />
    : view === "audit" || view === "logs" ? <section className="nm-card"><div className="nm-card-head"><h3>Operation History</h3><span>{state.audit.length} recorded actions</span></div><p className="nm-muted nm-padding">Marketplace configuration history. Runtime traffic traces are not connected (0).</p><div className="nm-scroll"><table><thead><tr><th>Time</th><th>Record</th><th>Actor</th><th>Action</th></tr></thead><tbody>{state.audit.map(a => <tr key={a.id}><td>{new Date(a.time).toLocaleString()}</td><td>{a.entity}</td><td>{a.actor}</td><td>{a.action}</td></tr>)}</tbody></table></div>{!state.audit.length && <p className="nm-empty">No recorded actions.</p>}</section>
    : form ? <LiveForm key={`${form}:${selected}`} kind={kind} initial={form === "create" ? undefined : item} state={state} bindings={snapshot.bindings} sources={snapshot.sources ?? ["NeMo"]} mode={form} controlUnit={actor.unit} approvers={snapshot.approvers ?? ["Control Unit Approver"]} busy={busy} onCancel={() => setForm(null)} onSave={async (draft, intent) => {
      const saved = await execute({ type: form === "copy" ? "create" : form, draft });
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
    : kind === "Profile" && view === "tests" && actor.role === "IT Admin" ? <ProfileEvaluationWorkbench needsValidation={!!item && needsValidation(item)} items={rows.filter(entry => !entry.imported)} state={state} selectedId={evaluationOpen && evaluationPanel ? "" : selected} busy={busy || !!runningEvaluation} job={job}
      onOpenEvaluation={openEvaluation} canEvaluate={evaluationPanel} evaluationJobs={recordJobs}
      onSelect={id => id ? setSelected(id) : navigate("Profile", "repository")} onOpenGuardrail={id => { const target = state.entities.find(entry => entry.id === id); if (target) openRecord(target); }}
      onReconcile={async target => !!await execute({ type: "reconcile", id: target.id })} />
    : kind === "Guardrail" && view === "tests" && actor.role === "IT Admin" && !item ? <GuardrailEvaluationList items={rows} onOpen={setSelected} />
    : kind === "Profile" && view === "repository" && item && !item.imported && !isTerminalStatus(item.status) && actor.role === "User" ? <ProfileDetail referenceLabel={referenceLabel} needsValidation={item.evaluationCurrent === false} key={`${item.id}:${item.version}`} item={item} state={state} role={actor.role} busy={busy} job={job}
      onBack={() => setSelected("")} onEdit={() => setForm("edit")} onRevise={() => setForm("revise")} onOpenGuardrail={id => { const target = state.entities.find(entry => entry.id === id); if (target) openRecord(target); }}
      archiveAction={archiveAction(item)}
      evaluationJobs={recordJobs}
      onRequestEvaluation={!can(item, "request-evaluation") ? undefined : async () => { const ok = !!await action("request-evaluation"); if (ok) setNotice("Changes saved successfully. Profile sent to Tech for evaluation."); return ok; }}
      onRequestSignoff={!canRequestSignoff ? undefined : async () => { const ok = !!await action("request"); if (ok) setNotice("Sign-off requested."); return ok; }} />
    : item ? <div className="space-y-3"><Button variant="ghost" onClick={() => view === "tests" ? navigate(kind, "repository") : setSelected("")}><ArrowLeft size={16} />Back to list</Button>
      {view === "tests" && item.kind === "Guardrail" && !item.imported && <EvaluationRecords key={item.id} item={item} jobs={recordJobs} onReview={setReviewRunId} />}
      <section className="nm-card nm-padding nm-full-detail nm-live-panel">
        <div className="nm-detail-head">
          <div><h2>{item.name}</h2>
            <p className="nm-muted">{!item.sourcePending && <>{sourceLabel(item)} · </>}{item.imported ? "External resource" : `Revision ${item.version}`}</p>
            <p className="nm-detail-id">ID · {item.id}</p>
          </div>
          {!runningEvaluation && item.imported?.available !== false && statusBadge(item)}
        </div>
        {itemActions}
        {isTerminalStatus(item.status) ? <div className="nm-callout flex flex-wrap items-center gap-3">
          <span className="mr-auto">{item.cleanup?.busy ? "Cleanup in progress"
            : item.cleanup?.partial ? "Some upstream resources were already removed. Restoring recovers the draft only."
            : "In Trash · Remote resources are unchanged until permanent deletion."}</span>
          {item.canManageTrash && !item.imported && <>
            <Button disabled={busy} onClick={async () => {
              if (await execute({ type: "restore", id: item.id }, undefined, snapshot.revision)) {
                openRecord(item);
                setNotice(item.name + " restored as a new draft.");
              }
            }}>Restore as draft</Button>
            <Button variant="outline" disabled={busy} onClick={() => reviewPurge([item])}>Delete permanently</Button>
          </>}
        </div>
          : item.imported ? item.imported.available && <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <p className="nm-muted">Managed in {item.provider ?? "NeMo"}. Changes here require a separate draft and approval.</p>
              {actor.role === "User" && <Button variant="outline" disabled={busy} onClick={() => setForm("copy")}>Create managed draft</Button>}
            </div>
          : <div className="nm-live-workflow">
              <WorkflowSteps item={item} releaseProfile evaluating={!!runningEvaluation}
                evaluationProvider={recordJobs.length === 1 ? recordJobs[0]?.provider : undefined} />
              {(!runningEvaluation || recordJobs.some(task => task.status !== "pending" || task.message)) &&
                <CandidateProgress jobs={recordJobs} />}
            </div>}
        {!item.imported && item.status === "SIGNOFF REQUESTED" && !hasCurrentEvidence(item) && <p className="nm-callout">
          The previous report is no longer valid for sign-off. {reviewingSignoff
            ? "Reject this request so Tech can evaluate it again." : "Waiting for the approver to return this request."}
        </p>}
        {deployStep && <p id="deployment-guidance" role="status" className="nm-workflow-notice">
          {item.runs.some(run => run.id === binding?.validatedRunId && run.snapshot?.evaluationMode === "mock") &&
            <strong>Mock Evaluation · Simulated results. </strong>}
          {deploying ? `Deploying revision ${item.version} to ${item.provider ?? "NeMo"}. Keep this page open until deployment finishes.`
            : pending || (job?.status === "failed" && hasCurrentEvidence(item)) ? (job?.canResume ?? job?.actor === actor.id)
              ? "Review the previous operation below and reconcile it before deploying."
              : "The Tech account that started the previous operation must reconcile it before deployment."
            : can(item, "implement") ? "The signed configuration is missing. Configure and evaluate the Guardrail again, then request a new sign-off."
            : !hasCurrentEvidence(item) ? "This approval cannot be verified for the current configuration. Evaluate again, then request a new sign-off before deploying."
            : deployBlocked ? "A Tech account with write access is required for deployment."
            : `Deploy revision ${item.version} to ${item.provider ?? "NeMo"}.`}
        </p>}
        {needsValidation(item) && actor.role !== "User" && !deployStep && !runningEvaluation &&
          <p className="nm-callout">Tech must evaluate this revision again using the current settings before sign-off.</p>}
        {item.status === "DRAFT" && item.runs?.find(run => run.version === item.version && run.selectionFailure)?.selectionFailure &&
          <p className="nm-callout">No suitable provider · {item.runs.find(run => run.version === item.version && run.selectionFailure)?.selectionFailure}</p>}
        {canReview && <p className="nm-muted">{runningEvaluation
          ? "You can select a completed provider now or wait for the remaining results."
          : candidates.length > 1 ? "Review the results and select a provider for sign-off."
          : "Review the results to request sign-off or return this revision to Tech."}</p>}
        {actor.role === "IT Admin" && !item.imported && item.status === "TEST PASSED" && !runningEvaluation && hasCurrentEvidence(item) &&
          <p className="nm-muted">Evaluation complete. The request owner can review the results and request sign-off.</p>}
        {waitingMessage && <p role="status" className="nm-workflow-notice"><Clock3 size={18} aria-hidden />{waitingMessage}</p>}
        {item.imported ? <ImportedInfo item={item} state={state} onOpen={openRecord} /> : item.kind === "Guardrail" ? <GuardrailInfo item={item} showConfiguration={!item.sourcePending} state={state} policyJson={item.provider !== "F5" && item.config?.scannerType === "custom"} onProfile={id => { const profile = state.entities.find(e => e.id === id); if (profile) openRecord(profile); }} /> : <div className="nm-info"><section><h3>Use Case</h3><p className="nm-info-description">{item.description}</p></section><section><h3>Ownership &amp; scope</h3><dl className="nm-info-facts">{[["Control Unit", item.unit], ["Location", locationLabel(item.location)], ...attributeFacts(item.attributes), ["Custodian", item.custodian], ["Deployed revision", item.deployed === null ? "-" : `v${item.deployed}`]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></section></div>}
      {item.imported?.f5 && <F5CatalogDetails item={item} state={state} bindings={snapshot.bindings} onOpen={openRecord} />}
      {item.kind === "Profile" && !item.imported?.f5 && <section><h3>{item.imported ? "NeMo Policy bindings (draft)" : "Guardrails in this Profile"}</h3><ul className="nm-live-refs">{item.imported ? item.imported.policyBindings.map((ref, index) => {
        const target = state.entities.find(e => e.kind === "Guardrail" && Object.entries(snapshot.bindings).some(([key, b]) => key.startsWith(`${e.id}@`) && b.policyId === ref.policyId));
        return <li key={`${ref.policyId}:${index}`}>{target ? <button className="nm-link" onClick={() => openRecord(target)}>{target.name}</button> : <span>{ref.policyId} · Not available in this workspace</span>}<small>{ref.policyId} · Version {ref.policyVersion}</small></li>;
      }) : item.refs.map(id => <li key={id}><button className="nm-link" onClick={() => { const target = state.entities.find(e => e.id === id); if (target) openRecord(target); }}>{state.entities.find(e => e.id === id)?.name ?? id}</button><small>{referenceLabel(id)}</small></li>)}</ul></section>}
      {!isTerminalStatus(item.status) && jobNeedsAttention && job && <div className="nm-callout" role="status"><p>{runningEvaluation ? "Evaluation running" : <>{item.provider ?? "NeMo"} operation: {job.phase} · {job.inflight ? "outcome pending verification" : job.status}</>}</p>{job.message && <p className="nm-connection-error">{job.message}</p>}{!(job.status === "failed" && needsValidation(item)) && !job.canCorrect && (job.canResume ?? job.actor === actor.id) && (job.status === "uncertain" || job.status === "failed" || job.inflight) && <div className="space-y-2">{(item.provider === "F5" && job.phase.endsWith("-create") || job.phase === "sync-profile-save" && !binding?.guardrailId) && <label>Remote resource ID<Input value={remoteId} onChange={event => setRemoteId(event.target.value)} placeholder="Exact resource ID from the source backend" /></label>}<Button disabled={busy} onClick={() => void execute({ type: "reconcile", id: item.id, ...(remoteId.trim() ? { remoteId: remoteId.trim() } : {}) })}>Reconcile with {item.provider ?? "NeMo"}</Button></div>}</div>}
      {!item.sourcePending && (item.imported || binding || deployedProject || job || item.provider !== "F5") && <details key={item.id} className="nm-backend-details">
        <summary>Backend details</summary>
        <div className="nm-backend-details-body">
          {upstreamStrip}
          <BackendObservation value={observations[item.id]} />
          {item.imported ? <ImportedStatus item={item} /> : item.provider !== "F5" && <DraftSyncStatus job={job} binding={binding} />}
          <BackendBinding item={item} binding={binding} deployedProject={deployedProject} />
          {job && !jobNeedsAttention && <div className="nm-callout"><p>{item.provider ?? "NeMo"} operation: {job.phase} · {job.status}</p>{job.traceId && <p>Operation reference: {job.traceId}</p>}</div>}
        </div>
      </details>}
    </section>
      {reviewRunId && <RunResultsDialog item={item} runId={reviewRunId} onClose={() => setReviewRunId("")} />}
</div>
    : <LiveRecordList key={`${kind}:${view}:${trash}`} items={rows} kind={kind} view={view} role={actor.role}
      filters={trash ? { ...filters, scope: "trash" } : filters} onFilters={setFilters}
      onPurge={trash && !busy ? row => reviewPurge([row]) : undefined}
      onPurgeBatch={trash && !busy ? reviewPurge : undefined}
      onOpen={setSelected} onCreate={() => kind === "Guardrail" ? openGuardrailCreate() : setForm("create")}
      renderStatus={statusBadge} renderBackend={backendStatusFor} taskFor={taskFor} />}
    {configuration && <LiveConfigurationSheet item={configuration.item} sources={snapshot.sources ?? ["NeMo"]}
      busy={busy} stale={staleConfiguration} onClose={() => setConfiguration(null)}
      rejection={canCorrectDraft(configurationJob) ? configurationJob?.message || "Check your scanner settings." : undefined}
      onSave={async (config, onError) => {
        const id = configuration.item.id;
        const ok = await execute({ type: "action", action: "implement", id, config }, onError, configuration.base.revision);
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

function BackendBinding({ item, binding, deployedProject }: {
  item: Entity; binding: NmgrBinding | undefined; deployedProject: string | undefined;
}) {
  const isProject = item.kind === "Profile" && item.provider === "F5";
  const f5 = binding?.f5;
  // Promotion keeps the original evaluationProjectId for traceability.
  // Only a different, unpublished revision can have a separate candidate.
  const candidate = isProject && !item.imported && item.version !== item.deployed && !binding?.released &&
    f5?.projectPurpose !== "EXTERNAL" && f5?.projectPurpose !== "DEPLOYMENT"
    ? f5?.evaluationProjectId ?? f5?.projectId : undefined;
  const resource = !item.imported && !isProject ? f5?.scannerId ?? f5?.packageId ?? binding?.policyId ?? binding?.guardrailId : undefined;
  const published = !isProject && (binding?.publishedVersion ?? binding?.version);
  const approved = Object.values(binding?.publishedRefs ?? {}).map(ref => `${ref.policyId}@${ref.policyVersion}`).join(", ");
  if (!deployedProject && !candidate && !resource && !published && !approved) return null;
  return <div className="nm-callout">
    {deployedProject && <p>Deployed project · v{item.deployed} · {deployedProject}</p>}
    {candidate && candidate !== deployedProject && <p>Evaluation project · v{item.version} · {candidate}</p>}
    {resource && <p>{item.provider ?? "NeMo"} resource: {resource}</p>}
    {resource && f5?.versionId && <p>Evaluated version: {f5.versionId}</p>}
    {published && <p>Published version: {published}</p>}
    {approved && <p>Approved policy versions: {approved}</p>}
    {binding?.released && !item.imported && <p>Configuration saved in {item.provider ?? "NeMo"}. Application traffic integration is configured separately.</p>}
  </div>;
}

function ImportedInfo({ item, state, onOpen }: { item: Entity; state: State; onOpen: (item: Entity) => void }) {
  const profiles = profilesUsingGuardrail(state, item.id);
  return <div className="nm-info"><section><h3>Description</h3><p className="nm-info-description">{item.description}</p></section><section><h3>Source information</h3><dl className="nm-info-facts">{[[`${item.provider ?? "NeMo"} resource ID`, item.imported?.remoteId], ["Workspace control unit", item.unit], ["Custodian", item.custodian], ["Location", locationLabel(item.location)], ...attributeFacts(item.attributes), ["Last imported", item.imported?.checkedAt ? new Date(item.imported.checkedAt).toLocaleString() : "—"]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></section>{item.kind === "Guardrail" && !item.imported?.f5?.package && <section><h3>Used by Profiles</h3>{profiles.length ? profiles.map(profile => <button className="nm-link block" key={profile.id} onClick={() => onOpen(profile)}>{profile.name}</button>) : <p className="nm-muted">No deployed Profile references this Guardrail.</p>}</section>}</div>;
}

function ImportedStatus({ item }: { item: Entity }) {
  return <div className="nm-live-draft-sync">
    {item.imported?.available ? <p>Imported from {item.provider ?? "NeMo"}</p> : <>
      <span className="nm-badge warning">Missing from source</span>
      <p>The last complete {item.provider ?? "NeMo"} import did not include this resource. Refresh to check again.</p>
    </>}
    {item.kind === "Profile" && item.provider === "F5" && <>
      {item.imported?.f5?.deploymentStatus && <p>F5 deployment status · {item.imported.f5.deploymentStatus}</p>}
      <p>Deployed reflects configuration only. Application traffic protection is unverified.</p>
    </>}
    <small>{item.provider ?? "NeMo"} resource: {item.imported?.remoteId}</small></div>;
}

function LiveStatus({ item }: { item: Entity }) {
  const status = catalogStatus(item);
  const tone = ["DEPLOYED", "SIGNED OFF", "TEST PASSED"].includes(status) ? "good" : status === "TEST FAILED" ? "bad" : status === "SIGNOFF REQUESTED" ? "warning" : "";
  return <span className={`nm-badge ${tone}`}>{workspaceStatusLabel(status)}</span>;
}

function BackendObservation({ value }: { value?: ResourceObservation | undefined }) {
  if (!value) return null;
  return <div className="nm-live-observation"><p className="nm-connection-error">{value.message}</p>{value.remoteVersion && <small>Remote version: {value.remoteVersion}</small>}<small className="block">Checked: {new Date(value.checkedAt).toLocaleString()}</small></div>;
}


function DraftSyncStatus({ job, binding }: { job?: NmgrJob | undefined; binding?: NmgrBinding | undefined }) {
  const status = job?.purpose === "draft-sync" ? job.inflight ? "outcome needs verification" : job.status === "done" ? "synchronized" : job.status === "uncertain" ? "outcome needs verification" : job.status === "failed" ? job.canCorrect ? "rejected; correct the draft or reconcile" : "failed; reconcile required" : "pending" : binding?.draftSyncedAt ? "synchronized" : "not synchronized";
  return <div className="nm-live-draft-sync"><p>NeMo draft sync: {status}</p>{binding?.draftSyncedAt && <small>Confirmed: {new Date(binding.draftSyncedAt).toLocaleString()}</small>}</div>;
}
