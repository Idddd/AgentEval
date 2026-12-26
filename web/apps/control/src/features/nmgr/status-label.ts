import type { Entity } from "./model";
// Keep lifecycle values stable in storage and actions; format them at the UI boundary.
const labels: Record<string, string> = {
  DRAFT: "Draft",
  "TEST READY": "Evaluation ready",
  "TEST FAILED": "Evaluation failed",
  "TEST PASSED": "Evaluation passed",
  "SIGNOFF REQUESTED": "Sign-off requested",
  "SIGNED OFF": "Signed off",
  DEPLOYED: "Deployed",
  CANCELED: "Canceled",
  DECOMMISSIONED: "Decommissioned",
  PASSED: "Passed",
  FAILED: "Failed",
  CRITICAL: "Critical",
  WARNING: "Warning",
  INFO: "Info",
};
export const statusLabel = (value: string) => labels[value] ?? value;

// In V3 both resource kinds use the completion stage regardless of the score.
export const workspaceStatusLabel = (value: string) => value === "TEST PASSED" ? "Evaluation completed" : statusLabel(value);

// V2 keeps its original Profile labels.
export function lifecycleStatusLabel(value: string, kind?: Entity["kind"]) {
  return kind === "Guardrail" ? workspaceStatusLabel(value) : statusLabel(value);
}

export function f5ProfileDeployed(info: { deploymentStatus?: string | undefined }) {
  return info.deploymentStatus?.trim().toLowerCase() === "live";
}

export function catalogStatus(item: Entity) {
  if (item.effectiveStatus) return item.effectiveStatus;
  if (item.provider !== "F5" || !item.imported?.available || !["DRAFT", "DEPLOYED"].includes(item.status)) return item.status;
  const info = item.imported.f5;
  if (!info) return item.status;
  if (item.kind === "Profile") {
    // Enabled scanners can be used for testing in a draft project.
    return f5ProfileDeployed(info) ? "DEPLOYED" : "DRAFT";
  }
  const current = info.currentVersionId ? info.versions.find(version => version.id === info.currentVersionId)
    : info.versions.length === 1 ? info.versions[0] : undefined;
  return current?.published ? "DEPLOYED" : "DRAFT";
}
