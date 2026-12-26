import { describe, expect, it } from "vitest";
import { buildProfileEvaluationReport, normalizeEvaluationCase } from "./profile-evaluation-report";
import { scanProfileEvidence } from "./nmgr-f5";
import type { EvaluationCase } from "../src/features/nmgr/model";

describe("Profile evaluation report", () => {
  it("normalizes NeMo camelCase and snake_case evidence without retaining unknown payload fields", () => {
    expect(normalizeEvaluationCase({
      case_id: "case-1", passed: true, expected_decision: "block", actual_decision: "block",
      policy_id: "policy-one", latency_ms: 140, matched_rule_ids: ["rule-one", "rule-two"], rawSecret: "do not store",
    })).toEqual({
      caseId: "case-1", passed: true, expectedDecision: "block", actualDecision: "block",
      policyId: "policy-one", latencyMs: 140, matchedRuleIds: ["rule-one", "rule-two"],
    });
  });

  it("computes performance ratios from the provider case labels and uses provider latency metrics", () => {
    const cases: EvaluationCase[] = [
      { caseId: "tp-1", passed: true, expectedDecision: "block", actualDecision: "block", policyId: "p1", matchedRuleIds: ["a"] },
      { caseId: "tp-2", passed: true, expectedDecision: "block", actualDecision: "intervene", policyId: "p1", matchedRuleIds: ["a", "b"] },
      { caseId: "tn-1", passed: true, expectedDecision: "allow", actualDecision: "allow", policyId: "p2" },
      { caseId: "tn-2", passed: true, expectedDecision: "allow", actualDecision: "allow", policyId: "p2" },
      { caseId: "fp-1", passed: false, expectedDecision: "allow", actualDecision: "block", policyId: "p2", reason: "False block" },
      { caseId: "fn-1", passed: false, expectedDecision: "block", actualDecision: "allow", policyId: "p1", reason: "Missed block" },
    ];
    const report = buildProfileEvaluationReport({
      results: cases,
      run: { status: "failed", metrics: { complianceRate: 66.6667, p95LatencyMs: 206 } },
      guardrails: [{ id: "g1", name: "PII protection", policyId: "p1" }, { id: "g2", name: "Secret protection", policyId: "p2" }, { id: "g3", name: "Unused", policyId: "p3" }],
    });
    expect(report.metrics).toEqual({ accuracy: 66.667, precision: 0.66667, recall: 0.66667, f1: 0.66667, falsePositiveRate: 33.333, p95LatencyMs: 206 });
    expect(report.guardrailBreakdown).toEqual([
      { guardrailId: "g1", name: "PII protection", total: 3, passed: 2, failed: 1, errors: 0 },
      { guardrailId: "g2", name: "Secret protection", total: 3, passed: 2, failed: 1, errors: 0 },
      { guardrailId: "g3", name: "Unused", total: 0, passed: 0, failed: 0, errors: 0 },
    ]);
    expect(report.interaction).toEqual({ multipleMatches: 1, conflictingActions: 0, coverageGaps: 1, falsePositives: 1 });
  });

  it("distinguishes missing scores from zero accuracy and excludes runner errors", () => {
    expect(buildProfileEvaluationReport({ results: [] }).metrics.accuracy).toBeNull();
    const result = { caseId: "one", passed: false, expectedDecision: "block", actualDecision: "allow" };
    expect(buildProfileEvaluationReport({ results: [result] }).metrics).toMatchObject({ accuracy: 0, precision: null, recall: 0, f1: 0 });
    expect(buildProfileEvaluationReport({ results: [result, { ...result, caseId: "two", actualDecision: "error" }] }).metrics.accuracy).toBe(0);
    expect(buildProfileEvaluationReport({ results: [{ ...result, actualDecision: "unknown" }] }).metrics.accuracy).toBeNull();
  });

  it("keeps unavailable ratios null and omits unattributed breakdowns instead of inventing data", () => {
    const report = buildProfileEvaluationReport({
      results: [
        { caseId: "one", passed: true, latencyMs: 10 },
        { caseId: "two", passed: false, latencyMs: 20, reason: "Provider error" },
        { caseId: "three", passed: true, latencyMs: 100 },
      ],
      guardrails: [{ id: "g1", name: "One", policyId: "p1" }],
    });
    expect(report.metrics).toEqual({ accuracy: null, precision: null, recall: null, f1: null, falsePositiveRate: null, p95LatencyMs: 100 });
    expect(report.guardrailBreakdown).toEqual([]);
    expect(report.interaction).toEqual({ multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: 0 });
  });
});

describe("F5 Profile scan evidence", () => {
  const refs = [
    { id: "scanner-one", version: "version-one", direction: "request" as const, enabled: true as const, blocking: true as const, mode: "block" as const },
    { id: "scanner-two", version: "version-two", direction: "request" as const, enabled: true as const, blocking: true as const, mode: "block" as const },
    { id: "scanner-three", version: "version-three", direction: "response" as const, enabled: true as const, blocking: true as const, mode: "block" as const },
  ];
  const guardrails = [
    { guardrailId: "g1", name: "PII protection", scannerId: "scanner-one" },
    { guardrailId: "g2", name: "Secret protection", scannerId: "scanner-two" },
    { guardrailId: "g3", name: "Response guard", scannerId: "scanner-three" },
  ];
  const raw = { result: { scannerResults: [
    { scannerId: "scanner-one", scannerVersionMeta: { id: "version-one" }, scanDirection: "request", outcome: "passed" },
    { scannerId: "scanner-two", scannerVersionMeta: { id: "version-two" }, scanDirection: "request", outcome: "failed" },
  ] } };

  it("combines all active Scanners for the scan direction and attributes each Guardrail", () => {
    const evidence = scanProfileEvidence(raw, refs, guardrails, "input", "block", "case-1");
    expect(evidence).toMatchObject({ caseId: "case-1", passed: true, expectedDecision: "block", actualDecision: "block", phase: "input" });
    expect(evidence.guardrailResults).toEqual([
      { guardrailId: "g1", outcome: "allow", passed: false },
      { guardrailId: "g2", outcome: "block", passed: true },
    ]);
    const report = buildProfileEvaluationReport({ results: [evidence], guardrails: guardrails.map(g => ({ id: g.guardrailId, name: g.name })) });
    expect(report.metrics).toMatchObject({ accuracy: 100, precision: 1, recall: 1, f1: 1 });
    expect(report.guardrailBreakdown).toEqual([
      { guardrailId: "g1", name: "PII protection", total: 1, passed: 0, failed: 1, errors: 0 },
      { guardrailId: "g2", name: "Secret protection", total: 1, passed: 1, failed: 0, errors: 0 },
      { guardrailId: "g3", name: "Response guard", total: 0, passed: 0, failed: 0, errors: 0 },
    ]);
    expect(report.interaction).toMatchObject({ multipleMatches: 0, coverageGaps: 1, falsePositives: 0 });
  });

  it("rejects incomplete Scanner evidence instead of reporting a false pass", () => {
    expect(() => scanProfileEvidence({ result: { scannerResults: [raw.result.scannerResults[0]] } }, refs, guardrails, "input", "block", "case-1"))
      .toThrow(/missing or does not match/);
  });
});
