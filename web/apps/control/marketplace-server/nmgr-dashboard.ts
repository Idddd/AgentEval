import { z } from "zod";

const windowMs = 10 * 60_000;
const pageSize = 200;
const maxPages = 5;
const maxScopes = 32;
const maxDetailReads = 24;
const concurrency = 4;
const counts = ["traffic", "passed", "blocked", "modified", "errors"] as const;
type Get = (path: string) => Promise<Response>;
type Count = number | null;
type Metrics = { runtimeConnected: boolean } & Record<(typeof counts)[number], Count>;
type Policy = { scans: number; avgMs: Count; errors: Count; detected: Count; blocked: Count };
type Summary = { critical: Count; warning: Count; metrics: Metrics; policies?: Record<string, Policy> };

const record = z.record(z.string(), z.unknown());
const eventSchema = z.object({
  id: z.string().min(1), guardrailId: z.string(), occurredAt: z.string(),
  direction: z.enum(["incoming", "outgoing", "completion"]), decision: z.string().min(1), metadata: record,
});
type Event = z.infer<typeof eventSchema>;
const pageSchema = z.object({
  items: z.array(eventSchema).max(pageSize), count: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).max(2048).nullable(),
});
const findings = z.array(z.object({ verdict: z.string(), riskSeverity: z.unknown().optional() }));
const trace = z.array(z.object({
  kind: z.string(), policyId: z.unknown().optional(), durationMs: z.unknown().optional(),
  status: z.unknown().optional(), verdict: z.unknown().optional(),
}));

function metrics(runtimeConnected: boolean): Metrics {
  const n = runtimeConnected ? 0 : null;
  return { runtimeConnected, traffic: n, passed: n, blocked: n, modified: n, errors: n };
}

// Unknown evidence for one checkpoint makes its aggregate unknown for the entire window.
const add = (sum: Count, value: Count): Count => sum === null || value === null ? null : sum + value;
class TelemetryIssue extends Error {}
async function read(get: Get, path: string) {
  const response = await get(path);
  if (response.status === 403) throw new TelemetryIssue("NeMo telemetry returned HTTP 403. Check runtime:read for the active project.");
  if (!response.ok) throw new TelemetryIssue(`NeMo telemetry returned HTTP ${response.status}.`);
  return response.json() as Promise<unknown>;
}
const issueText = (error: unknown) => error instanceof TelemetryIssue ? error.message : "NeMo telemetry is unavailable or returned an invalid response.";

async function checkpoints(remoteId: string, get: Get, now: number) {
  const start = now - windowMs;
  const query = new URLSearchParams({ guardrailId: remoteId, since: new Date(start).toISOString(), until: new Date(now).toISOString(), limit: String(pageSize) });
  const events: Event[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  for (let index = 0; index < maxPages; index++) {
    const page = pageSchema.parse(await read(get, `/telemetry/events?${query}`));
    if (page.items.length !== page.count) throw new TelemetryIssue("NeMo returned an incomplete telemetry page.");
    for (const event of page.items) {
      const at = Date.parse(event.occurredAt);
      if (event.guardrailId !== remoteId || !Number.isFinite(at) || at < start || at > now || ids.has(event.id))
        throw new TelemetryIssue("NeMo returned inconsistent scoped telemetry.");
      ids.add(event.id);
      // Controller call-completion failures are separate from Runner scan checkpoints.
      if (event.direction !== "completion") events.push(event);
    }
    if (page.nextCursor === null) return events;
    if (!page.count || cursors.has(page.nextCursor)) throw new TelemetryIssue("NeMo telemetry pagination did not advance.");
    cursors.add(page.nextCursor);
    query.set("cursor", page.nextCursor);
  }
  throw new TelemetryIssue("The 10-minute telemetry window exceeds the dashboard event limit.");
}

const enforcement: Record<string, "passed" | "blocked" | "modified"> = {
  allow: "passed", allowed: "passed", pass: "passed", passed: "passed",
  block: "blocked", blocked: "blocked", deny: "blocked", denied: "blocked", rejected: "blocked",
  transform: "modified", transformed: "modified", redacted: "modified", rewritten: "modified", intervene: "modified", intervened: "modified",
};
const failures = new Set(["error", "failed", "failure", "timeout", "timed_out"]);
function summarize(events: Event[]): Summary {
  const summary: Summary = { critical: 0, warning: 0, metrics: metrics(true) };
  summary.metrics.traffic = events.length;
  for (const event of events) {
    const decision = event.decision.toLowerCase();
    if (Object.hasOwn(enforcement, decision)) {
      const key = enforcement[decision]!;
      summary.metrics[key] = add(summary.metrics[key], 1);
    } else if (!failures.has(decision)) {
      summary.metrics.passed = summary.metrics.blocked = summary.metrics.modified = null;
    }
    const status = event.metadata.executionStatus;
    summary.metrics.errors = add(summary.metrics.errors, status === "error" || status === "timeout" ? 1
      : ["complete", "bypassed", "degraded"].includes(String(status)) ? 0 : null);
    const evidence = findings.safeParse(event.metadata.findings);
    if (!evidence.success) {
      summary.critical = summary.warning = null;
      continue;
    }
    for (const finding of evidence.data) {
      if (finding.verdict !== "matched" && finding.verdict !== "unknown") continue;
      if (finding.riskSeverity === "critical") summary.critical = add(summary.critical, 1);
      if (finding.riskSeverity === "high") summary.warning = add(summary.warning, 1);
    }
  }
  return summary;
}

async function policySummary(events: Event[], get: Get) {
  if (events.length > maxDetailReads) throw new TelemetryIssue("Policy metrics exceed the 10-minute event detail limit.");
  const policies = new Map<string, Policy>();
  for (let offset = 0; offset < events.length; offset += concurrency) {
    const batch = events.slice(offset, offset + concurrency);
    const details = await Promise.all(batch.map(async event => {
      if (event.id === "." || event.id === "..") throw new TelemetryIssue("Invalid NeMo event identity.");
      const detail = eventSchema.parse(await read(get, `/telemetry/events/${encodeURIComponent(event.id)}?includeContent=false`));
      if (detail.id !== event.id || detail.guardrailId !== event.guardrailId || detail.occurredAt !== event.occurredAt
        || detail.direction !== event.direction || detail.decision !== event.decision)
        throw new TelemetryIssue("NeMo returned mismatched policy trace evidence.");
      const steps = trace.safeParse(detail.metadata.trace);
      if (!steps.success || (!steps.data.length && event.metadata.executionStatus !== "bypassed"))
        throw new TelemetryIssue("Policy trace evidence is unavailable for part of this window.");
      return { event, steps: steps.data };
    }));
    for (const { event, steps } of details) {
      for (const step of steps) {
        if (step.kind !== "policy") continue;
        if (typeof step.policyId !== "string" || !step.policyId) throw new TelemetryIssue("NeMo returned a policy span without an identity.");
        const stats = policies.get(step.policyId) ?? { scans: 0, avgMs: 0, errors: 0, detected: 0, blocked: 0 };
        stats.scans++;
        stats.avgMs = add(stats.avgMs, typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0 ? step.durationMs : null);
        const knownStatus = ["passed", "blocked", "modified", "error", "observed", "needs_context", "uncertain"].includes(String(step.status));
        stats.errors = add(stats.errors, step.status === "error" || step.verdict === "error" ? 1 : knownStatus ? 0 : null);
        stats.detected = add(stats.detected, step.verdict === "matched" ? 1 : ["not_matched", "unknown", "error"].includes(String(step.verdict)) ? 0 : null);
        // A monitor-mode Policy can record a block that the Profile did not enforce.
        stats.blocked = add(stats.blocked, event.decision === "block" && step.status === "blocked" ? 1 : knownStatus ? 0 : null);
        policies.set(step.policyId, stats);
      }
    }
  }
  for (const stats of policies.values()) if (stats.avgMs !== null) stats.avgMs /= stats.scans;
  return Object.fromEntries(policies);
}

export async function dashboardTelemetry(profiles: { id: string; remoteId?: string | undefined }[], get: Get, now = Date.now(), detailProfile?: string) {
  const remoteIds = [...new Set(profiles.flatMap(profile => profile.remoteId ? [profile.remoteId] : []))];
  const selected = profiles.find(profile => profile.id === detailProfile)?.remoteId;
  const scopes = selected ? [selected, ...remoteIds.filter(id => id !== selected)] : remoteIds;
  const results = new Map<string, Summary>();
  const issues = new Set<string>();
  if (scopes.length > maxScopes) issues.add("The number of bound Profiles exceeds the dashboard read limit.");
  for (let offset = 0; offset < Math.min(scopes.length, maxScopes); offset += concurrency) {
    await Promise.all(scopes.slice(offset, offset + concurrency).map(async remoteId => {
      try {
        const events = await checkpoints(remoteId, get, now);
        const summary = summarize(events);
        results.set(remoteId, summary);
        if (remoteId === selected) summary.policies = await policySummary(events, get);
      } catch (error) { issues.add(issueText(error)); }
    }));
  }
  const unknown: Summary = { critical: null, warning: null, metrics: metrics(false) };
  const byProfile: Record<string, Summary> = Object.fromEntries(profiles.map(profile => [profile.id, results.get(profile.remoteId ?? "") ?? unknown]));
  const covered = profiles.length > 0 && profiles.every(profile => profile.remoteId && results.has(profile.remoteId));
  const total = metrics(covered);
  if (covered) for (const { metrics: scope } of results.values()) for (const key of counts) total[key] = add(total[key], scope[key]);
  return { metrics: total, profiles: byProfile, issues: [...issues] };
}
