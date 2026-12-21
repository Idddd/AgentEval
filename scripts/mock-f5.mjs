// Minimal mock of the F5 AI Security API used by the marketplace F5 client.
// Base URL: http://127.0.0.1:18098/backend/v1  (Bearer test-f5-token)
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.MOCK_F5_PORT ?? 18098);
const TOKEN = process.env.MOCK_F5_TOKEN ?? "test-f5-token";
const scanners = new Map();
const projects = new Map();
const packages = new Map();
const dataDir = new URL("../.dsh-run/", import.meta.url);
mkdirSync(dataDir, { recursive: true });
const state = new URL("f5-local-state.json", dataDir);
function save() {
  const tmp = new URL("f5-local-state.tmp", dataDir);
  writeFileSync(tmp, JSON.stringify([[...scanners], [...projects], [...packages]]));
  renameSync(tmp, state);
}

const now = () => new Date().toISOString();
const json = (res, status, body) => {
  if (res.req.method !== "GET" && status < 300) save();
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

function scanMatch(scanner, input) {
  const config = scanner.config ?? {};
  if (config.type === "keyword") return (config.words ?? []).some((word) => String(input).toLowerCase().includes(String(word).toLowerCase()));
  if (config.type === "regex") {
    try { return new RegExp(config.pattern, "i").test(input); } catch { return false; }
  }
  return /secret|password|api_key/i.test(input);
}

function createScanner(body) {
  const id = randomUUID();
  const versionId = randomUUID();
  const version = {
    id: versionId,
    name: body.version?.name ?? "v1",
    description: body.version?.description ?? "",
    published: false,
    createdAt: now(),
    direction: body.direction ?? "request",
  };
  const scanner = {
    id,
    name: body.name,
    description: body.description ?? "",
    direction: body.direction ?? "request",
    config: body.config ?? {},
    global: false,
    availability: { global: false, projectIds: [] },
    versionMeta: { id: version.id, name: version.name, published: false },
    versions: [version],
  };
  scanners.set(id, scanner);
  return scanner;
}

function viewScanner(scanner) {
  return {
    id: scanner.id,
    name: scanner.name,
    description: scanner.description,
    direction: scanner.direction,
    config: scanner.config,
    packageId: scanner.packageId ?? null,
    global: false,
    availability: scanner.availability,
    versionMeta: { ...scanner.versionMeta },
  };
}

function viewProject(project) {
  return {
    id: project.id,
    name: project.name,
    friendlyId: project.friendlyId,
    description: project.description ?? "",
    type: project.type ?? "app",
    deploymentStatus: project.deploymentStatus ?? "draft",
    config: {
      scanners: project.config?.scanners ?? [],
      providers: project.config?.providers ?? [],
      packages: project.config?.packages ?? [],
    },
  };
}

if (existsSync(state)) {
  const data = JSON.parse(readFileSync(state, "utf8"));
  [scanners, projects, packages].forEach((map, i) => {
    for (const [id, value] of data[i]) map.set(id, value);
  });
} else {
  const scanner = createScanner({
    name: "mock-password-scanner",
    description: "Seeded F5 scanner",
    direction: "request",
    config: { type: "keyword", words: ["password"] },
    version: { name: "v1", description: "seeded" },
  });
  scanner.versions[0].published = true;
  scanner.versionMeta.published = true;
  const packageMember = createScanner({
    name: "mock-packaged-guardrail",
    description: "Seeded package member guardrail",
    direction: "both",
    config: { type: "keyword", words: ["ssn"] },
    version: { name: "v1", description: "seeded package member" },
  });
  packageMember.versions[0].published = true;
  packageMember.versionMeta.published = true;
  const packageId = randomUUID();
  packages.set(packageId, {
    id: packageId,
    name: "mock-recommended-package",
    direction: "both",
    scannerIds: [packageMember.id],
    scannerCounts: { request: 1, response: 1 },
    source: { type: "vendor" },
    vendored: true,
  });
  packageMember.packageId = packageId;
  for (const name of ["test-guardrail-project", "dbs-customer-service-api", "lite-llm-test", "test-prompt-injection", "dbs-custom-test"]) {
  const projectId = randomUUID();
  projects.set(projectId, {
    id: projectId,
    name,
    friendlyId: name,
    description: "Seeded F5 project",
    type: "app",
    deploymentStatus: "draft",
    config: {
      scanners: [{ id: scanner.id, version: scanner.versions[0].id, direction: "request", enabled: true, blocking: true, mode: "block" }],
      providers: [],
      packages: [{ id: packageId, version: "latest", enabled: true }],
    },
  });
  }
  save();
}

// Screenshot replay. Only the first name and first version UUID were visible.
// Associations below are local test cases, not inferred UAT configuration.
const promptId = "01915be3-0e4e-70ca-9efb-ab1b1d7313ea";
const memberIds = [
  "019620d4-e065-7014-8f56-c1002045c205",
  "019620d5-12a6-702f-8660-cb0d069cb054",
  "019514eb-a704-7025-b7b2-eb1333853e8b",
  "019513f3-45f9-707b-aa90-8534d73229e8",
];
const accepted = Object.fromEntries(memberIds.map(id => [id, "2026-05-v2"]));
if (!packages.has(promptId)) {
  const common = { direction: "request", source: { type: "internal" }, vendored: true, availability: { global: true, projectIds: [] } };
  packages.set(promptId, { ...common, id: promptId, name: "Prompt injection package", scannerIds: memberIds, scannerCounts: { custom: 4 } });
  memberIds.forEach((id, i) => {
    const versionMeta = { id: i ? randomUUID() : "019fac40-3a1d-70e8-95e2-fa3b51f86204", name: accepted[id], published: true };
    scanners.set(id, { ...common, id, packageId: promptId, published: true,
      name: i ? "Mock prompt injection guardrail " + (i + 1) : "Prompt injection guardrail",
      config: { type: "custom", scanContext: "directional" }, versionMeta, versions: [versionMeta] });
  });
  for (const project of projects.values()) {
    if (["test-guardrail-project", "dbs-customer-service-api", "lite-llm-test", "test-prompt-injection"].includes(project.name)) {
      project.config.packages.push({ id: promptId, enabled: project.name !== "lite-llm-test" });
    }
    if (project.name === "dbs-custom-test") {
      project.config.packages.push({ id: promptId, enabled: true });
      project.config.scanners.push({ id: memberIds[0], version: scanners.get(memberIds[0]).versionMeta.id, direction: "request", enabled: true, blocking: true, mode: "block" });
    }
  }
  save();
}
for (const [index, id] of memberIds.entries()) {
  const rule = scanners.get(id);
  if (rule?.name === "Mock prompt injection scanner " + (index + 1))
    rule.name = "Mock prompt injection guardrail " + (index + 1);
}
// Repair only the old seeded binding that used a label without a package link.
for (const project of projects.values()) {
  if (project.name !== "dbs-custom-test") continue;
  const legacy = project.config.scanners.find(r => r.id === memberIds[0] && r.version === accepted[r.id] && r.enabled);
  if (!legacy || project.config.packages.some(p => p.id === promptId)) continue;
  project.config.packages.push({ id: promptId, enabled: true });
  legacy.version = scanners.get(legacy.id).versionMeta.id;
  legacy.mode = "block";
  save();
}
// Normalize legacy simulator data on read, without changing any other project.
for (const { config } of projects.values()) {
  for (const pkg of config.packages ?? []) {
    for (const member of pkg.members ?? []) {
      if (!config.scanners.some(r => r.id === member.id)) config.scanners.push(member);
    }
    delete pkg.members;
  }
}
function enabledRefs(project) {
  return project.config.scanners.filter(ref => {
    const group = scanners.get(ref.id)?.packageId;
    return ref.enabled === true && (!group || project.config.packages.some(p => p.id === group && p.enabled));
  });
}
const inventory = () => ({ scanners: Object.fromEntries([...scanners].map(([id, s]) => [id, { ...s, versions: undefined }])) });

createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const method = req.method ?? "GET";
  const path = url.pathname.replace(/^\/backend\/v1/, "") || "/";
  console.log(JSON.stringify({ time: now(), method, path }));
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: { message: "Invalid token" } });
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  if (raw) {
    try { body = JSON.parse(raw); } catch { return json(res, 400, { error: { message: "Invalid JSON" } }); }
  }
  try {
    // UAT catalog mixes custom rules and packages. Membership does not imply activation.
    if (method === "GET" && ["/ui/scanners", "/scanners"].includes(path) && url.searchParams.has("addedToProjectId")) {
      const project = projects.get(url.searchParams.get("addedToProjectId"));
      if (!project) return json(res, 404, { message: "Unknown project" });
      const groups = project.config.packages.map(p => packages.get(p.id)).filter(Boolean);
      const custom = project.config.scanners.map(r => scanners.get(r.id)).filter(s => s && !s.packageId).map(viewScanner);
      const source = url.searchParams.get("source");
      const all = source === "vendor" ? groups : source === "custom" ? custom : [...custom, ...groups];
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const end = start + Number(url.searchParams.get("limit") ?? 10);
      const expanded = source === "vendor" && url.searchParams.get("vendor") === "true" &&
        url.searchParams.get("includePackagedScanners") === "true";
      const items = all.slice(start, end).map(item => expanded ? item : { ...item, scannerIds: undefined });
      const ids = items.flatMap(item => item.scannerIds ?? []);
      return json(res, 200, { items, next: end < all.length ? String(end) : null,
        rollouts: { accepted: Object.fromEntries(ids.filter(id => accepted[id]).map(id => [id, accepted[id]])), pending: {} },
        ...(expanded ? {
          packagedScanners: Object.fromEntries(ids.filter(id => scanners.has(id)).map(id => [id, viewScanner(scanners.get(id))]))
        } : {}) });
    }
    // ---- scanners ----
    if (method === "GET" && path === "/scanners" && url.searchParams.has("project")) {
      const key = url.searchParams.get("project");
      const project = projects.get(key) ?? [...projects.values()].find(p => p.name === key);
      if (!project) return json(res, 404, { message: "Unknown project" });
      const scope = url.searchParams.get("projectScope") ?? "enabled";
      if (!["accessible", "added", "enabled"].includes(scope)) return json(res, 422, { message: "Unknown projectScope" });
      const visible = new Set((scope === "added" ? project.config.scanners : enabledRefs(project)).map(ref => ref.id));
      if (scope === "added") for (const group of project.config.packages)
        for (const id of packages.get(group.id)?.scannerIds ?? []) visible.add(id);
      const rows = Object.entries(inventory().scanners).filter(([id, s]) => scope === "accessible"
        ? s.availability?.global || s.availability?.projectIds?.includes(project.id) : visible.has(id));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const end = start + Math.min(100, Number(url.searchParams.get("limit") ?? 10));
      return json(res, 200, { projectScanners: { scanners: Object.fromEntries(rows.slice(start, end)) }, next: end < rows.length ? String(end) : null });
    }
    if (method === "GET" && path === "/scanners")
      return json(res, 200, { scanners: [...scanners.values()].filter(s => !s.packageId).map(viewScanner), next: null });
    if (method === "POST" && path === "/scanners") {
      const scanner = createScanner(body);
      return json(res, 200, { id: scanner.id, scanner: viewScanner(scanner) });
    }
    const versionMatch = /^\/scanners\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36})$/.exec(path);
    if (method === "PATCH" && versionMatch) {
      const scanner = scanners.get(versionMatch[1]);
      if (!scanner) return json(res, 404, { error: { message: "Scanner not found" } });
      const version = scanner.versions.find((v) => v.id === versionMatch[2]);
      if (!version) return json(res, 404, { error: { message: "Version not found" } });
      if (typeof body.published === "boolean") version.published = body.published;
      if (scanner.versionMeta.id === version.id) scanner.versionMeta.published = version.published;
      return json(res, 200, { version });
    }
    const scannerMatch = /^\/scanners\/([0-9a-f-]{36})(\/versions|\/access)?$/.exec(path);
    if (scannerMatch) {
      const scanner = scanners.get(scannerMatch[1]);
      if (!scanner) return json(res, 404, { error: { message: "Scanner not found" } });
      const tail = scannerMatch[2];
      if (method === "GET" && !tail) return json(res, 200, { scanner: viewScanner(scanner) });
      if (method === "GET" && tail === "/versions")
        return json(res, 200, { versions: scanner.versions.map((v) => ({ ...v })) });
      if (method === "PATCH" && tail === "/access") {
        scanner.availability = { global: !!body.global, projectIds: [...(body.projectIds ?? [])] };
        return json(res, 200, { scanner: viewScanner(scanner) });
      }
    }
    // ---- projects ----
    if (method === "GET" && path === "/scanner-packages")
      return json(res, 200, { items: [...packages.values()].map(({ id, name }) => ({ id, name })), next: null });
    const packageMatch = /^\/scanner-packages\/([0-9a-f-]{36})$/.exec(path);
    if (method === "GET" && packageMatch) {
      const pkg = packages.get(packageMatch[1]);
      if (!pkg) return json(res, 404, { error: { message: "Guardrail package not found" } });
      return json(res, 200, {
        package: { id: pkg.id, name: pkg.name, direction: pkg.direction, scannerIds: pkg.scannerIds, scannerCounts: pkg.scannerCounts, source: pkg.source, vendored: pkg.vendored },
        scanners: pkg.scannerIds.map((id) => scanners.get(id)).filter(Boolean).map(viewScanner),
      });
    }
    if (method === "GET" && path === "/projects")
      return json(res, 200, { projects: [...projects.values()].map((p) => ({ id: p.id, name: p.name })), next: null });
    if (method === "POST" && path === "/projects") {
      const project = {
        id: randomUUID(),
        name: body.name,
        friendlyId: body.friendlyId ?? body.name,
        description: body.description ?? "",
        type: body.type ?? "app",
        deploymentStatus: body.deploymentStatus ?? "draft",
        config: { scanners: [], providers: [], packages: [], ...(body.config ?? {}) },
        adminIds: body.adminIds,
      };
      projects.set(project.id, project);
      return json(res, 200, { id: project.id, project: viewProject(project) });
    }
    const nested = /^\/projects\/([0-9a-f-]{36})\/(scanners|scanner-packages\/([0-9a-f-]{36}))$/.exec(path);
    if (nested) {
      const project = projects.get(nested[1]);
      if (!project) return json(res, 404, { message: "Unknown project" });
      if (method === "POST" && nested[3]) {
        if (!packages.has(nested[3])) return json(res, 404, { message: "Unknown package" });
        const existing = project.config.packages.find(p => p.id === nested[3]);
        if (existing) existing.enabled = true;
        else project.config.packages.push({ id: nested[3], enabled: true });
        return json(res, 200, { message: "Guardrail Package added to the project" });
      }
      if (method === "GET" && nested[2] === "scanners") {
        const active = enabledRefs(project);
        return json(res, 200, { projectScanners: {
          configs: Object.fromEntries(active.map(r => [r.id, r])),
          forcedScanners: {},
          scanners: Object.fromEntries(active.map(r => [r.id, viewScanner(scanners.get(r.id))])),
        } });
      }
    }
    const projectMatch = /^\/projects\/([0-9a-f-]{36})$/.exec(path);
    if (projectMatch) {
      const project = projects.get(projectMatch[1]);
      if (!project) return json(res, 404, { error: { message: "Project not found" } });
      if (method === "GET") return json(res, 200, { project: viewProject(project) });
      if (method === "PATCH") {
        const bindings = new Map(project.config.scanners.map(r => [r.id, r]));
        for (const row of body.config?.scanners ?? []) {
          const version = scanners.get(row.id)?.versions.find(v => v.name === row.version);
          if (!version || typeof row.enabled !== "boolean")
            return json(res, 422, { message: "Expected version name and enabled flag" });
          if (!row.enabled) bindings.delete(row.id);
          else bindings.set(row.id, { blocking: true, mode: "block", ...bindings.get(row.id), ...row, version: version.id });
        }
        const config = { ...project.config, ...body.config, scanners: [...bindings.values()] };
        if (config.packages.some(p => "members" in p || !packages.has(p.id)) ||
            config.scanners.some(r => {
              const group = scanners.get(r.id)?.packageId;
              return group && r.enabled && !config.packages.some(p => p.id === group && p.enabled);
            })) return json(res, 422, { message: "Invalid project Guardrail configuration" });
        if (body.deploymentStatus === "deployed") {
          const refs = enabledRefs({ config });
          if (!refs.length || !refs.every(r => scanners.get(r.id)?.versions.some(v => v.id === r.version && v.published)))
            return json(res, 409, { error: { message: "Published versions required" } });
          project.deploymentStatus = "deployed";
        }
        project.config = config;
        return json(res, 200, { message: "Project updated" });
      }
    }
    // ---- scans ----
    if (method === "POST" && path === "/scans") {
      const project = projects.get(body.project);
      if (!project) return json(res, 404, { error: { message: "Project not found" } });
      const scannerResults = enabledRefs(project).map((ref) => {
        const scanner = scanners.get(ref.id);
        const matched = scanner ? scanMatch(scanner, String(body.input ?? "")) : false;
        return {
          scannerId: ref.id,
          scannerName: scanner?.name,
          scannerVersionMeta: { id: ref.version },
          scanDirection: body.scanDirection ?? "request",
          outcome: matched ? "failed" : "passed",
        };
      });
      return json(res, 200, { id: randomUUID(), result: { scannerResults } });
    }
    return json(res, 404, { error: { message: `No mock route for ${method} ${path}` } });
  } catch (error) {
    return json(res, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`mock F5 listening on http://127.0.0.1:${PORT}/backend/v1`));
