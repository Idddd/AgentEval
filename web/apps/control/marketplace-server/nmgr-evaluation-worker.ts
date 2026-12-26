import { randomUUID } from "node:crypto";
import { DeploymentError, reportFailure } from "./diagnostics";
import { StoreError } from "./marketplace-db";
import type { NmgrActor, NmgrRemote, NmgrService } from "./nmgr";

type Snapshot = Awaited<ReturnType<NmgrService["snapshot"]>>;
const workers = new Map<string, ReturnType<typeof setTimeout>>();

// Only drive already accepted work. Provider credentials stay in memory and
// every step goes through the same role, revision and provider lease checks.
export function resumeEvaluations(scope: string, service: NmgrService, actor: NmgrActor, remote: NmgrRemote, snapshot: Snapshot) {
  if (actor.role !== "IT Admin" || !snapshot.evaluationJobs) return;
  for (const job of Object.values(snapshot.evaluationJobs)) {
    if (!("external" in job && job.external) || job.status !== "pending" || job.actor !== actor.id) continue;
    const key = JSON.stringify([scope, actor.id, job.resourceId, job.id]);
    if (workers.has(key)) continue;
    const schedule = (delay: number) => {
      const timer = setTimeout(async () => {
        try {
          if (await service.advanceCandidate(actor, job.resourceId, job.id, remote)) schedule(1000);
        } catch (error) {
          reportFailure(error, "workspace", "evaluation.candidate", "Could not advance the Evaluation candidate.");
        } finally {
          if (workers.get(key) === timer) workers.delete(key);
        }
      }, delay);
      timer.unref();
      workers.set(key, timer);
    };
    schedule(0);
  }
  const resources = new Set(Object.values(snapshot.evaluationJobs)
    .filter(task => !("external" in task && task.external))
    .filter(task => task.status === "pending" && (task.actor === actor.id || snapshot.jobs[task.resourceId]?.canResume))
    .map(task => task.resourceId));
  for (const id of resources) {
    const key = JSON.stringify([scope, actor.id, id]);
    if (workers.has(key)) continue;
    const schedule = () => {
      const timer = setTimeout(async () => {
        try {
          const state = await service.snapshot(actor);
          const job = state.jobs[id];
          const pending = Object.values(state.evaluationJobs ?? {}).filter(task => task.resourceId === id && task.status === "pending");
          if (!pending.length || !job || job.status !== "pending") return;
          if (job.canResume && !job.inflight) {
            await service.command(actor, { type: "advance", id, requestId: randomUUID(), expectedRevision: state.revision }, remote);
          } else if (!pending.some(task => task.actor === actor.id)) return;
          schedule();
        } catch (error) {
          // Another server or a legacy UI may have advanced the same step.
          if (error instanceof DeploymentError && error.code === "workspace_revision_changed" ||
              error instanceof StoreError && error.message === "Another F5 operation is in flight. Retry after it completes.") schedule();
          else reportFailure(error, "workspace", "evaluation.advance", "Unable to advance accepted evaluation.");
        } finally {
          if (workers.get(key) === timer) workers.delete(key);
        }
      }, 1000);
      timer.unref();
      workers.set(key, timer);
    };
    schedule();
  }
}
