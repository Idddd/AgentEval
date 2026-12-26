import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { StoreError } from "./marketplace-db";
import { DeploymentError, upstreamFailure } from "./diagnostics";
import { logF5 } from "./f5-trace";
import type { UnifiedConfig } from "../src/features/business-demo/evaluation";

export type F5Configuration = { projectRuleSelection?: boolean; base: string; token: string; sourceId: string; adminIds: string[] };
export interface F5Remote { projectRuleSelection?: boolean; localPackageMock?: boolean; sourceId: string; adminIds: string[]; request(path: string, method?: string, body?: unknown): Promise<any> }
export type F5ScannerRef = { packageId?: string; id: string; version: string; direction: "request" | "response" | "both"; enabled: true; blocking: true; mode: "block" };
/** Accept the F5 UI origin or the documented /backend/v1 API base; return one canonical API base. */
export function normalizeF5Base(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.username || url.password || url.search || url.hash) return undefined;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!(url.protocol === "https:" || url.protocol === "http:" && local)) return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    if (path !== "" && !path.endsWith("/backend/v1")) return undefined;
    url.pathname = path === "" ? "/backend/v1" : path;
    return url.toString().replace(/\/+$/, "");
  } catch { return undefined; }
}
export function f5Configuration(env: NodeJS.ProcessEnv): F5Configuration | undefined {
  if (!env.F5_API_URL && !env.F5_API_TOKEN && !env.F5_API_TOKEN_FILE && env.MARKETPLACE_F5_ENABLED !== "true") return undefined;
  try {
    const base = normalizeF5Base(env.F5_API_URL ?? "");
    if (!base) throw new Error();
    const token = (env.F5_API_TOKEN_FILE ? readFileSync(env.F5_API_TOKEN_FILE, "utf8") : env.F5_API_TOKEN ?? "").trim();
    if (!token || /\s/.test(token)) throw new Error();
    const adminIds = (env.F5_PROJECT_ADMIN_IDS ?? "").split(",").map(x => x.trim()).filter(Boolean);
    return { base, token, adminIds, ...(env.F5_PROJECT_RULE_SELECTION_URL && normalizeF5Base(env.F5_PROJECT_RULE_SELECTION_URL) === base ? { projectRuleSelection: true } : {}), sourceId: createHash("sha256").update(base).digest("hex").slice(0, 16) };
  } catch { throw new DeploymentError("f5", "f5_config_invalid", "F5 configuration requires an HTTPS F5 URL (the /backend/v1 API base is added when omitted) and a server token. Check F5_API_URL and F5_API_TOKEN_FILE or F5_API_TOKEN."); }
}
export function createF5Client(config: F5Configuration, fetcher: typeof fetch = fetch): F5Remote {
  return { projectRuleSelection: config.projectRuleSelection === true, localPackageMock: new URL(config.base).origin === "http://127.0.0.1:18098", sourceId: config.sourceId, adminIds: config.adminIds, async request(path, method = "GET", body) {
    const catalogRead = method === "GET" && (path.startsWith("/ui/scanners?") ||
      /^\/ui\/scanners\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/projects(?:\?|$)/i.test(path));
    if (!catalogRead && !/^\/(scanners|scanner-packages|projects|scans)(?:\/|\?|$)/.test(path) || /[\\#]/.test(path) || path.includes("..")) throw new StoreError(422, "Invalid F5 resource path.");
    const requestId = randomUUID(), started = Date.now();
    const metadata = { requestId, sourceId: config.sourceId, method, path: path.split("?")[0] };
    logF5("f5_request_started", metadata);
    let status: number | undefined;
    try {
      let response: Response;
      try { response = await fetcher(`${config.base}${path}`, { method, redirect: "manual", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${config.token}`, Accept: "application/json", "X-Request-ID": requestId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); }
      catch (error) { throw new DeploymentError("f5", "f5_unreachable", "F5 connection failed or timed out. Check URL, DNS, network and TLS CA. Reconcile before retrying a write.", undefined, 502, error); }
      status = response.status;
      if (!response.ok) throw await upstreamFailure("f5", `f5_http_${response.status}`, `F5 request failed (${response.status}). Check permissions, configuration and backend logs.`, response);
      if (response.status === 204 && (method === "DELETE" || method === "PATCH" && path.startsWith("/projects/"))) {
        logF5("f5_request_completed", { ...metadata, status, durationMs: Date.now() - started, outcome: "success" });
        return {}; // The caller verifies the change by reading back the resource.
      }
      if (!response.headers.get("content-type")?.includes("application/json")) throw await upstreamFailure("f5", "f5_response_invalid", "F5 returned an incompatible response. Check F5_API_URL, gateway routing and API compatibility.", response);
      let result: unknown;
      try { result = await response.json(); } catch { throw new DeploymentError("f5", "f5_response_invalid", "F5 returned invalid JSON or the response body timed out. Reconcile before retrying a write.", undefined, 502); }
      logF5("f5_request_completed", { ...metadata, status, durationMs: Date.now() - started, outcome: "success" });
      return result;
    } catch (error) {
      logF5("f5_request_completed", { ...metadata, status, durationMs: Date.now() - started, outcome: "error",
        code: error instanceof DeploymentError ? error.code : "f5_unavailable", errorReference: error instanceof DeploymentError ? error.requestId : undefined });
      throw error;
    }
  } };
}
export function scannerBody(name: string, config: UnifiedConfig) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(config.versionName)) throw new StoreError(422, "F5 version names allow 1–100 letters, numbers, underscores or hyphens.");
  const words = config.content.split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  if (!config.content.trim() || config.scannerType === "keyword" && !words.length) throw new StoreError(422, "Enter detection content.");
  const native = config.scannerType === "keyword" ? { type: "keyword", words } : config.scannerType === "regex" ? { type: "regex", pattern: config.content } : { type: "custom", input: config.content, scanContext: "directional" };
  return { name, config: native, direction: config.direction, global: false, published: false,
    version: { name: config.versionName, description: config.versionDescription, published: false, push: false } };
}
export function mergeProjectConfig(original: Record<string, any>, refs: F5ScannerRef[]) {
  const existing = z.array(z.object({ id: z.string() }).passthrough()).parse(original.scanners ?? []);
  // The scanner itself owns its direction. Project config rows accept only these fields in observed F5 responses.
  const projectRef = ({ id, version, enabled, blocking, mode }: F5ScannerRef) => ({ id, version, enabled, blocking, mode });
  return { ...original, scanners: [
    ...existing.map(old => { const ref = refs.find(value => value.id === old.id); return ref ? { ...old, ...projectRef(ref) } : old; }),
    ...refs.filter(ref => !existing.some(old => old.id === ref.id)).map(projectRef),
  ] };
}
export function scanEvidence(raw: any, scannerId: string, version: string, phase: "input" | "output", expected: "allow" | "block", caseId: string) {
  const direction = phase === "input" ? "request" : "response";
  const results = z.array(z.object({ scannerId: z.string(), scannerVersionMeta: z.object({ id: z.string() }).nullish(), scanDirection: z.string(), outcome: z.string() }).passthrough()).parse(raw?.result?.scannerResults);
  const matches = results.filter(r => r.scannerId === scannerId && r.scanDirection === direction);
  const match = matches[0];
  if (matches.length !== 1 || match?.scannerVersionMeta?.id !== version || !["passed", "failed"].includes(match.outcome)) throw new StoreError(409, "F5 scan evidence is missing or does not match the exact Scanner version and direction.");
  const actualDecision = match.outcome === "passed" ? "allow" : "block";
  return { caseId, passed: actualDecision === expected, expectedDecision: expected, actualDecision, scannerId, version, scanDirection: direction, scanId: typeof raw.id === "string" ? raw.id : null };
}

/** A successful HTTP response alone does not establish vendor API compatibility. */
export async function probeF5(remote: F5Remote) {
  const result = await remote.request("/scanners");
  const inventory = result?.projectScanners?.scanners;
  const mapped = inventory && typeof inventory === "object" && !Array.isArray(inventory)
    ? Object.entries(inventory).map(([id, value]) => value && typeof value === "object" && "id" in value && value.id === id ? value : null)
    : undefined;
  const rows = result?.scanners ?? result?.items ?? mapped;
  if (!z.array(z.object({ id: z.string().min(1), name: z.string() })).safeParse(rows).success)
    throw new DeploymentError("f5", "f5_catalog_invalid", "F5 scanner list is incompatible. Check the /backend/v1 URL, gateway routing and F5 API version.", undefined, 502);
}
