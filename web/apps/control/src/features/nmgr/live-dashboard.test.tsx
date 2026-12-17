/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveDashboard } from "./live-dashboard";
import type { Entity } from "./model";
import type { NmgrActor } from "../../../marketplace-server/nmgr";

const author: NmgrActor = { id: "author", name: "Author", role: "User", unit: "ISS" };
const headers = { "Content-Type": "application/json", "X-Marketplace-Role": "User", "X-Marketplace-Connection": "connection-revision" };
function entity(id: string, kind: Entity["kind"], unit = "ISS"): Entity {
  return { id, kind, name: id, unit, provider: "NeMo", description: "", location: "ALL", custodian: "", approver: "", mandatory: false,
    status: "DEPLOYED", version: 1, deployed: 1, updated: "2026-11-01T00:00:00Z", policies: [], refs: [], deployedRefs: [],
    attributes: { bu: "", agent: "", data: "" }, runs: [], mode: "Normal", threshold: 5 };
}
const profile = { ...entity("local-profile", "Profile"), deployedRefs: ["local-policy"] };
const props = {
  state: { entities: [profile, entity("local-policy", "Guardrail"), entity("other-profile", "Profile", "RMG")], audit: [] },
  bindings: { "local-profile@1": { publishedRefs: { "local-policy": { policyId: "pinned-policy", policyVersion: "v1", enabledRuleIds: [], enabledRails: [] } } } },
  actor: author, headers, refresh: 0, onOpen: vi.fn(), onCreate: vi.fn(),
};
const metrics = { runtimeConnected: true, traffic: 12, passed: 8, blocked: 4, modified: 0, errors: null };
const settings = { mode: "monitor", appliedMode: "enforce", ready: false, status: "partial", generation: 7, applied: 2, total: 3 };
const summary = { counts: { profiles: 2, guardrails: 1 }, metrics, issues: [], profiles: {
  [profile.id]: { metrics, critical: 1, warning: 2, policies: { "pinned-policy": { scans: 4, avgMs: 11.5, errors: null, detected: 3, blocked: 1 } } },
} };
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("reads scoped telemetry and pinned policy spans with past-tense outcome labels", async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(init?.headers).toEqual(headers);
    return Response.json(url.endsWith("/protection-mode") ? { profileId: profile.id, settings, proposals: [] } : summary);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<LiveDashboard {...props} />);
  const scans = screen.getByRole("region", { name: "In Last 10 Minutes" });
  expect(await within(scans).findByText("12")).toBeTruthy();
  expect(within(scans).getByText("Passed: 8")).toBeTruthy();
  expect(within(scans).getByText("33.33 %")).toBeTruthy();
  expect(within(scans).getByText("Blocked: 4")).toBeTruthy();
  expect(within(scans).getByText("Modified: 0")).toBeTruthy();
  expect(within(scans).getByText("Errors: —")).toBeTruthy();
  expect(within(scans).queryByText("Pass: 8")).toBeNull();
  expect(within(scans).queryByText("Block: 4")).toBeNull();
  expect(within(scans).queryByText("Modify: 0")).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/nmgr/v1/dashboard/summary"]);
  fireEvent.change(screen.getByLabelText("Control Unit"), { target: { value: "ISS" } });
  expect(screen.queryByRole("button", { name: "other-profile" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View protection mode for local-profile" }));
  const card = await screen.findByRole("article", { name: "local-policy" });
  expect(await within(card).findByText("11.5 ms")).toBeTruthy();
  expect(within(card).getByText("75.00 %")).toBeTruthy();
  expect(within(card).getAllByText("—").length).toBeGreaterThan(0);
  const mode = within(screen.getByRole("region", { name: "Profile protection mode" }));
  expect((await mode.findByText("Desired mode")).nextElementSibling?.textContent).toBe("Monitoring");
  expect(mode.getByText("Applied mode").nextElementSibling?.textContent).toBe("Preventing");
  expect(mode.getByText("partial")).toBeTruthy();
  expect(mode.queryByRole("button", { name: "Request mode change" })).toBeNull();
  expect(fetcher.mock.calls.map(([url]) => url)).toContain("/api/nmgr/v1/dashboard/summary?unit=ISS&detailProfile=local-profile");
});

it("discards late responses from a previous unit and falls back to visible counts on read failure", async () => {
  let resolve!: (response: Response) => void;
  let offline = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("unit=ISS")) return new Promise<Response>(done => { resolve = done; });
    if (offline) return Response.json({ error: { message: "Metrics offline" } }, { status: 503 });
    return Response.json(summary);
  }));
  const view = render(<LiveDashboard {...props} />);
  const profiles = () => within(screen.getByRole("region", { name: "Deployed Protection" })).getByText("Profiles").nextElementSibling?.textContent;
  await waitFor(() => expect(profiles()).toBe("2"));
  fireEvent.change(screen.getByLabelText("Control Unit"), { target: { value: "ISS" } });
  expect(profiles()).toBe("1");
  fireEvent.change(screen.getByLabelText("Control Unit"), { target: { value: "RMG" } });
  await waitFor(() => expect(profiles()).toBe("2"));
  await act(async () => resolve(Response.json({ ...summary, counts: { profiles: 999, guardrails: 1 } })));
  expect(screen.queryByText("999")).toBeNull();
  expect(profiles()).toBe("2");
  offline = true;
  view.rerender(<LiveDashboard {...props} refresh={1} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Metrics offline");
  expect(profiles()).toBe("1");
  expect(screen.getByRole("button", { name: "other-profile" })).toBeTruthy();
});

it("polls without overlapping reads and cancels the outstanding request when leaving the dashboard", async () => {
  vi.useFakeTimers();
  let finish!: (response: Response) => void;
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", fetcher);
  const view = render(<LiveDashboard {...props} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => finish(Response.json({ ...summary, counts: { profiles: 5, guardrails: 1 } })));
  expect(within(screen.getByRole("region", { name: "Deployed Protection" })).getByText("Profiles").nextElementSibling?.textContent).toBe("5");
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const signal = fetcher.mock.calls[1]?.[1]?.signal;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  await act(async () => finish(Response.json(summary)));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("submits a generation-bound proposal and offers review only to the independent unit approver", async () => {
  let proposal: { id: string; mode: string; reason: string; expectedGeneration: number; requestedBy: string; status: string } | undefined;
  const commands: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/protection-mode")) return Response.json(summary);
    if (init?.method === "POST") {
      const command = JSON.parse(String(init.body));
      commands.push(command);
      if (command.action === "propose") proposal = { id: "proposal-id", mode: command.mode, reason: command.reason, expectedGeneration: command.expectedGeneration, requestedBy: author.id, status: "pending" };
      else proposal!.status = "submitted";
    }
    return Response.json({ profileId: profile.id, settings: { ...settings, ready: true }, proposals: proposal ? [proposal] : [] });
  }));
  const view = render(<LiveDashboard {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "View operations for local-profile" }));
  fireEvent.change(await screen.findByLabelText("Proposed mode"), { target: { value: "bypass" } });
  fireEvent.change(screen.getByLabelText("Reason for mode change"), { target: { value: "Approved maintenance window" } });
  fireEvent.click(screen.getByRole("button", { name: "Request mode change" }));
  await screen.findByText("Bypass request · pending");
  expect(commands).toEqual([{ requestId: expect.any(String), action: "propose", expectedGeneration: 7, mode: "bypass", reason: "Approved maintenance window" }]);
  expect(screen.queryByRole("button", { name: "Approve mode change" })).toBeNull();
  for (const actor of [{ ...author, role: "User Admin" as const }, { ...author, id: "tech", role: "IT Admin" as const }, { ...author, id: "reviewer", role: "User Admin" as const, unit: "RMG" }]) {
    view.rerender(<LiveDashboard {...props} actor={actor} />);
    expect(screen.queryByRole("button", { name: "Approve mode change" })).toBeNull();
  }
  view.rerender(<LiveDashboard {...props} actor={{ ...author, role: "User Admin", id: "reviewer" }} />);
  expect(screen.getByRole("button", { name: "Reject mode change" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Approve mode change" }));
  await waitFor(() => expect(screen.getByText("Bypass request · submitted")).toBeTruthy());
  expect(commands[1]).toEqual({ action: "approve", proposalId: "proposal-id", requestId: expect.any(String) });
});
