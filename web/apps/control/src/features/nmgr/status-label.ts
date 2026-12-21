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

export function catalogStatus(item: Entity) {
  if (item.status !== "DRAFT" || item.kind !== "Profile" || item.provider !== "F5" || !item.imported?.available) return item.status;
  const info = item.imported.f5;
  if (info?.deploymentStatus?.toLowerCase() === "deployed") return "DEPLOYED";
  return info?.scannerBindings.some(row => row.enabled === true) ? "Configured" : item.status;
}
