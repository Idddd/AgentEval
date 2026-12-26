import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const version = JSON.parse(read("web/package.json")).version;
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const lock = JSON.parse(read("web/package-lock.json"));
for (const entry of [JSON.parse(read("web/apps/control/package.json")), lock, lock.packages[""], lock.packages["apps/control"]]) {
  assert.equal(entry.version, version, "Version mismatch for " + entry.name);
}
const chart = read("deploy/helm/tali-ui-demo/Chart.yaml");
assert.equal(chart.match(/^version: (.+)$/m)?.[1], version, "Chart version mismatch");
assert.equal(chart.match(/^appVersion: (.+)$/m)?.[1], JSON.stringify(version), "Chart appVersion mismatch");
const image = read("deploy/values.uat.example.yaml").match(/^image:\r?\n(?:[ \t]+.*\r?\n)*?  tag: (.+)$/m);
assert.equal(image?.[1], JSON.stringify(version), "UAT image tag mismatch");
if (process.argv[2]) {
  if (process.argv[2] !== "--release") assert.equal(process.argv[2], "v" + version, "Release tag mismatch");
  assert.ok(read("docs/uat/v" + version + "-release-validation.md").trim(), "Missing release verification");
}
console.log(version);
