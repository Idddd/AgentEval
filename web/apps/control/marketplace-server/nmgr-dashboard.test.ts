import { describe, expect, it, vi } from "vitest";
import { dashboardTelemetry } from "./nmgr-dashboard";

const now = Date.parse("2026-11-28T12:00:00Z");
const profiles = [{ id: "local", remoteId: "guard&1" }];
const event = (id: string, decision = "allow", metadata: Record<string, unknown> = { findings: [], executionStatus: "complete" }) =>
  ({ id, guardrailId: "guard&1", direction: "incoming", occurredAt: new Date(now).toISOString(), decision, metadata });
const page = (items: unknown[], nextCursor: string | null = null) => Response.json({ items, count: items.length, nextCursor });
const url = (path: string) => new URL(path, "http://localhost");

describe("dashboard telemetry", () => {
  it("reads only bound profiles with a fixed time window, follows opaque cursors and counts actual checkpoints and findings", async () => {
    const get = vi.fn(async (path: string) => {
      const { pathname, searchParams } = url(path);
      expect(pathname).toBe("/telemetry/events");
      expect(searchParams.get("guardrailId")).toBe("guard&1");
      expect(searchParams.get("since")).toBe("2026-11-28T11:50:00.000Z");
      expect(searchParams.get("until")).toBe("2026-11-28T12:00:00.000Z");
      if (searchParams.has("cursor")) {
        expect(searchParams.get("cursor")).toBe("next+/=");
        return page([event("c", "block", { executionStatus: "error", findings: [
          { verdict: "matched", riskSeverity: "critical" }, { verdict: "unknown", riskSeverity: "high" },
          { verdict: "not_matched", riskSeverity: "critical" }, { verdict: "matched", riskSeverity: "low" },
        ] }), { ...event("routing", "error"), direction: "completion" }]);
      }
      return page([event("a"), event("b", "transform")], "next+/=");
    });
    const result = await dashboardTelemetry([...profiles, { id: "alias", remoteId: "guard&1" }], get, now);
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.metrics).toEqual({ runtimeConnected: true, traffic: 3, passed: 1, blocked: 1, modified: 1, errors: 1 });
    expect(result.profiles.local).toEqual({ critical: 1, warning: 1, metrics: result.metrics });
    expect(result.profiles.alias).toEqual(result.profiles.local);
    expect(result.issues).toEqual([]);
  });

  it("keeps known zero separate from missing bindings and forbidden scopes, without leaking upstream bodies", async () => {
    const get = vi.fn(async (path: string) => url(path).searchParams.get("guardrailId") === "guard&1"
      ? page([]) : new Response("PRIVATE TOKEN", { status: 403 }));
    const result = await dashboardTelemetry([...profiles, { id: "f5" }, { id: "denied", remoteId: "other" }], get, now);
    expect(get).toHaveBeenCalledTimes(2);
    expect(result.profiles.local?.metrics.traffic).toBe(0);
    expect(result.profiles.f5?.metrics.traffic).toBeNull();
    expect(result.profiles.denied?.critical).toBeNull();
    expect(result.metrics.traffic).toBeNull();
    expect(result.issues.join(" ")).toContain("403");
    expect(JSON.stringify(result)).not.toContain("PRIVATE TOKEN");
  });

  it.each(["wrong scope", "wrong time", "broken cursor", "missing cursor", "duplicate row", "page limit"])("withholds incomplete totals on %s", async reason => {
    let pages = 0;
    const get = vi.fn(async () => {
      pages++;
      const item = event(String(pages));
      if (reason === "wrong scope") return page([{ ...item, guardrailId: "private-profile" }]);
      if (reason === "wrong time") return page([{ ...item, occurredAt: new Date(now + 1).toISOString() }]);
      if (reason === "missing cursor") return Response.json({ items: [], count: 0 });
      if (reason === "duplicate row") return page([item, item]);
      return page([item], reason === "broken cursor" ? "repeat" : String(pages));
    });
    const result = await dashboardTelemetry(profiles, get, now);
    expect(result.metrics.traffic).toBeNull();
    expect(result.profiles.local?.warning).toBeNull();
    expect(result.issues.length).toBeGreaterThan(0);
    expect(pages).toBeLessThan(12);
  });

  it("leaves unmeasured outcomes, execution status and findings unknown", async () => {
    const result = await dashboardTelemetry(profiles, async () => page([event("x", "new-outcome", {})]), now);
    expect(result.profiles.local).toEqual({ critical: null, warning: null, metrics: {
      runtimeConnected: true, traffic: 1, passed: null, blocked: null, modified: null, errors: null,
    } });
  });

  it("does not make a project-wide telemetry request when no bound scope exists", async () => {
    const get = vi.fn(async () => page([]));
    const result = await dashboardTelemetry([], get, now);
    expect(get).not.toHaveBeenCalled();
    expect(result.metrics).toMatchObject({ runtimeConnected: false, traffic: null });
  });

  it("limits total scoped reads and prioritizes the expanded profile", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: "local-" + i, remoteId: "remote-" + i }));
    const get = vi.fn(async () => page([]));
    const result = await dashboardTelemetry(many, get, now, "local-39");
    expect(get).toHaveBeenCalledTimes(32);
    expect(result.profiles["local-39"]?.metrics.traffic).toBe(0);
    expect(result.profiles["local-38"]?.metrics.traffic).toBeNull();
    expect(result.metrics.traffic).toBeNull();
  });

  it("aggregates only policy execution spans from verified content-free event details", async () => {
    const get = vi.fn(async (path: string) => {
      if (url(path).pathname === "/telemetry/events") return page([event("a"), event("b", "block")]);
      expect(url(path).searchParams.get("includeContent")).toBe("false");
      const blocked = url(path).pathname.endsWith("/b");
      const span = { kind: "policy", policyId: "policy", status: "blocked", verdict: "matched", durationMs: blocked ? 6 : 4 };
      return Response.json(event(blocked ? "b" : "a", blocked ? "block" : "allow", { trace: [span, { ...span, kind: "action" }] }));
    });
    const result = await dashboardTelemetry(profiles, get, now, "local");
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.profiles.local?.policies).toEqual({ policy: { scans: 2, avgMs: 5, errors: 0, detected: 2, blocked: 1 } });
  });

  it.each(["missing trace", "wrong scope", "detail budget"])("keeps profile counts but omits partial policy counts on %s", async reason => {
    const events = Array.from({ length: reason === "detail budget" ? 100 : 1 }, (_, i) => event(String(i)));
    const get = vi.fn(async (path: string) => url(path).pathname === "/telemetry/events" ? page(events)
      : Response.json({ ...events[0], guardrailId: reason === "wrong scope" ? "other" : "guard&1" }));
    const result = await dashboardTelemetry(profiles, get, now, "local");
    expect(result.profiles.local?.metrics.traffic).toBe(events.length);
    expect(result.profiles.local?.policies).toBeUndefined();
    expect(result.issues.length).toBeGreaterThan(0);
    if (reason === "detail budget") expect(get).toHaveBeenCalledTimes(1);
  });

  it("keeps absent policy evidence unknown even when the checkpoint itself passed", async () => {
    const get = async (path: string) => url(path).pathname === "/telemetry/events" ? page([event("a")])
      : Response.json(event("a", "allow", { trace: [{ kind: "policy", policyId: "p", status: "observed" }] }));
    const result = await dashboardTelemetry(profiles, get, now, "local");
    expect(result.profiles.local?.policies?.p).toEqual({ scans: 1, avgMs: null, errors: 0, detected: null, blocked: 0 });
  });
});
