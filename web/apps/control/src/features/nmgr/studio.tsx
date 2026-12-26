import { catalogStatus, lifecycleStatusLabel, workspaceStatusLabel } from "./status-label";
import { Check, Clock3, X } from "lucide-react";
import {
  controlUnits,
  sourceLabel,
  hasTechnicalPass,
  type Entity,
  type Role,
} from "./model";

export function WorkflowNotice({ item, role }: { item: Entity; role: Role }) {
  if (role !== "User") return null;
  if (item.kind === "Profile")
    return (
      <p className="nm-callout">
        {item.status === "SIGNED OFF"
          ? "This approved Profile is active for protection."
          : item.status === "SIGNOFF REQUESTED"
            ? "Waiting for Control Unit Approver sign-off."
            : "Configure the referenced Guardrails, then request sign-off. No evaluation or deployment is required."}
      </p>
    );
  let title: string;
  let message: string;
  if (item.status === "DRAFT") {
    title = "Waiting for Tech Implementor configuration";
    message =
      "Tech Implementor needs to configure this request and complete the first successful evaluation before you can review results and request sign-off.";
  } else if (
    ["TEST READY", "TEST FAILED", "TEST PASSED"].includes(item.status) &&
    !hasTechnicalPass(item)
  ) {
    title = "Waiting for Tech Implementor evaluation";
    message =
      "Tech Implementor must record a successful evaluation for the current configuration. You can then review the results and request sign-off.";
  } else if (item.status === "SIGNOFF REQUESTED") {
    title = "Waiting for Control Unit Approver sign-off";
    message =
      "Your request is awaiting review. Control Unit Approver will sign off or return it for further evaluation.";
  } else if (item.status === "SIGNED OFF") {
    title = "Waiting for Tech Implementor deployment";
    message =
      "This revision has been signed off. Tech Implementor can now deploy it.";
  } else {
    return null;
  }
  return (
    <div className="nm-workflow-notice" role="status" aria-live="polite">
      <Clock3 size={18} aria-hidden="true" />
      <div>
        <strong>{title}</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}

export type Filters = Record<string, string[]>;
export const studioStatuses = [
  "DRAFT",
  "TEST READY",
  "TEST FAILED",
  "TEST PASSED",
  "SIGNOFF REQUESTED",
  "SIGNED OFF",
  "DEPLOYED",
];
export const filterFields = [
  { key: "status", label: "Status", options: studioStatuses },
  {
    key: "unit",
    label: "Control unit",
    options: controlUnits,
  },
  {
    key: "bu",
    label: "BUSU",
    options: ["CBG", "IBG", "ISS", "RMG", "Compliance", "GFM", "GFMT"],
  },
  {
    key: "location",
    label: "Location",
    options: ["SG", "CN", "IN", "ID", "HK", "TW"],
  },
  {
    key: "agent",
    label: "Agent type",
    options: ["Customer", "Employee", "Financials", "Security", "Productivity"],
  },
  {
    key: "data",
    label: "Data type",
    options: ["Financial data", "Personal data", "No sensitive data"],
  },
];
export function filterValue(item: Entity, key: string): string {
  if (key === "status") return catalogStatus(item);
  if (key === "provider") return sourceLabel(item);
  if (key === "bu" || key === "agent") return item.attributes[key];
  if (key === "data")
    return (
      {
        Personal: "Personal data",
        Financial: "Financial data",
        "No Sensitive Data": "No sensitive data",
      }[item.attributes.data] ?? item.attributes.data
    );
  return String(item[key as keyof Entity] ?? "");
}
export function matchesFilters(item: Entity, filters: Filters) {
  return Object.entries(filters).every(([key, values]) => {
    const value = filterValue(item, key);
    return (
      !values.length ||
      values.includes(value) ||
      (["bu", "location", "agent", "data"].includes(key) && value === "ALL")
    );
  });
}
export function CheckboxFilter({
  label,
  options,
  selected,
  onChange,
  kind,
  formatStatus = lifecycleStatusLabel,
}: {
  label: string;
  options: string[];
  selected: string[];
  onChange: (values: string[]) => void;
  kind?: "Guardrail" | "Profile" | undefined;
  formatStatus?: typeof lifecycleStatusLabel;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-filter={label}
      className="nm-filter-row"
    >
      <span className="nm-filter-label text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <div className="nm-filter-options">
        {["All", ...options].map((value) => (
          <label
            key={value}
            data-value={value}
            className="nm-filter-option cursor-pointer text-sm"
          >
            <input
              type="checkbox"
              className="size-4 rounded accent-primary"
              checked={
                value === "All" ? !selected.length : selected.includes(value)
              }
              onChange={() =>
                onChange(
                  value === "All"
                    ? []
                    : selected.includes(value)
                      ? selected.filter((v) => v !== value)
                      : [...selected, value],
                )
              }
            />
            {label === "Status" ? formatStatus(value, kind) : value}
          </label>
        ))}
      </div>
    </div>
  );
}
export function WorkflowSteps({ item, releaseProfile = false, evaluating = false, evaluationProvider }: { item: Entity; releaseProfile?: boolean; evaluating?: boolean; evaluationProvider?: string | undefined }) {
  // V3 requires a separate release after Profile sign-off. V2 stops at sign-off.
  const profile = item.kind === "Profile";
  const showRelease = !profile || releaseProfile;
  const formatStatus = releaseProfile ? workspaceStatusLabel : lifecycleStatusLabel;
  const steps = ["Draft", "Evaluation ready", evaluating ? "Evaluating" : formatStatus("TEST PASSED", item.kind), "Sign-off requested", "Signed off"];
  if (showRelease) steps.push("Deployed");
  const states = studioStatuses.filter(s => s !== "TEST FAILED" && (showRelease || s !== "DEPLOYED"));
  const status = catalogStatus(item);
  const failed = !evaluating && status === "TEST FAILED";
  const fullyComplete = !showRelease && status === "DEPLOYED";
  const current = failed || evaluating ? 2 : fullyComplete ? steps.length - 1 : Math.max(0, states.indexOf(status));
  return (
    <ol
      className="nm-steps"
      style={releaseProfile ? undefined : { gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
      aria-label={`Workflow: ${evaluating ? "Evaluating" : formatStatus(status, item.kind)}`}
    >
      {steps.map((label, i) => (
        <li
          key={label}
          aria-current={i === current && !fullyComplete ? "step" : undefined}
          className={`${i < current || status === "DEPLOYED" ? "complete" : ""} ${i === current && !fullyComplete ? "current" : ""} ${i === current && failed ? "failed" : ""}`}
        >
          <span className="nm-step-node" aria-hidden="true">
            {i === current && failed ? (
              <X size={14} />
            ) : i < current || fullyComplete || (!profile && item.status === "DEPLOYED") ? (
              <Check size={14} />
            ) : (
              i + 1
            )}
          </span>
          <span className="nm-step-label">
            {i === current && failed ? "Evaluation failed" : label}
            {i === 2 && evaluating && evaluationProvider && <span className="block">{evaluationProvider}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}
