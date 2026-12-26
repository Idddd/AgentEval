import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("catalog exposes draft and published resources, including references that prevent cleanup", async t => {
  const server = spawn(process.execPath, [fileURLToPath(new URL("./mock-nemo-evaluation.mjs", import.meta.url)), "0"], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  t.after(() => server.kill());
  const lines = createInterface({ input: server.stdout });
  const [message] = await once(lines, "line", { signal: AbortSignal.timeout(8000) });
  const base = message.match(/http:\/\/127\.0\.0\.1:\d+\/api\/v1/)[0];
  async function request(path, method = "GET", body, status = 200) {
    const response = await fetch(base + path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    const text = await response.text();
    assert.equal(response.status, status, method + " " + path + " " + text);
    if (status === 204) return assert.equal(text, "");
    return JSON.parse(text);
  }
  const id = "mp-policy", policy = "/policies/" + id;
  const definition = {
    metadata: { id, name: "Secret marker" },
    rules: [{ id: "control", stages: ["input"], on_match: { action: "block" },
      detector: { ref: "text/keyword", parameters: { detector_options: { terms: ["SECRET"] } } } }],
    tests: [{ id: "positive", phase: "input", content: "SECRET", expected_decision: "block",
      kind: "rule_acceptance", scope: "rule", covered_rule_ids: ["control"], required: true }],
  };
  const created = await request(policy + "/definition", "PUT", { definition, expectedRevision: 0 });
  assert.equal(created.published_version, null);
  assert.deepEqual(await request(policy + "/definition"), created);
  assert.equal((await request("/policies")).count, 1);
  await request(policy + "/definition/test-runs", "POST", {}, 202);
  const { version } = await request(policy + "/definition/publish", "POST", { expectedRevision: 1 }, 201);
  const edited = await request(policy + "/definition", "PUT", { definition: { ...definition, rules: [] }, expectedRevision: 1 });
  assert.equal(edited.published_version, version);
  assert.deepEqual((await request("/policies")).items[0].rules, [{ id: "control", stages: ["input"] }]);

  const binding = { policyId: id, policyVersion: version, enabledRuleIds: ["control"], enabledRails: ["input"] };
  const profile = await request("/guardrails", "POST", { name: "MP profile", draftConfig: { policyBindings: [binding] } });
  const path = "/guardrails/" + profile.id;
  assert.equal((await request(policy, "DELETE", undefined, 409)).error.code, "policy_in_use");
  const release = await request(path + "/publish", "POST", { expectedDraftRevision: 1 }, 201);
  await request(path + "/versions/" + release.version + "/release", "POST", {});
  await request(path, "PATCH", { draftConfig: { policyBindings: [] }, expectedDraftRevision: 1 });
  const frozen = (await request("/guardrails")).items[0].versions[0];
  assert.equal(frozen.status, "ready");
  assert.equal(frozen.sourceDraftRevision, 1);
  assert.equal(frozen.plan.policy_bindings[0].policy_id, id);
  assert.equal((await request(policy, "DELETE", undefined, 409)).error.code, "policy_in_use");
  assert.equal((await request(path + "/deletion-impact")).resourceId, profile.id);
  await request(path, "DELETE", { reason: "Test cleanup", confirmRecentTraffic: false }, 204);
  assert.deepEqual((await request(path, "GET", undefined, 404)).error,
    { code: "not_found", message: "Guardrail " + profile.id + " was not found." });
  await request(policy, "DELETE", undefined, 204);
  assert.deepEqual((await request(policy + "/definition", "GET", undefined, 404)).error,
    { code: "not_found", message: "Policy definition " + id + " was not found." });
  assert.equal((await request("/guardrails")).count, 0);
  assert.equal((await request("/policies")).count, 0);
});
