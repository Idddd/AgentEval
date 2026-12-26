import { createHash } from "node:crypto";
import type { NmgrPersistence } from "./nmgr";

export type StoredRun = {
  bindings?: import("./evaluation-snapshot").ReportSnapshot["bindings"];
  benchmarks?: import("./evaluation-snapshot").Benchmark[];
  id: string;
  status: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  createdAt: string;
  target: string;
  targetName: string;
  targetVersion: number;
  configRevision: string;
  experimentId?: string;
  endpoint?: { provider: string; id: string };
  dataset?: { id: string; version: number; name: string; uploaded?: boolean | undefined; cases?: number | undefined };
  configurationRevision?: number;
  evidenceRecorded?: boolean;
};

export class RunConflictError extends Error {}

// These fields are for internal correlation. The report response carries the
// actual decision from the workflow, not the run history cache.
export function publicRun({ bindings, benchmarks, experimentId, endpoint, evidenceRecorded, ...run }: StoredRun) {
  return run;
}

const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export class EvaluationRunHistory {
  private readonly scope: string;
  constructor(private readonly db: NmgrPersistence, workspace: string, guardrail: string, version: number, base: string, project: string) {
    this.scope = digest([workspace, guardrail, String(version), base, project]);
  }
  private get index() { return "eval-history:" + this.scope; }
  private key(id: string) { return "eval-run:" + digest([this.scope, id]); }
  async recent() { return ((await this.db.readDocument<StoredRun[]>(this.index)) ?? []).map(publicRun); }
  find(id: string) { return this.db.readDocument<StoredRun>(this.key(id)); }
  async remember(run: StoredRun) {
    return this.db.exclusive(async () => {
      const entries = await this.recent();
      const existing = await this.find(run.id);
      if (existing && (existing.target !== run.target || existing.targetVersion !== run.targetVersion ||
        existing.configRevision !== run.configRevision || existing.configurationRevision !== run.configurationRevision ||
        existing.dataset?.id !== run.dataset?.id || existing.dataset?.version !== run.dataset?.version ||
        existing.experimentId && run.experimentId && existing.experimentId !== run.experimentId ||
        existing.endpoint && run.endpoint && (existing.endpoint.id !== run.endpoint.id || existing.endpoint.provider !== run.endpoint.provider) ||
        existing.status !== "RUNNING" && run.status !== "RUNNING" && existing.status !== run.status)) {
        throw new RunConflictError("Evaluate returned a run ID already associated with a different submission or outcome.");
      }
      // A late poll or replayed submission must not roll a terminal result back to RUNNING.
      const latest = existing
        ? { ...run, ...existing, status: existing.status === "RUNNING" ? run.status : existing.status,
            ...(existing.evidenceRecorded || run.evidenceRecorded ? { evidenceRecorded: true } : {}) }
        : run;
      if (!existing || JSON.stringify(existing) !== JSON.stringify(latest))
        await this.db.writeDocument(this.key(run.id), latest);
      const recent = [publicRun(latest), ...entries.filter(item => item.id !== run.id)]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 12);
      await this.db.writeDocument(this.index, recent);
      return latest;
    });
  }
}
