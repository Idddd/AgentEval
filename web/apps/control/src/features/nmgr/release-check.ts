import { completeProfileReport, type Entity } from "./model";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";

// Both kinds bind sign-off to a completed report for the evaluated revision.
export function hasNativeValidation(item: Entity, binding?: NmgrBinding): boolean {
  const guardrail = item.kind === "Guardrail";
  // NeMo adds draft and frozen-version checks after approval. Those runs
  // must not replace the acceptance report that the approver reviewed.
  const run = guardrail || item.status === "SIGNED OFF"
    ? item.runs?.find(candidate => candidate.id === binding?.validatedRunId)
    : item.runs?.[0];
  if (!run?.id || run.id !== binding?.validatedRunId ||
      run.version !== item.version || run.configurationRevision !== (item.configurationRevision ?? 0) ||
      run.evidence?.source !== (item.provider ?? "NeMo")) return false;
  if (item.provider === "F5" && (!binding.f5?.sourceId || binding.f5.sourceId !== item.sourceInstanceId)) return false;
  if (item.kind === "Guardrail") return item.provider === "F5"
    ? !!(binding.f5?.scannerId && binding.f5.versionId)
    : !!(binding.policyId && binding.revision);
  const refs = binding.evaluatedRefs;
  return completeProfileReport(run) && !!refs && item.refs.length > 0 && Object.keys(refs).length === item.refs.length &&
    item.refs.every(id => !!refs[id]?.policyVersion) &&
    (item.provider === "F5" ? !!(binding.f5?.evaluationProjectId ?? binding.f5?.projectId) : !!binding.guardrailId);
}
