import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const token = randomUUID();
let server, base;
before(async () => {
  server = spawn(process.execPath, [fileURLToPath(new URL("./mock-f5.mjs", import.meta.url))], {
    env: { ...process.env, MOCK_F5_PORT: "0", MOCK_F5_TOKEN: token },
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const lines = createInterface({ input: server.stdout });
  const [message] = await once(lines, "line", { signal: AbortSignal.timeout(8000) });
  base = message.match(/http:\/\/127\.0\.0\.1:\d+\/backend\/v1/)[0];
});
after(() => server?.kill());

async function request(path, method = "GET", body, status = 200, key = token) {
  const response = await fetch(base + path, {
    method, body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
  });
  const data = await response.json();
  assert.equal(response.status, status, method + " " + path + " " + JSON.stringify(data));
  return data;
}
const newProject = (name, deploymentStatus = "draft") =>
  request("/projects", "POST", { name, friendlyId: randomUUID(), type: "app", deploymentStatus });

test("reverse references protect attached and granted Guardrails until their projects are removed", async () => {
  const { scanner } = await request("/scanners", "POST", { name: "private rule" });
  assert.equal(scanner.vendored, false);
  assert.deepEqual(scanner.availability, { global: false, projectIds: [] });
  assert.ok(scanner.versionMeta.id);
  const rule = "/scanners/" + scanner.id, refs = "/ui" + rule + "/projects";
  const a = await newProject("sandbox"), b = await newProject("independent");
  await request("/projects/" + a.id + rule, "POST");
  assert.equal((await request(refs)).items[0].id, a.id);
  await request(rule, "DELETE", undefined, 409);
  await request(rule + "/access", "PATCH", { global: false, projectIds: [a.id, b.id] });
  const first = await request(refs + "?limit=1");
  assert.equal(first.total, 2);
  assert.equal(first.items[0].id, a.id);
  assert.equal((await request(refs + "?cursor=" + first.next)).items[0].id, b.id);
  await request(rule, "DELETE", undefined, 409);
  assert.deepEqual(await request("/projects/" + a.id, "DELETE"), { message: "Project deleted" });
  assert.deepEqual(await request("/projects/" + a.id, "GET", undefined, 404), { message: "Project not found" });
  assert.deepEqual((await request(rule)).scanner.availability.projectIds, [b.id]);
  assert.equal((await request(refs)).items[0].id, b.id);
  await request(rule, "DELETE", undefined, 409);
  await request("/projects/" + b.id, "DELETE");
  assert.deepEqual(await request(refs), { items: [], total: 0, next: null });
  await request(rule, "DELETE", undefined, 401, "invalid");
  assert.deepEqual(await request(rule, "DELETE"), { message: "Guardrail deleted" });
  assert.deepEqual(await request(rule, "GET", undefined, 404), { message: "Guardrail not found" });
  await request(refs, "GET", undefined, 404);
});

test("protects built-in Guardrails, projects without ownership proof and live projects", async () => {
  const { items } = await request("/scanner-packages");
  const { scanners } = await request("/scanner-packages/" + items[0].id);
  assert.equal(scanners[0].vendored, true);
  await request("/scanners/" + scanners[0].id, "DELETE", undefined, 403);
  const seed = (await request("/projects")).projects[0];
  await request("/projects/" + seed.id, "DELETE", undefined, 403);
  const live = await newProject("live", "live");
  await request("/projects/" + live.id, "DELETE", undefined, 409);
  assert.equal((await request("/projects/" + live.id)).project.deploymentStatus, "live");
});

test("invalid mock regexes do not quietly produce passing scan evidence", async () => {
  await request("/scanners", "POST", { name: "Invalid regex", config: { type: "regex", pattern: "[" } }, 422);
});

test("promotes the tested Profile in place and scans only the requested direction", async () => {
  const project = await newProject("Profile candidate");
  const path = "/projects/" + project.id;
  const rules = [];
  for (const direction of ["request", "response", "both"]) {
    const { scanner } = await request("/scanners", "POST", {
      name: "Rule " + direction, direction, config: { type: "keyword", words: ["secret"] },
    });
    await request("/scanners/" + scanner.id + "/versions/" + scanner.versionMeta.id, "PATCH", { published: true, push: false });
    await request(path + "/scanners/" + scanner.id, "POST");
    rules.push({ id: scanner.id, enabled: true, version: scanner.versionMeta.name });
  }
  await request(path, "PATCH", { config: { scanners: rules } });
  const before = (await request(path)).project;
  assert.equal(before.deploymentStatus, "draft");
  const scan = async scanDirection => (await request("/scans", "POST", {
    project: project.id, input: "secret", scanDirection,
  })).result.scannerResults.map(row => row.scannerId);
  assert.deepEqual(await scan("request"), [rules[0].id, rules[2].id]);
  await request(path, "PATCH", { deploymentStatus: "deployed" }, 422);
  await request(path, "PATCH", { deploymentStatus: "live" });
  assert.deepEqual((await request(path)).project, { ...before, deploymentStatus: "live" });
  assert.deepEqual(await scan("response"), [rules[1].id, rules[2].id]);
  assert.ok(!(await request("/projects?deploymentStatus=draft")).projects.some(p => p.id === project.id));
  assert.ok((await request("/projects?deploymentStatus=live")).projects.some(p => p.id === project.id));
  await request(path, "DELETE", undefined, 409);
});
