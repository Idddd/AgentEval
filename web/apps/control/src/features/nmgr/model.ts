import { canonicalLocation } from "./locations";
import { configError, type UnifiedConfig } from "../business-demo/evaluation";
import { defaultNmgrDemo } from "./mock-data";
import type { Entity as OperatingProfile } from "../business-demo/model";
export const controlUnits: [string, ...string[]] = ["ISS", "RMG", "LCS", "Line 1.5", "Line 2"];

export type Kind = "Guardrail" | "Profile";
export type Status =
  | "DRAFT"
  | "TEST READY"
  | "TEST FAILED"
  | "TEST PASSED"
  | "SIGNOFF REQUESTED"
  | "SIGNED OFF"
  | "DEPLOYED"
  | "CANCELED"
  | "DECOMMISSIONED";
export const terminalStatuses: Status[] = ["CANCELED", "DECOMMISSIONED"];
export const isTerminalStatus = (status: Status) => terminalStatuses.includes(status);
export type Role = "User" | "User Admin" | "IT Admin";
export const accounts: Role[] = ["User", "User Admin", "IT Admin"];
export function roleForOwner(owner: string): Role {
  return accounts.includes(owner as Role) ? (owner as Role) : "User";
}
export const canAuthor = (role: Role) => role === "User";
// NeMo checks the draft and frozen Profile again on release. Both internal
// runs remain in the API for audit, independently of the signed report.
export function evaluationRuns(item: Entity): Run[] {
  const runs = item.runs ?? [];
  if (item.kind !== "Profile") return runs;
  return runs.filter(run => run.report || run.datasetSource || run.evidence?.source !== "NeMo" ||
    !["NeMo profile-poll", "NeMo profile-version-poll"].includes(run.dataset));
}

export function visibleEvaluation(run: Run) {
  return !!run.report || !!run.snapshot || !incompleteEvidence(run);
}

// V3 stores a snapshot after the evaluator has completed and its receipts
// have been checked. A mismatch is reviewable. A failed legacy job is not.
export function completeCandidateReport(run: Run): boolean {
  const snapshot = run.snapshot;
  return snapshot?.evaluator === "Evaluate" && !!snapshot.candidateId && run.cases > 0 && snapshot.errors === 0 &&
    snapshot.matched + snapshot.mismatches === run.cases &&
    run.passed === (snapshot.mismatches === 0) && run.evidence?.results?.length === run.cases;
}

export function completeProfileReport(run: Run): boolean {
  return !!run.report && (run.snapshot?.evaluator === "Evaluate" ? completeCandidateReport(run) : run.passed);
}

export function currentProfileEvaluation(item: Entity, run = item.runs[0]): boolean {
  return item.kind === "Profile" && item.status === "TEST PASSED" &&
    !!run && run.id === item.runs[0]?.id && run.version === item.version &&
    run.configurationRevision === (item.configurationRevision ?? 0) &&
    run.tester === "IT Admin" && completeProfileReport(run);
}

export function incompleteEvidence(run: Run) {
  const results = run.evidence?.results;
  return !run.snapshot && (!results?.length || results.length !== run.cases ||
    results.some(row => !row.expectedDecision || !row.actualDecision));
}

export type EvaluationCase = {
  input?: string;
  status?: "PASS" | "FAIL" | "ERROR";
  benchmark_id?: string | null | undefined;
  dataset_id?: string | null | undefined;
  dataset_version?: number | null | undefined;
  scorer_id?: string | null | undefined;
  scorer_version?: number | null | undefined;
  httpStatus?: number | null | undefined;
  classifications?: { expected?: string | null | undefined; predicted?: string | null | undefined }[];
  caseId: string;
  passed: boolean;
  actualDecision?: string | undefined;
  expectedDecision?: string | undefined;
  reason?: string | undefined;
  policyId?: string | undefined;
  name?: string | undefined;
  phase?: string | undefined;
  latencyMs?: number | undefined;
  matchedRuleIds?: string[] | undefined;
  guardrailResults?: Array<{ guardrailId: string; outcome: string; passed?: boolean | undefined }> | undefined;
};
export type ProfileEvaluationMetrics = {
  accuracy: number | null;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  falsePositiveRate: number | null;
  p95LatencyMs: number | null;
};
export type ProfileGuardrailResult = {
  guardrailId: string;
  name: string;
  total: number;
  passed: number;
  failed: number;
  errors: number;
};
export type ProfileEvaluationInteraction = {
  multipleMatches: number;
  conflictingActions: number;
  coverageGaps: number;
  falsePositives: number;
};
export type ProfileEvaluationReport = {
  metrics: ProfileEvaluationMetrics;
  guardrailBreakdown: ProfileGuardrailResult[];
  interaction: ProfileEvaluationInteraction;
};
export type Run = {
  scores?: ReturnType<typeof import("../../../marketplace-server/benchmark-scores").benchmarkScores>;
  providerScores?: Partial<Record<"NeMo" | "F5", NonNullable<Run["scores"]>["overall"]>>;
  selectedProvider?: "NeMo" | "F5";
  selectionFailure?: string;
  snapshot?: import("../../../marketplace-server/evaluation-snapshot").ReportSnapshot;
  evidence?: {
    source: "NeMo" | "F5" | "Evaluate";
    status: string;
    results: EvaluationCase[];
    failureReason: string | null;
  };
  report?: ProfileEvaluationReport;
  datasetSource?: "acceptance-suite" | "custom";
  tester?: Role;
  configurationRevision?: number;
  id: string;
  version: number;
  base: number | null;
  dataset: string;
  passed: boolean;
  start: string;
  end: string;
  cases: number;
};
export type F5CatalogInfo = {
  modifiedAt?: string;
  currentVersionId?: string;
  direction?: string;
  versions: Array<{ id: string; name: string; published: boolean; description?: string | undefined; createdAt?: string | undefined; direction?: string | undefined }>;
  deploymentStatus?: string;
  scannerBindings: Array<{ id: string; version?: string | undefined; direction?: string | undefined; enabled?: boolean | undefined; blocking?: boolean | undefined; mode?: string | undefined; force?: boolean | undefined }>;
  packageBindings: Array<{ id: string; version?: string | undefined; enabled?: boolean | undefined }>;
  packageId?: string | null | undefined;
  configType?: string | undefined;
  package?: F5GuardrailPackage | undefined;
};
export type F5GuardrailPackageMember = {
  id: string;
  name: string;
  description?: string | undefined;
  direction?: string | undefined;
  type?: string | undefined;
  version?: string | undefined;
};
export type F5GuardrailPackage = {
  scannerIds: string[];
  scannerCounts?: Record<string, number> | undefined;
  direction?: string | undefined;
  sourceType?: string | undefined;
  vendored?: boolean | string[] | undefined;
  members: F5GuardrailPackageMember[];
};
export type Entity = {
  imported?: { remoteId: string; available: boolean; publishedVersion?: string; bindable?: boolean; checkedAt: string; f5?: F5CatalogInfo; policyBindings: Array<{ policyId: string; policyVersion: string; enabledRuleIds: string[]; enabledRails: string[] }> };
  sourcePending?: boolean;
  evaluationProviders?: ("NeMo" | "F5")[];
  canDeleteDraft?: boolean;
  canManageTrash?: boolean;
  cleanup?: { nemo: number; f5: number; unverified: boolean; partial: boolean; busy: boolean };
  sourceInstanceId?: string;
  provider?: "NeMo" | "F5";
  runtime?: NonNullable<OperatingProfile["runtime"]>;
  configurationRevision?: number;
  id: string;
  kind: Kind;
  name: string;
  description: string;
  unit: string;
  location: string;
  custodian: string;
  approver: string;
  mandatory: boolean;
  status: Status;
  effectiveStatus?: Status;
  version: number;
  deployed: number | null;
  deployedAt?: string;
  updated: string;
  policies: string[];
  refs: string[];
  upgradeRefs?: string[] | undefined;
  deployedRefs: string[];
  attributes: { bu: string; agent: string; data: string };
  runs: Run[];
  mode: "Normal" | "Pass all" | "Block all";
  threshold: number;
  thresholdMetric?: "Block Rate" | "Pass Rate" | "Error Rate" | undefined;
  thresholdWindow?: number | undefined;
  signedBy?: string;
  config?: UnifiedConfig;
  revisions?: Record<number, Revision>;
};
export type Revision = Pick<
  Entity,
  | "name"
  | "description"
  | "policies"
  | "refs"
  | "upgradeRefs"
  | "unit"
  | "location"
  | "mandatory"
  | "attributes"
  | "config"
  | "provider"
> & { threshold?: number; thresholdMetric?: Entity["thresholdMetric"]; thresholdWindow?: number | undefined };
export function profilesUsingGuardrail(state: State, id: string) {
  return state.entities.filter(profile => profile.kind === "Profile" && !isTerminalStatus(profile.status) &&
    ((profile.imported?.available && profile.refs.includes(id)) || (profile.deployed !== null && profile.deployedRefs.includes(id))));
}
/** Draft references and the currently deployed revision can both block retirement. */
export function retirementBlockers(state: State, id: string) {
  return state.entities.filter(profile => profile.kind === "Profile" && !isTerminalStatus(profile.status) &&
    (profile.refs.includes(id) || ((profile.imported?.available && profile.refs.includes(id)) || (profile.deployed !== null && profile.deployedRefs.includes(id)))));
}

export function retirementWait(job?: { status: string; inflight?: boolean }) {
  if (job?.inflight || job?.status === "uncertain") return "Verify the backend outcome before archiving this record.";
  if (job?.status === "pending") return "Wait for the pending backend operation to finish.";
  return "";
}
export const providerFilterValue = (item: Entity) => item.sourcePending ? "pending" : item.provider ?? "NeMo";
export const sourceLabel = (item: Entity) => item.sourcePending ? "Pending Tech selection" : item.evaluationProviders?.join(" / ") ?? item.provider ?? "NeMo";
export type CatalogType =
  | "nemo-policy"
  | "nemo-guardrail"
  | "f5-custom-guardrail"
  | "f5-guardrail-package"
  | "f5-profile"
  | "f5-package-member";
export function catalogType(item: Entity): CatalogType {
  const provider = item.provider ?? "NeMo";
  if (item.kind === "Profile") return provider === "F5" ? "f5-profile" : "nemo-guardrail";
  if (provider !== "F5") return "nemo-policy";
  if (item.imported?.f5?.package) return "f5-guardrail-package";
  if (item.imported?.f5?.packageId) return "f5-package-member";
  return "f5-custom-guardrail";
}
export function catalogTypeLabel(item: Entity): string {
  return catalogTypeName(catalogType(item));
}
export function catalogTypeName(type: CatalogType): string {
  switch (type) {
    case "nemo-policy": return "Policy";
    case "nemo-guardrail": return "Guardrail";
    case "f5-custom-guardrail": return "Custom Guardrail";
    case "f5-guardrail-package": return "Guardrail Package";
    case "f5-profile": return "Profile";
    case "f5-package-member": return "Default Guardrail";
  }
}
export function isGuardrailCatalogEntry(item: Entity) {
  return item.kind === "Guardrail" && catalogType(item) !== "f5-guardrail-package";
}
export function deployedEntity(item: Entity): Entity {
  const saved =
    item.deployed === null ? undefined : item.revisions?.[item.deployed];
  return saved ? { ...item, ...saved, ...(item.kind === "Guardrail" ? { provider: saved.provider ?? "NeMo" } : {}), thresholdMetric: saved.thresholdMetric, thresholdWindow: saved.thresholdWindow } : item;
}
export type Audit = {
  id: string;
  time: string;
  entity: string;
  action: string;
  actor: string;
};
export type State = { entities: Entity[]; audit: Audit[] };
export type Action =
  | "request-evaluation"
  | "implement"
  | "test-pass"
  | "test-fail"
  | "request"
  | "approve"
  | "reject"
  | "deploy"
  | "revise"
  | "cancel"
  | "decommission"
  | "Normal"
  | "Pass all"
  | "Block all";
export const roles = accounts;
export const actor = (role: Role) => role;
export function hasTechnicalPass(e: Entity): boolean {
  return e.runs.some(
    (r) =>
      r.version === e.version &&
      r.configurationRevision === (e.configurationRevision ?? 0) &&
      r.passed &&
      r.tester === "IT Admin",
  );
}
export function allowed(e: Entity, action: Action, role: Role): boolean {
  if (isTerminalStatus(e.status)) return false;
  switch (action) {
    case "implement":
      return (
        e.kind === "Guardrail" &&
        role === "IT Admin" &&
        ["DRAFT", "TEST FAILED"].includes(e.status)
      );
    case "request-evaluation":
      return (
        role === "User" &&
        e.kind === "Profile" &&
        e.status === "DRAFT" &&
        e.refs.length > 0
      );
    case "test-pass":
    case "test-fail":
      return (
        role === "IT Admin" &&
        (e.kind === "Guardrail"
          ? ["TEST READY", "TEST FAILED", "TEST PASSED"].includes(e.status)
          : e.kind === "Profile" &&
            ["TEST READY", "TEST FAILED"].includes(e.status))
      );
    case "request":
      return (
        role === "User" &&
        // The browser-only V2 demo keeps its original direct Profile sign-off
        // flow. The live V3 service enforces current complete evidence before it
        // calls this transition (the model is shared with that mock sandbox).
        ((e.kind === "Profile" && e.status === "DRAFT" && e.refs.length > 0) ||
        e.status === "TEST PASSED" &&
        e.runs[0]?.version === e.version &&
        e.runs[0]?.configurationRevision ===
          (e.configurationRevision ?? 0) &&
        e.runs[0]?.tester === "IT Admin" &&
        (e.kind === "Guardrail" || (e.runs[0].snapshot?.evaluator === "Evaluate"
          ? completeProfileReport(e.runs[0]) : hasTechnicalPass(e))))
      );
    case "approve":
    case "reject":
      return role === "User Admin" && e.status === "SIGNOFF REQUESTED";
    case "deploy":
      return (
        (e.kind === "Guardrail" || e.kind === "Profile") &&
        role === "IT Admin" &&
        e.status === "SIGNED OFF"
      );
    case "cancel":
      return (
        role === "User" &&
        !e.imported &&
        ["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED", "SIGNOFF REQUESTED"].includes(e.status)
      );
    case "decommission":
      return (
        role === "User Admin" &&
        (e.imported ? e.imported.available === false : ["SIGNED OFF", "DEPLOYED"].includes(e.status))
      );
    case "revise":
      return (
        role === "User" &&
        (e.status === "DEPLOYED" ||
          (e.kind === "Profile" && e.status === "SIGNED OFF"))
      );
    default:
      return (
        role === "User" &&
        e.kind === "Profile" &&
        e.deployed !== null &&
        e.mode !== action
      );
  }
}
export function transition(
  state: State,
  id: string,
  action: Action,
  role: Role,
  options: {
    dataset?: string;
    cases?: number;
    policies?: string[];
    refs?: string[];
    threshold?: number;
    reason?: string;
    actorName?: string;
    approver?: string;
    retireActiveRevision?: boolean;
    config?: UnifiedConfig;
    provider?: "NeMo" | "F5";
    deferRegexValidation?: boolean;
  } = {},
): State {
  const current = state.entities.find((e) => e.id === id);
  const retireActive = options.retireActiveRevision && action === "decommission" && role === "User Admin"
    && current && !current.imported && current.deployed !== null && !isTerminalStatus(current.status);
  if (!current || (!retireActive && !allowed(current, action, role)))
    throw new Error(
      "This action is not available for the current role or status.",
    );
  const e: Entity = { ...current, updated: new Date().toISOString() };
  if (action === "request-evaluation") {
    e.status = "TEST READY";
  }
  if (action === "implement") {
    if (e.kind === "Guardrail" && !options.policies?.length)
      throw new Error("Add at least one implemented policy.");
    if (e.kind === "Guardrail" && !options.config)
      throw new Error("Configure the Guardrail before evaluation.");
    if (e.kind === "Profile") {
      e.refs = options.refs ?? e.refs;
      e.threshold = options.threshold ?? e.threshold;
      addEntity(
        { ...state, entities: state.entities.filter((x) => x.id !== id) },
        e,
      );
    }
    if (e.kind === "Guardrail" && options.config) {
      // Workspace validates each candidate in its own engine. A JS syntax
      // check here could reject a valid F5 pattern before F5 sees it.
      const problem = configError(options.config, options.deferRegexValidation || (options.provider ?? e.provider) === "F5" ? "python" : "javascript");
      if (problem) throw new Error(problem);
      e.config = options.config;
    }
    if (e.kind === "Guardrail" && (options.provider || options.config)) {
      if (options.provider && !["NeMo", "F5"].includes(options.provider)) throw new Error("Select a valid Guardrail provider.");
      e.provider = options.provider ?? e.provider ?? "NeMo";
      e.sourcePending = false;
    }
    if (e.kind === "Guardrail") e.policies = options.policies!;
    e.configurationRevision = (e.configurationRevision ?? 0) + 1;
    e.status = "TEST READY";
  }
  if (action === "test-pass" || action === "test-fail") {
    if (!options.dataset || !options.cases)
      throw new Error("Select a dataset.");
    e.status = action === "test-pass" ? "TEST PASSED" : "TEST FAILED";
    e.runs = [
      {
        id: crypto.randomUUID(),
        tester: role,
        configurationRevision: e.configurationRevision ?? 0,
        version: e.version,
        base: e.deployed,
        dataset: options.dataset,
        cases: options.cases,
        passed: action === "test-pass",
        start: e.updated,
        end: e.updated,
      },
      ...e.runs,
    ];
  }
  if (action === "request") {
    e.status = "SIGNOFF REQUESTED";
    e.approver = options.approver?.trim() || e.approver;
  }
  if (action === "approve") {
    e.status = "SIGNED OFF";
    e.signedBy = options.actorName ?? actor(role);
    if (e.kind === "Profile") {
      // Profiles become effective on approval; deployed stores the active snapshot
      // for compatibility with the existing monitoring/version model.
      addEntity(
        { ...state, entities: state.entities.filter((x) => x.id !== id) },
        e,
      );
      e.deployed = e.version;
      e.deployedAt = e.updated;
      e.deployedRefs = [...e.refs];
    }
  }
  if (action === "reject") {
    if (!options.reason?.trim()) throw new Error("Enter a rejection reason.");
    e.status = e.kind === "Profile" ? "DRAFT" : "TEST READY";
    e.configurationRevision = (e.configurationRevision ?? 0) + 1;
    delete e.signedBy;
  }
  if (action === "revise") {
    e.revisions = { ...e.revisions, [e.version]: snapshot(e) };
    e.version++;
    e.status = "DRAFT";
    e.configurationRevision = (e.configurationRevision ?? 0) + 1;
    delete e.signedBy;
  }
  if (action === "deploy") {
    e.deployed = e.version;
    e.deployedAt = e.updated;
    e.status = "DEPLOYED";
  }
  if (action === "cancel") e.status = "CANCELED";
  if (action === "decommission") e.status = "DECOMMISSIONED";
  if (["Normal", "Pass all", "Block all"].includes(action))
    e.mode = action as Entity["mode"];
  return {
    entities: state.entities.map((x) => (x.id === id ? e : x)),
    audit: [
      {
        id: crypto.randomUUID(),
        time: e.updated,
        entity: id,
        actor: options.actorName ?? actor(role),
        action: options.reason ? `${action}: ${options.reason}` : action,
      },
      ...state.audit,
    ].slice(0, 500),
  };
}
function validateThreshold(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 100)
    throw new Error("Alert threshold must be between 0 and 100%.");
}
export function addEntity(state: State, e: Entity, role: Role = "User"): State {
  if (!canAuthor(role)) throw new Error("Only User can create requests.");
  if (e.kind === "Profile") {
    validateThreshold(e.threshold);
    if (e.thresholdMetric !== undefined && !["Block Rate", "Pass Rate", "Error Rate"].includes(e.thresholdMetric)) throw new Error("Select a valid Alert Metric.");
    if (e.thresholdWindow !== undefined && (!Number.isSafeInteger(e.thresholdWindow) || e.thresholdWindow < 1)) throw new Error("Alert Window must be a positive whole number of minutes.");
  }
  if (!e.name.trim() || !e.description.trim())
    throw new Error(
      e.kind === "Guardrail"
        ? "Guardrail name and control intent are required."
        : "Profile name and use case are required.",
    );
  if (!/^[a-z][a-z0-9-]{2,63}$/.test(e.id))
    throw new Error(
      "ID must be 3–64 lowercase letters, numbers or hyphens, starting with a letter.",
    );
  if (state.entities.some((x) => x.id === e.id))
    throw new Error("This ID has already been taken.");
  if (e.kind === "Profile" && new Set(e.refs).size !== e.refs.length)
    throw new Error("Select each Guardrail only once.");
  if (
    e.kind === "Profile" &&
    (!e.refs.length ||
      e.refs.some(
        (id) =>
          !state.entities.some(
            (g) => g.id === id && g.kind === "Guardrail" && (g.deployed !== null || (g.imported?.available && g.imported.bindable && g.imported.f5?.package)) && !isTerminalStatus(g.status),
          ),
      ))
  )
    throw new Error("Select at least one deployed Guardrail.");
  if (e.kind === "Profile") {
    const mandatory = state.entities
      .map(deployedEntity)
      .filter(
        (g) =>
          g.kind === "Guardrail" &&
          g.deployed !== null &&
          !isTerminalStatus(g.status) &&
          g.mandatory &&
          (canonicalLocation(g.location) === "ALL" ||
            canonicalLocation(e.location) === "ALL" ||
            canonicalLocation(g.location) === canonicalLocation(e.location)),
      );
    if (mandatory.some((g) => !e.refs.includes(g.id)))
      throw new Error(
        "Include all mandatory Guardrails for this jurisdiction.",
      );
  }
  return {
    entities: [e, ...state.entities],
    audit: [
      {
        id: crypto.randomUUID(),
        time: e.updated,
        entity: e.id,
        action: "created",
        actor: e.custodian,
      },
      ...state.audit,
    ],
  };
}
export function editEntity(state: State, item: Entity, role: Role): State {
  const current = state.entities.find((e) => e.id === item.id);
  if (
    !current ||
    !canAuthor(role) ||
    !["DRAFT", "TEST READY", "TEST FAILED", "TEST PASSED"].includes(
      current.status,
    )
  )
    throw new Error("Create a new revision before editing.");

  const validated = addEntity(
    { ...state, entities: state.entities.filter((e) => e.id !== item.id) },
    item,
  );
  const saved: Entity = {
    ...current,
    name: item.name,
    description: item.description,
    unit: item.unit,
    location: item.location,
    approver: item.approver,
    mandatory: item.mandatory,
    refs: item.refs,
    upgradeRefs: item.upgradeRefs,
    attributes: item.attributes,
    threshold: item.threshold,
    thresholdMetric: item.thresholdMetric,
    thresholdWindow: item.thresholdWindow,
    updated: item.updated,
    runs: current.runs,
    policies: current.policies,
    configurationRevision: (current.configurationRevision ?? 0) + 1,
    status: "DRAFT",
  };
  delete saved.signedBy;
  return {
    entities: state.entities.map((e) => (e.id === saved.id ? saved : e)),
    audit: [
      {
        ...validated.audit[0]!,
        action: "requirements updated; evaluation evidence invalidated",
      },
      ...state.audit,
    ],
  };
}
function snapshot(e: Entity): Revision {
  return {
    name: e.name,
    description: e.description,
    unit: e.unit,
    location: e.location,
    mandatory: e.mandatory,
    attributes: { ...e.attributes },
    threshold: e.threshold,
    thresholdMetric: e.thresholdMetric,
    thresholdWindow: e.thresholdWindow,
    policies: [...e.policies],
    refs: [...e.refs],
    ...(e.upgradeRefs?.length ? { upgradeRefs: [...e.upgradeRefs] } : {}),
    ...(e.config ? { config: { ...e.config } } : {}),
    ...(e.kind === "Guardrail" ? { provider: e.provider ?? "NeMo" } : {}),
  };
}
export function reviseEntity(
  state: State,
  item: Entity,
  role: Role,
  actorName?: string,
): State {
  const current = state.entities.find((e) => e.id === item.id);
  if (!current || !allowed(current, "revise", role))
    throw new Error("Only a deployed revision can be modified.");
  // Validate the whole form before creating a revision; cancelling never mutates state.
  addEntity(
    { ...state, entities: state.entities.filter((e) => e.id !== item.id) },
    item,
  );

  const revised = transition(
    state,
    item.id,
    "revise",
    role,
    actorName ? { actorName } : {},
  );
  const next = editEntity(
    revised,
    { ...item, version: current.version + 1 },
    role,
  );
  return { ...next, audit: revised.audit };
}
export function seed(): State {
  return defaultNmgrDemo();
}
