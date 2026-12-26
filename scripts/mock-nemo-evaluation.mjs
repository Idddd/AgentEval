// Loopback-only NeMo controller fixture for V3 integration tests.
// Run: node scripts/mock-nemo-evaluation.mjs [port]

import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";

const port = Number(process.argv[2] ?? 18090);
const base = "/api/v1";

const policies = new Map(); // id -> { definition, revision }
const runs = new Map(); // runId -> { id, policyId, revision, status, results, total }
const guardrails = new Map(); // id -> { id, draftRevision, draftConfig, ... }
const versions = new Map();
const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
};
const missing = (res, resource, id) =>
  json(res, 404, { error: { code: "not_found", message: `${resource} ${id} was not found.` } });
const catalog = (res, items) => json(res, 200, { items, count: items.length, nextCursor: null });
function deleted(res, field, id) {
  for (const [key, run] of runs) if (run[field] === id) runs.delete(key);
  res.writeHead(204);
  res.end();
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });

function matchRules(rules, input) {
  if (!rules.length) throw new Error("Unsupported rule or direction");
  let blocked = false;
  for (const { detector, on_match } of rules) {
    if (on_match?.action !== "block") throw new Error("Unsupported action");
    if (detector.ref === "text/keyword") {
      blocked ||= detector.parameters.detector_options.terms.some(term => input.toLowerCase().includes(term.toLowerCase()));
    } else if (detector.ref === "text/regex") {
      blocked ||= new RegExp(detector.parameters.expression).test(input);
    } else throw new Error("Unsupported detector");
  }
  return blocked;
}

function nativeResults({ tests, rules }) {
  if (!rules?.length || !tests?.length || rules.some(rule => rule.stages.some(phase =>
    !tests.some(t => t.required && t.kind === "rule_acceptance" && t.scope === "rule"
      && t.phase === phase && t.covered_rule_ids.includes(rule.id))))) {
    throw new Error("Each rule requires a native acceptance test in every configured direction");
  }
  const results = tests.map(test => {
    const applicable = rules.filter(rule => rule.stages.includes(test.phase)
      && (test.scope !== "rule" || test.covered_rule_ids.includes(rule.id)));
    const actualDecision = matchRules(applicable, test.content) ? "block" : "allow";
    return { caseId: test.id, phase: test.phase, inputContent: test.content, expectedDecision: test.expected_decision,
      actualDecision, passed: actualDecision === test.expected_decision };
  });
  return { results, status: results.every(r => r.passed) ? "passed" : "failed" };
}

function profileSuite(profile) {
  const cases = [], rules = [];
  for (const { policyId, policyVersion, enabledRuleIds, enabledRails } of profile.draftConfig.policyBindings) {
    const def = versions.get(policyId)?.get(policyVersion);
    if (!def) throw new Error("Missing pinned Policy");
    for (const rule of def.rules) if (enabledRuleIds.includes(rule.id)) {
      rules.push({ ...rule, stages: rule.stages.filter(phase => enabledRails.includes(phase)) });
    }
    for (const t of def.tests) {
      if (!enabledRails.includes(t.phase) || !t.covered_rule_ids.length ||
        !t.covered_rule_ids.every(id => enabledRuleIds.includes(id))) continue;
      cases.push({
        id: "policy-" + createHash("sha256").update(policyId + "\0" + t.id).digest("hex").slice(0, 24),
        phase: t.phase, content: t.content, expectedDecision: t.expected_decision, origin: "generated",
        excluded: false, guardrailId: profile.id, policyId, sourcePolicyId: policyId, sourcePolicyVersion: policyVersion, sourceCaseId: t.id,
      });
    }
  }
  return { cases, rules };
}
const publicRun = ({ results, ...meta }) => ({ ...meta, passed: results.filter(r => r.passed).length, failureReason: null });

const latestRun = id => [...runs.values()].reverse().find(run => run.policyId === id) ?? null;

// This route emulates the optional draft scan adapter, not a published Router.
// It never reads an expected label or changes a test suite.
function draftScan(body, res) {
  const { input, phase, policyId, revision, guardrailId, draftRevision } = body;
  if (typeof input !== "string" || !input.length || !["input", "output"].includes(phase) || !!policyId === !!guardrailId)
    return json(res, 422, { message: "Invalid draft scan" });
  const subject = policyId ? policies.get(policyId) : guardrails.get(guardrailId);
  if (!subject || (policyId ? subject.revision !== revision : subject.draftRevision !== draftRevision))
    return json(res, 409, { message: "Draft identity changed" });
  const bindings = policyId ? [{ policyId }] : subject.draftConfig.policyBindings;
  const rules = [];
  for (const binding of bindings) {
    const definition = policyId ? subject.definition : versions.get(binding.policyId)?.get(binding.policyVersion);
    if (!definition) return json(res, 409, { message: "Missing frozen Policy" });
    for (const rule of definition.rules) {
      if (rule.stages.includes(phase) && (policyId || (binding.enabledRails.includes(phase) && binding.enabledRuleIds.includes(rule.id)))) rules.push(rule);
    }
  }
  const blocked = matchRules(rules, input);
  return json(res, 200, { ...(policyId ? { policyId, revision } : { guardrailId, draftRevision }),
    phase, result: { outcome: blocked ? "blocked" : "cleared" } });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const path = url.pathname;
  const method = req.method ?? "GET";
  console.log(`${method} ${path}`);

  if (!path.startsWith(base)) return json(res, 404, { message: "Not found" });
  const route = path.slice(base.length) || "/";

  try {
    if (route === "/draft-scans" && method === "POST") return draftScan(await readBody(req), res);
    // Identity used by the demo actor resolution.
    if (route === "/account/identity" && method === "GET")
      return json(res, 200, { userId: "mock-nemo-user", role: "user", authentication: "session", effectivePermissions: { policies: "write", guardrails: "write" } });

    // Return every candidate. Workspace owns catalog deduplication. A draft
    // edit must not change the rule set advertised for a published version.
    if (route === "/policies" && method === "GET") {
      return catalog(res, [...policies.values()].map(({ id, definition, published_version: version }) => {
        const current = versions.get(id)?.get(version) ?? definition;
        return { id, name: current.metadata.name, version, rules: current.rules.map(({ id, stages }) => ({ id, stages })) };
      }));
    }
    let match = route.match(/^\/policies\/([^/]+)$/);
    if (match && method === "DELETE") {
      const id = decodeURIComponent(match[1]);
      if (!policies.has(id)) return missing(res, "Policy", id);
      for (const profile of guardrails.values()) {
        if (profile.draftConfig.policyBindings.some(binding => binding.policyId === id) ||
            profile.versions.some(v => v.plan.policy_bindings.some(binding => binding.policy_id === id)))
          return json(res, 409, { error: { code: "policy_in_use", message: "Policy is referenced by a Profile." } });
      }
      policies.delete(id);
      versions.delete(id);
      return deleted(res, "policyId", id);
    }

    // PUT/GET policy definition.
    match = route.match(/^\/policies\/([^/]+)\/definition$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (method === "PUT") {
        const body = await readBody(req);
        const existing = policies.get(id);
        const expected = Number(body?.expectedRevision ?? 0);
        if (existing && existing.revision !== expected)
          return json(res, 409, { message: "revision mismatch" });
        if (!existing && expected !== 0) return json(res, 409, { message: "revision mismatch" });
        const definition = body?.definition;
        if (definition?.metadata?.id !== id || typeof definition.metadata.name !== "string" || !Array.isArray(definition.rules))
          return json(res, 422, { message: "Invalid policy definition" });
        const saved = { id, definition, revision: expected + 1, maintainer: body.maintainer ?? null, source: "custom",
          createdAt: existing?.createdAt ?? new Date().toISOString(), published_version: existing?.published_version ?? null };
        policies.set(id, saved);
        return json(res, 200, saved);
      }
      if (method === "GET") {
        const existing = policies.get(id);
        return existing ? json(res, 200, existing) : missing(res, "Policy definition", id);
      }
    }

    // Start a policy definition test run.
    match = route.match(/^\/policies\/([^/]+)\/definition\/test-runs$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (method === "POST") {
        const policy = policies.get(id);
        if (!policy) return json(res, 404, { message: "policy not found" });
        const { results, status } = nativeResults(policy.definition);
        for (const row of results) Object.assign(row, {
          sourcePolicyId: id, sourcePolicyVersion: "draft-" + policy.revision, sourceCaseId: row.caseId,
          executionStatus: "complete",
        });
        const run = { id: `policy-report-${randomUUID()}`, policyId: id, revision: policy.revision, status, results, total: results.length, createdAt: new Date().toISOString() };
        runs.set(run.id, run);
        return json(res, 202, publicRun(run));
      }
    }

    // Poll a policy definition test run.
    match = route.match(/^\/policies\/([^/]+)\/definition\/test-runs\/([^/]+)$/);
    if (match && method === "GET") {
      const id = decodeURIComponent(match[1]);
      const runId = decodeURIComponent(match[2]);
      if (runId === "latest") return json(res, 200, latestRun(id) && publicRun(latestRun(id)));
      const run = runs.get(runId);
      return run?.policyId === id ? json(res, 200, publicRun(run)) : json(res, 404, { message: "run not found" });
    }

    // Native Controller reports expose summaries and immutable cases separately.
    match = route.match(/^\/test-runs\/([^/]+)(?:\/cases(?:\/(\d+))?)?$/);
    if (method === "GET" && match) {
      const run = runs.get(match[1]);
      if (!run) return json(res, 404, { message: "Run not found" });
      if (!route.includes("/cases")) return json(res, 200, publicRun(run));
      if (match[2]) {
        const row = run.results[Number(match[2])];
        return row ? json(res, 200, row) : json(res, 404, { message: "Case not found" });
      }
      const items = run.results.map(({ inputContent, ...summary }, ordinal) => ({ ordinal, ...summary }));
      return json(res, 200, { items, count: items.length, nextCursor: null });
    }
    match = route.match(/^\/guardrails\/([^/]+)\/(test-cases|test-runs)$/);
    if (match && (method === "GET" && match[2] === "test-cases" || method === "POST" && match[2] === "test-runs")) {
      const profile = guardrails.get(match[1]);
      if (!profile) return json(res, 404, { message: "Profile not found" });
      const { cases, rules } = profileSuite(profile);
      if (method === "GET") return json(res, 200, { items: cases, count: cases.length });
      await readBody(req);
      const results = cases.map(({ id, content, expectedDecision, phase, sourcePolicyId, sourcePolicyVersion, sourceCaseId }) => {
        const actualDecision = matchRules(rules.filter(r => r.stages.includes(phase)), content) ? "block" : "allow";
        return { caseId: id, expectedDecision, actualDecision, inputContent: content, phase, executionStatus: "complete", passed: actualDecision === expectedDecision,
          sourcePolicyId, sourcePolicyVersion, sourceCaseId };
      });
      const run = { id: randomUUID(), guardrailId: profile.id, subject: "draft", testModelRules: true, sourceDraftRevision: profile.draftRevision,
        status: results.every(r => r.passed) ? "passed" : "failed", total: results.length, results };
      runs.set(run.id, run);
      return json(res, 202, publicRun(run));
    }

    // Publish a policy definition.
    match = route.match(/^\/policies\/([^/]+)\/(?:definition\/)?publish$/);
    if (match && method === "POST") {
      const id = decodeURIComponent(match[1]);
      if (!policies.has(id)) return json(res, 404, { message: "policy not found" });
      const policy = policies.get(id);
      const body = await readBody(req);
      if (body?.expectedRevision !== policy.revision)
        return json(res, 409, { message: "Policy revision changed" });
      const latest = latestRun(id);
      if (latest?.status !== "passed" || latest.revision !== policy.revision)
        return json(res, 409, { code: "policy_validation_required" });
      const version = "mock-" + policy.revision;
      if (!versions.has(id)) versions.set(id, new Map());
      versions.get(id).set(version, structuredClone(policy.definition));
      policy.published_version = version;
      return json(res, 201, { id, version });
    }

    // Guardrail (Profile) resources.
    if (route === "/guardrails" && method === "GET") return catalog(res, [...guardrails.values()]);
    if (route === "/guardrails" && method === "POST") {
      const body = await readBody(req);
      const id = randomUUID();
      if (!body?.name || !Array.isArray(body.draftConfig?.policyBindings)) return json(res, 422, { message: "Invalid Profile" });
      const created = { ...body, id, draftRevision: 1, versions: [], status: "draft", origin: "local", createdAt: new Date().toISOString() };
      guardrails.set(id, created);
      return json(res, 200, created);
    }
    match = route.match(/^\/guardrails\/([^/]+)\/deletion-impact$/);
    if (match && method === "GET") {
      const id = decodeURIComponent(match[1]);
      if (!guardrails.has(id)) return missing(res, "Guardrail", id);
      // This loopback fixture has no application router or business traffic.
      return json(res, 200, { resourceId: id, activeRouterCount: 0, telemetryFresh: true,
        incomingRequestCount: 0, requiresSecondConfirmation: false });
    }
    match = route.match(/^\/guardrails\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const existing = guardrails.get(id);
      if (!existing) return missing(res, "Guardrail", id);
      if (method === "GET") return json(res, 200, existing);
      if (method === "DELETE") {
        await readBody(req);
        guardrails.delete(id);
        return deleted(res, "guardrailId", id);
      }
      if (method === "PATCH") {
        const body = await readBody(req);
        if (body?.expectedDraftRevision !== existing.draftRevision) return json(res, 409, { message: "Profile revision changed" });
        if (body.draftConfig && !Array.isArray(body.draftConfig.policyBindings)) return json(res, 422, { message: "Invalid Profile" });
        const saved = { ...existing, name: body.name ?? existing.name, draftConfig: body.draftConfig ?? existing.draftConfig,
          runtimeProfile: body.runtimeProfile ?? existing.runtimeProfile, draftRevision: existing.draftRevision + 1 };
        guardrails.set(id, saved);
        return json(res, 200, saved);
      }
    }
    match = route.match(/^\/guardrails\/([^/]+)\/publish$/);
    if (match && method === "POST") {
      const id = decodeURIComponent(match[1]);
      const existing = guardrails.get(id);
      if (!existing) return json(res, 404, { message: "guardrail not found" });
      const payload = await readBody(req);
      if (payload?.expectedDraftRevision !== existing.draftRevision)
        return json(res, 409, { message: "Profile revision changed" });
      const version = "mock-" + existing.draftRevision;
      if (!existing.versions.some(v => v.version === version)) {
        const policy_bindings = existing.draftConfig.policyBindings.map(binding => ({
          policy_id: binding.policyId, policy_version: binding.policyVersion,
          enabled_rule_ids: binding.enabledRuleIds ?? [], enabled_rails: binding.enabledRails ?? [],
        }));
        existing.versions.push({ version, status: "published", sourceDraftRevision: existing.draftRevision, plan: { policy_bindings } });
      }
      return json(res, 201, { guardrailId: id, version });
    }
    match = route.match(/^\/guardrails\/([^/]+)\/versions\/([^/]+)\/release$/);
    if (match && method === "POST") {
      const existing = guardrails.get(decodeURIComponent(match[1]));
      const version = decodeURIComponent(match[2]);
      const published = existing?.versions.find(v => v.version === version);
      if (!published) return json(res, 404, { message: "Profile version not found" });
      published.status = "ready";
      published.releasedAt ??= new Date().toISOString();
      return json(res, 200, { version, status: "ready" });
    }

    return json(res, 404, { message: `Unhandled mock route: ${method} ${route}` });
  } catch (error) {
    return json(res, 400, { message: error instanceof Error ? error.message : "Invalid request" });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Mock NeMo evaluation API on http://127.0.0.1:${server.address().port}${base}`);
});
