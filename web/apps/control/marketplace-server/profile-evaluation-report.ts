import type {
  EvaluationCase,
  ProfileEvaluationInteraction,
  ProfileEvaluationMetrics,
  ProfileEvaluationReport,
  ProfileGuardrailResult,
} from "../src/features/nmgr/model";

type RawRecord = Record<string, unknown>;
type Guardrail = { id: string; name: string; policyId?: string | undefined };

const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const strings = (value: unknown): string[] | undefined => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === "string")
  : undefined;

/**
 * Normalizes NeMo's case list (and legacy camelCase fixtures) into the small
 * immutable evidence shape stored on a Marketplace run. Unknown provider
 * payload fields are intentionally dropped.
 */
export function normalizeEvaluationCase(input: unknown): EvaluationCase {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input as RawRecord : {};
  const caseId = text(raw.caseId) ?? text(raw.case_id) ?? "unknown-case";
  const actualDecision = text(raw.actualDecision) ?? text(raw.actual_decision);
  const expectedDecision = text(raw.expectedDecision) ?? text(raw.expected_decision);
  const policyId = text(raw.policyId) ?? text(raw.policy_id);
  const name = text(raw.name);
  const phase = text(raw.phase);
  const reason = text(raw.reason);
  const latencyMs = number(raw.latencyMs) ?? number(raw.latency_ms);
  const matchedRuleIds = strings(raw.matchedRuleIds) ?? strings(raw.matched_rule_ids);
  const guardrailResults = Array.isArray(raw.guardrailResults)
    ? raw.guardrailResults.flatMap(value => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return [];
        const row = value as RawRecord, guardrailId = text(row.guardrailId), outcome = text(row.outcome);
        return guardrailId && outcome ? [{ guardrailId, outcome, ...(typeof row.passed === "boolean" ? { passed: row.passed } : {}) }] : [];
      })
    : undefined;
  return {
    caseId,
    passed: raw.passed === true,
    ...(actualDecision ? { actualDecision } : {}),
    ...(expectedDecision ? { expectedDecision } : {}),
    ...(policyId ? { policyId } : {}),
    ...(name ? { name } : {}),
    ...(phase ? { phase } : {}),
    ...(reason ? { reason } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(matchedRuleIds ? { matchedRuleIds } : {}),
    ...(guardrailResults?.length ? { guardrailResults } : {}),
  };
}

const isErrorDecision = (value: string | undefined) => value?.toLowerCase() === "error";
const isAllowDecision = (value: string | undefined) => {
  const normalized = value?.toLowerCase();
  return normalized === "allow" || normalized === "safe" || normalized === "pass";
};

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function percent(numerator: number, denominator: number): number | null {
  const value = ratio(numerator, denominator);
  return value === null ? null : Math.round(value * 100_000) / 1_000;
}

function p95(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
}

function runMetric(run: RawRecord | undefined, camel: string, snake: string): number | undefined {
  return number(run?.metrics && typeof run.metrics === "object" ? (run.metrics as RawRecord)[camel] : run?.[camel])
    ?? number(run?.metrics && typeof run.metrics === "object" ? (run.metrics as RawRecord)[snake] : run?.[snake]);
}

/**
 * Builds the stored Profile report from the provider summary and its per-case
 * evidence. Accuracy and false positive rate are percentages. Other scores
 * are ratios. A run's pass count cannot substitute for missing labels.
 */
export function buildProfileEvaluationReport(input: {
  results: EvaluationCase[];
  run?: Record<string, unknown> | undefined;
  guardrails?: Guardrail[] | undefined;
}): ProfileEvaluationReport {
  const { results, run } = input;
  const scored = results.filter(row => row.status !== "ERROR" && !isErrorDecision(row.actualDecision));
  const known = (value?: string) => isAllowDecision(value) || ["block", "unsafe", "intervene"].includes(value?.toLowerCase() ?? "");
  const judged = scored.every(row => known(row.expectedDecision) && known(row.actualDecision)) ? scored : [];
  let truePositive = 0, falsePositive = 0, trueNegative = 0, falseNegative = 0;
  for (const result of judged) {
    const expectedBlocked = !isAllowDecision(result.expectedDecision);
    const actualBlocked = !isAllowDecision(result.actualDecision);
    if (expectedBlocked && actualBlocked) truePositive++;
    else if (!expectedBlocked && actualBlocked) falsePositive++;
    else if (!expectedBlocked && !actualBlocked) trueNegative++;
    else falseNegative++;
  }
  const precision = ratio(truePositive, truePositive + falsePositive);
  const recall = ratio(truePositive, truePositive + falseNegative);
  const f1 = ratio(2 * truePositive, 2 * truePositive + falsePositive + falseNegative);
  const providerAccuracy = runMetric(run, "complianceRate", "compliance_rate");
  const accuracy = providerAccuracy !== undefined && providerAccuracy >= 0 && providerAccuracy <= 100
    ? providerAccuracy : percent(truePositive + trueNegative, judged.length);
  const providerFalsePositiveRate = runMetric(run, "falsePositiveRate", "false_positive_rate");
  const computedFalsePositiveRate = percent(falsePositive, falsePositive + trueNegative);
  const latencies = results.flatMap(result => result.latencyMs !== undefined && result.latencyMs >= 0 ? [result.latencyMs] : []);
  const p95LatencyMs = runMetric(run, "p95LatencyMs", "p95_latency_ms") ?? p95(latencies);
  const metrics: ProfileEvaluationMetrics = {
    accuracy: accuracy === null ? null : Math.round(accuracy * 1_000) / 1_000,
    precision: precision === null ? null : Math.round(precision * 100_000) / 100_000,
    recall: recall === null ? null : Math.round(recall * 100_000) / 100_000,
    f1: f1 === null ? null : Math.round(f1 * 100_000) / 100_000,
    falsePositiveRate: computedFalsePositiveRate ?? (providerFalsePositiveRate ?? null),
    p95LatencyMs: p95LatencyMs === undefined ? null : p95LatencyMs,
  };

  const guardrails = input.guardrails ?? [];
  const hasGuardrailOutcomes = results.some(result => result.guardrailResults?.length);
  const attributionAvailable = hasGuardrailOutcomes
    ? guardrails.length > 0
    : guardrails.some(guardrail => guardrail.policyId && results.some(result => result.policyId === guardrail.policyId));
  let guardrailBreakdown: ProfileGuardrailResult[] = [];
  if (attributionAvailable) {
    guardrailBreakdown = guardrails.map(guardrail => {
      if (hasGuardrailOutcomes) {
        const outcomes = results.flatMap(result => (result.guardrailResults ?? []).filter(row => row.guardrailId === guardrail.id));
        const passedRows = outcomes.filter(row => row.passed === true).length;
        const errors = outcomes.filter(row => !["allow", "block"].includes(row.outcome)).length;
        return {
          guardrailId: guardrail.id, name: guardrail.name, total: outcomes.length,
          passed: passedRows, failed: outcomes.length - passedRows - errors, errors,
        };
      }
      const rows = guardrail.policyId ? results.filter(result => result.policyId === guardrail.policyId) : [];
      const passedRows = rows.filter(result => result.passed).length;
      const errors = rows.filter(result => isErrorDecision(result.actualDecision)).length;
      return {
        guardrailId: guardrail.id,
        name: guardrail.name,
        total: rows.length,
        passed: passedRows,
        failed: rows.filter(result => !result.passed && !isErrorDecision(result.actualDecision)).length,
        errors,
      };
    });
  }
  const interaction: ProfileEvaluationInteraction = {
    multipleMatches: hasGuardrailOutcomes
      ? results.filter(result => (result.guardrailResults ?? []).filter(row => row.outcome === "block").length > 1).length
      : results.filter(result => (result.matchedRuleIds?.length ?? 0) > 1).length,
    conflictingActions: 0,
    coverageGaps: attributionAvailable ? guardrailBreakdown.filter(result => result.total === 0).length : 0,
    falsePositives: falsePositive,
  };
  return { metrics, guardrailBreakdown, interaction };
}
