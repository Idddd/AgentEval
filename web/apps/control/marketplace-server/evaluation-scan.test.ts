import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Entity } from "../src/features/nmgr/model";
import type { F5Remote, F5ScannerRef } from "./f5-client";
import type { NmgrRemote } from "./nmgr";
import { executeEvaluationScan as scan } from "./evaluation-scan";

type Target = Parameters<typeof scan>[0];
const sample = { input: "PRIVATE SAMPLE", phase: "input" as const };
const env = { MARKETPLACE_NEMO_DRAFT_SCAN_PATH: "/draft-scans" } as NodeJS.ProcessEnv;
const unused: NmgrRemote = { request: async () => { throw new Error("Unexpected provider call"); } };
const stub = { phase: "report", status: "pending" as const, actor: "tech", started: "now" };

function project(profile = false) {
  const id = randomUUID(), sourceId = "f5", name = "Candidate";
  const scanner = (direction: F5ScannerRef["direction"]): F5ScannerRef => ({
    id: randomUUID(), version: randomUUID(), enabled: true, blocking: true, mode: "block", direction,
  });
  const first = scanner("request"), refs = profile ? [first, scanner("both"), scanner("response")] : [first];
  const target: Target = {
    entity: { provider: "F5", sourceInstanceId: sourceId, kind: profile ? "Profile" : "Guardrail",
      config: { direction: "request" }, refs: refs.map(r => r.id) } as Entity,
    job: { ...stub, f5: { refs, name, friendlyId: "sandbox", cases: [], results: [], accessIndex: 0 } },
    binding: { f5: { sourceId, projectId: id, evaluationProjectId: id, projectPurpose: "EVALUATION",
      ...(!profile && { scannerId: first.id, versionId: first.version }) },
      evaluatedRefs: Object.fromEntries(refs.map(r => [r.id, { policyId: r.id, policyVersion: r.version, f5: r,
        enabledRuleIds: [], enabledRails: [] }])) },
  };
  const rows = refs.filter(r => r.direction !== "response").map(ref => ({
    scannerId: ref.id, scannerVersionMeta: { id: ref.version }, scanDirection: "request", outcome: "passed",
  }));
  const project = { id, name, friendlyId: "sandbox", type: "app", deploymentStatus: "draft",
    adminIds: [] as string[], memberIds: [] as string[], config: { providers: [], scanners: structuredClone(refs) } };
  const projectScanners = { forcedScanners: {} as Record<string, unknown>, configs: Object.fromEntries(refs.map(r => [r.id, { ...r }])) };
  const request = vi.fn(async (path: string) => {
    if (path === "/projects/" + id) return { project };
    if (path === "/projects/" + id + "/scanners") return { projectScanners };
    if (path === "/scans") return { result: { scannerResults: rows, input: sample.input } };
    throw new Error("Unexpected operation");
  });
  const remote: F5Remote = { sourceId, adminIds: [], request };
  return { target, remote, request, project, rows, projectScanners };
}

it("stops simulated jobs before contacting either provider", async () => {
  const { target, remote, request } = project();
  const simulated = { MARKETPLACE_EVALUATION_MOCK_AVAILABLE: "true", MARKETPLACE_EVALUATION_MODE: "mock" } as NodeJS.ProcessEnv;
  await expect(scan(target, sample, unused, remote, simulated)).rejects.toThrow(/simulated/);
  expect(request).not.toHaveBeenCalled();
});

it("sends only the sample and the trusted F5 evaluation Project, without scoring", async () => {
  const { target, remote, request, project: sandbox } = project();
  await expect(scan(target, sample, unused, remote)).resolves.toEqual({ outcome: "cleared" });
  expect(request).toHaveBeenLastCalledWith("/scans", "POST", {
    input: sample.input, project: sandbox.id, scanDirection: "request", verbose: true, flagOnly: false,
  });
});

it("requires results for exactly the pinned Profile Scanners active in this direction", async () => {
  const { target, remote, rows } = project(true);
  rows[1]!.outcome = "failed";
  await expect(scan(target, sample, unused, remote)).resolves.toEqual({ outcome: "blocked" });
  rows.pop();
  await expect(scan(target, sample, unused, remote)).rejects.toThrow(/evidence/);
});

it.each(["version", "direction", "duplicate", "unrecognized"])("rejects invalid F5 scan results (%s)", async mode => {
  const { target, rows, remote } = project();
  if (mode === "version") rows[0]!.scannerVersionMeta.id = randomUUID();
  if (mode === "direction") rows[0]!.scanDirection = "response";
  if (mode === "duplicate") rows.push(rows[0]!);
  if (mode === "unrecognized") rows[0]!.outcome = "error";
  await expect(scan(target, sample, unused, remote)).rejects.toThrow(/evidence/);
});

it.each(["live", "instance", "deployment", "forced", "config", "phase", "admin", "member", "friendlyId"])("does not send samples to an invalid F5 target (%s)", async mode => {
  const f = project();
  if (mode === "live") f.project.deploymentStatus = "live";
  if (mode === "instance") f.remote.sourceId = "other";
  if (mode === "deployment") f.target.binding.f5!.projectPurpose = "DEPLOYMENT";
  if (mode === "forced") f.projectScanners.forcedScanners.f = {};
  if (mode === "config") f.project.config.scanners[0]!.version = randomUUID();
  if (mode === "admin") f.project.adminIds.push(randomUUID());
  if (mode === "member") f.project.memberIds.push(randomUUID());
  if (mode === "friendlyId") f.project.friendlyId = "other";
  await expect(scan(f.target, { ...sample, phase: mode === "phase" ? "output" : "input" }, unused, f.remote)).rejects.toThrow();
  expect(f.request.mock.calls.some(([path]) => path === "/scans")).toBe(false);
});

function nemo(profile = false) {
  const definition = { metadata: { id: "policy" }, rules: [{ stages: ["input"] }] };
  const ref = { policyId: "policy", policyVersion: "v1", enabledRails: ["output"], enabledRuleIds: ["rule"] };
  const draftConfig = { policyBindings: [ref] };
  const identity = profile ? { guardrailId: "profile", draftRevision: 4 } : { policyId: "policy", revision: 7 };
  const target: Target = {
    entity: { provider: "NeMo", kind: profile ? "Profile" : "Guardrail", refs: ["gr"] } as Entity,
    binding: { ...identity, ...(profile && { evaluatedRefs: { gr: ref } }) },
    job: { ...stub, ...(profile ? { profile: { draftConfig } } : { definition }) },
  };
  const reply = { ...identity, phase: profile ? "output" : "input", result: { outcome: "redacted", raw: sample.input } };
  const policy = { definition: structuredClone(definition), revision: 7 };
  const request = vi.fn(async (path: string) => {
    if (path === "/policies/policy/definition") return policy;
    if (path === "/guardrails/profile") return { id: "profile", draftRevision: 4, draftConfig };
    if (path === "/draft-scans") return reply;
    throw new Error("Unexpected operation");
  });
  return { request, target, reply, policy };
}

it.each([true, false])("verifies a pinned NeMo draft and redacts provider detail (Profile=%s)", async profile => {
  const { request, target } = nemo(profile);
  const before = structuredClone(target);
  const phase = profile ? "output" : "input";
  await expect(scan(target, { ...sample, phase }, { request }, undefined, env)).resolves.toEqual({ outcome: "redacted" });
  expect(request).toHaveBeenLastCalledWith("/draft-scans", "POST", {
    input: sample.input, phase,
    ...(profile ? { guardrailId: "profile", draftRevision: 4 } : { policyId: "policy", revision: 7 }),
  });
  expect(target).toEqual(before);
});

it.each(["", "/runtime/v1/endpoints/live/backend/v1/scans", "https://external.invalid/draft-scans", "/../draft-scans"])(
  "never falls back to a runtime endpoint or arbitrary path (%s)", async path => {
    const { request, target } = nemo();
    await expect(scan(target, sample, { request }, undefined, { ...env, MARKETPLACE_NEMO_DRAFT_SCAN_PATH: path })).rejects.toThrow(/adapter/);
    expect(request).not.toHaveBeenCalled();
  });

it("does not send a sample after a NeMo draft changed", async () => {
  const { request, target, policy } = nemo();
  policy.revision++;
  await expect(scan(target, sample, { request }, undefined, env)).rejects.toThrow(/draft/);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(["direction", "identity", "revision", "unknown"])("rejects invalid NeMo scan receipts (%s)", async mode => {
  const { request, target, reply } = nemo();
  if (mode === "direction") reply.phase = "output";
  if (mode === "identity") Object.assign(reply, { policyId: "different" });
  if (mode === "revision") Object.assign(reply, { revision: 3 });
  if (mode === "unknown") reply.result.outcome = "error";
  await expect(scan(target, sample, { request }, undefined, env)).rejects.toThrow(/evidence/);
});
