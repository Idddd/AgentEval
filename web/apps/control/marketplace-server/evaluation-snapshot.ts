import { z } from "zod";
import type { StoredRun } from "./evaluation-run-history";

const count = z.number().int().nonnegative();
const label = z.string().max(512).nullish();
export const matrix = z.object({ TP: count, FP: count, TN: count, FN: count, errors: count.optional() });
export const identity = z.object({
  benchmark_id: label, dataset_id: label, dataset_version: count.nullish(),
  scorer_id: label, scorer_version: count.nullish(), aspect_id: label, aspect_name: label,
  label_mapping: z.record(z.string().max(128), z.string().max(128)).nullish(),
});
export const benchmark = identity.extend({
  id: label, name: label, description: z.string().max(4000).nullish(),
  scope: z.string().max(4000).nullish(), dataset_name: label, metrics: matrix.nullish().catch(undefined),
  total: count.optional(), passed: count.optional(), failed: count.optional(), errors: count.optional(),
});
export type Benchmark = z.infer<typeof benchmark>;
export type Matrix = z.infer<typeof matrix>;
export type ReportSnapshot = {
  evaluationMode?: "mock" | "real";
  evaluator?: "Evaluate"; candidateId?: string; candidateDigest?: string; experimentId?: string;
  schemaVersion: 1;
  targetId: string; targetVersion: number; configRevision: string;
  endpoint?: StoredRun["endpoint"];
  overall?: Matrix | undefined;
  benchmarks: Benchmark[];
  datasets: Benchmark[];
  bindings: z.infer<typeof identity>[];
  matched: number; mismatches: number; errors: number;
};
export function buildSnapshot(run: StoredRun, report: Pick<ReportSnapshot, "overall" | "matched" | "mismatches" | "errors"> & {
  benchmarks: Benchmark[]; datasets?: Benchmark[] | undefined;
}, bindings: ReportSnapshot["bindings"]): ReportSnapshot {
  const configured = run.benchmarks ?? [];
  const datasets = report.datasets ?? [];
  const rows = report.benchmarks.length ? report.benchmarks : datasets;
  const benchmarks: Benchmark[] = rows.map(row => {
    const matches = configured.filter(b =>
      (!row.dataset_id || b.dataset_id === row.dataset_id && b.dataset_version === row.dataset_version) &&
      (row.benchmark_id ? (b.benchmark_id ?? b.id) === row.benchmark_id : !!row.dataset_id));
    const meta = matches.length === 1 ? matches[0] : undefined;
    return { ...meta, ...row, name: row.name ?? meta?.name, scope: row.scope ?? row.description ?? meta?.scope ?? meta?.description };
  });
  if (!rows.length && !run.dataset) benchmarks.push(...configured);
  if (!rows.length && run.dataset) {
    const ds = run.dataset;
    const selected = configured.filter(b => b.dataset_id === ds.id && b.dataset_version === ds.version);
    if (selected.length) benchmarks.push(...selected.map(b => ({ ...b, name: b.name, scope: b.scope ?? b.description })));
    else benchmarks.push({ dataset_id: ds.id, dataset_version: ds.version, dataset_name: ds.name, name: null, scope: null });
  }
  return structuredClone({ schemaVersion: 1, targetId: run.target, targetVersion: run.targetVersion,
    configRevision: run.configRevision, endpoint: run.endpoint, overall: report.overall, bindings,
    matched: report.matched, mismatches: report.mismatches, errors: report.errors, benchmarks, datasets });
}
