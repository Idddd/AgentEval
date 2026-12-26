import { isTerminalStatus, type Entity } from "../src/features/nmgr/model";
import type { NmgrActor, NmgrJob } from "./nmgr";

export const workflowActions = ["implement", "evaluate", "request-evaluation", "request", "approve", "reject", "deploy"] as const;
export type WorkflowAction = typeof workflowActions[number];

export function blocksWorkflow(job?: NmgrJob) {
  return !!job && (job.inflight || job.status === "pending" || job.status === "uncertain" ||
    (job.purpose === "draft-sync" || job.purpose === "profile-evaluation") && job.status !== "done");
}

export function canCorrectJob(job?: NmgrJob) {
  return (job?.purpose === "draft-sync" || job?.purpose === "profile-evaluation") &&
    job.status === "failed" && job.canCorrect && !job.inflight;
}

export function readyToEvaluate(item: Entity) {
  return !item.sourcePending && (item.kind === "Profile" || !!item.config) &&
    (item.status === "TEST READY" || item.status === "TEST FAILED" || item.kind === "Guardrail" && item.status === "TEST PASSED");
}

type Ownership = { author: string | undefined; requestor: string | undefined };

// Apply the same role and ownership checks to discovery and commands.
export function permissionError(action: WorkflowAction, actor: NmgrActor, { author, requestor }: Ownership) {
  switch (action) {
    case "request":
    case "request-evaluation":
      if (actor.role !== "User" || actor.id !== author) return "Only the original author can submit this request.";
      break;
    case "approve":
    case "reject":
      if (actor.role !== "User Admin") return "Only an approver can review a request.";
      if (action === "approve" && (actor.id === author || actor.id === requestor)) return "An independent approver is required.";
      break;
    case "implement":
    case "evaluate":
    case "deploy":
      if (actor.role !== "IT Admin") return "Only Tech can configure, evaluate or deploy a revision.";
  }
}

export function availableActions(item: Entity, actor: NmgrActor, context: Ownership & {
  job: NmgrJob | undefined; running: boolean; current: boolean;
}): WorkflowAction[] {
  if (item.imported || isTerminalStatus(item.status)) return [];
  const { job, running, current } = context;
  const blocked = blocksWorkflow(job);
  const repair = item.status === "SIGNED OFF" && !current;
  return workflowActions.filter(action => {
    if (permissionError(action, actor, context)) return false;
    if (action === "implement") {
      return item.kind === "Guardrail" && !running && (!blocked || canCorrectJob(job)) &&
        (item.status === "DRAFT" || item.status === "TEST FAILED" || repair && (!item.config || item.sourcePending));
    }
    if (blocked) return false;
    switch (action) {
      case "evaluate": {
        const stale = repair || item.kind === "Profile" && item.status === "TEST PASSED" && !current;
        return !running && readyToEvaluate(stale ? { ...item, status: "TEST READY" } : item);
      }
      case "request-evaluation":
        return !running && item.kind === "Profile" && item.status === "DRAFT" && item.refs.length > 0;
      case "request":
        // A second provider can still be finishing when the first is selected.
        return item.status === "TEST PASSED" && current && (!running || item.kind === "Guardrail");
      case "approve":
      case "reject":
        return item.status === "SIGNOFF REQUESTED" && (action === "reject" || current);
      case "deploy":
        return item.status === "SIGNED OFF" && current && job?.status !== "failed";
    }
  });
}
