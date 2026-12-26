/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NmgrMode } from "./live";
import type { Entity, Role } from "./model";
import { catalogStatus } from "./status-label";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";
import type { WorkflowAction } from "../../../marketplace-server/nmgr-workflow";

type LiveFixture = Entity & { availableActions: WorkflowAction[]; evaluationCurrent?: boolean };
function liveEntity(id: string, kind: Entity["kind"], patch: Partial<LiveFixture> = {}): LiveFixture {
  const item: LiveFixture = {
    id, kind, name: id, provider: "NeMo", description: "Real business intent", unit: "ISS", location: "ALL", custodian: "Author", approver: "Approver", mandatory: false,
    status: "DEPLOYED", version: 1, deployed: 1, updated: "2026-10-23T00:00:00Z", policies: [], refs: [], deployedRefs: [], attributes: { bu: "", agent: "", data: "" }, runs: [], mode: "Normal", threshold: 5,
    availableActions: [], ...patch,
  };
  return { ...item, effectiveStatus: catalogStatus(item) };
}
function evaluationSetup(url: string) {
  const params = new URL(url, location.origin).searchParams;
  return Response.json(params.has("target")
    ? { setup: { target: "privacy", revision: "v3:1", demo: false, datasets: [
      { id: "default", name: "General", version: 1 }, { id: "secrets", name: "Customer secrets", version: 3 },
    ] } }
    : { configurations: [{ id: "privacy", name: "Privacy" }], history: [] });
}
function choose(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: option }));
}
function serveWorkspace(entities: Entity[], role: Role = "User", bindings: Record<string, NmgrBinding> = {}) {
  const snapshot = { revision: 1, actor: { id: "u", name: "Configured Author", role, unit: "ISS" }, state: { entities, audit: [] }, jobs: {}, bindings };
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url.includes("/guardrail-evaluation?")) return evaluationSetup(url);
    if (url.startsWith("/api/nmgr/v1/dashboard/summary")) {
      const published = entities.filter(e => e.deployed !== null);
      return Response.json({ counts: { profiles: published.filter(e => e.kind === "Profile").length, guardrails: published.filter(e => e.kind === "Guardrail").length },
        metrics: { runtimeConnected: false, traffic: null, passed: null, modified: null, blocked: null, errors: null }, profiles: {}, issues: [] });
    }
    if (url.endsWith("/protection-mode")) return Response.json({ error: { message: "Runtime offline" } }, { status: 503 });
    return Response.json(snapshot);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("keeps a failed workspace connection visible after a delayed history event", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("marketplace-config")
    ? Response.json({ mode: "live" })
    : Response.json({ error: { code: "database_unavailable", message: "Database unavailable" } }, { status: 503 })));
  render(<NmgrMode />);
  const alert = await screen.findByRole("alert");
  fireEvent(window, new Event("hashchange"));
  expect(screen.getByRole("alert")).toBe(alert);
});

it("records V3 page navigation so browser Back returns within V3 instead of the previous V2 document", async () => {
  window.history.replaceState({ marker: "router-state" }, "", "/v2/guardrails");
  window.history.pushState({ marker: "router-state" }, "", "/v3/guardrails?role=user");
  serveWorkspace([liveEntity("route-profile", "Profile")]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Profiles" }));
  expect(window.location.hash).toBe("#Profile/repository/");
  expect(window.history.state.marker).toBe("router-state");
  fireEvent.click(screen.getByRole("button", { name: "route-profile" }));
  expect(window.location.hash).toBe("#Profile/repository/route-profile");
  window.history.back();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Back to Configure Profiles" })).toBeNull());
  expect(window.location.pathname).toBe("/v3/guardrails");
  expect(window.location.hash).toBe("#Profile/repository/");
});

it("restores a V3 Profile detail from its bookmarked URL", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Profile/repository/bookmarked-profile");
  serveWorkspace([liveEntity("bookmarked-profile", "Profile")]);
  render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "Back to Configure Profiles" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "bookmarked-profile" })).toBeTruthy();
});

it("saves a new Profile as a Draft and sends it to Tech from Profile Details", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user");
  let snapshot: any = {
    revision: 1, actor: { id: "u", name: "Configured Author", role: "User", unit: "ISS" },
    state: { entities: [liveEntity("guard-one", "Guardrail", { name: "PII protection" }), liveEntity("guard-two", "Guardrail", { name: "Secret protection" })], audit: [] },
    jobs: {}, bindings: {},
  };
  const commands: any[] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/commands") {
      const command = JSON.parse(init!.body as string);
      commands.push(command);
      if (command.type === "create") {
        const profile = liveEntity(command.draft.id, "Profile", { ...command.draft, status: "DRAFT", availableActions: ["request-evaluation"], deployed: null, deployedRefs: [], runs: [], version: 1, configurationRevision: 0, updated: new Date().toISOString() });
        snapshot = { ...snapshot, revision: snapshot.revision + 1, state: { ...snapshot.state, entities: [profile, ...snapshot.state.entities] } };
      } else if (command.type === "action" && command.action === "request-evaluation") {
        snapshot = { ...snapshot, revision: snapshot.revision + 1, state: { ...snapshot.state, entities: snapshot.state.entities.map((item: Entity) => item.id === command.id ? { ...item, status: "TEST READY", effectiveStatus: "TEST READY", availableActions: [] } : item) } };
      }
      return Response.json(snapshot);
    }
    return Response.json(snapshot);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Profiles" }));
  fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Retail Banking Assistant" } });
  fireEvent.change(screen.getByLabelText("Use case"), { target: { value: "Help retail customers with account questions" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /PII protection/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
  expect(await screen.findByText("Request evaluation to send this configuration to Tech.")).toBeTruthy();
  expect(screen.getByText("Changes saved successfully.")).toBeTruthy();
  expect(commands[0]).toMatchObject({ type: "create", draft: { kind: "Profile", refs: ["guard-one"] } });
  fireEvent.click(screen.getByRole("button", { name: "Request Evaluation" }));
  const sheet = screen.getByRole("dialog", { name: "Request Profile Evaluation" });
  fireEvent.click(within(sheet).getByRole("button", { name: "Send to Tech" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[1]).toMatchObject({ type: "action", id: commands[0].draft.id, action: "request-evaluation" });
  expect(await screen.findByRole("list", { name: "Workflow: Evaluation ready" })).toBeTruthy();
  expect(screen.getByText(/Profile sent to Tech for evaluation/)).toBeTruthy();
});

it("keeps deployed Guardrails read-only for evaluation even with a connected service", async () => {
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/repository/ne-mo-live");
  const record = liveEntity("ne-mo-live", "Guardrail");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live", independentEvaluation: true });
    if (url.includes("/guardrail-evaluation?")) return Response.json({ setup: { revision: "1", target: record.id, endpoint: "local-nemo", demo: false, datasets: [] }, history: [] });
    return Response.json({ revision: 1, actor: { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" }, state: { entities: [record], audit: [] }, jobs: {}, bindings: {} });
  }));
  render(<NmgrMode />);
  expect(await screen.findByRole("heading", { name: "ne-mo-live" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Independent evaluation" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Evaluate/ })).toBeNull();
});

it("keeps the current Profile detail when using Skip to content", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Profile/repository/focused-profile");
  serveWorkspace([liveEntity("focused-profile", "Profile")]);
  render(<NmgrMode />);
  await screen.findByRole("button", { name: "Back to Configure Profiles" });
  fireEvent.click(screen.getByRole("link", { name: "Skip to content" }));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(window.location.hash).toBe("#Profile/repository/focused-profile");
  expect(screen.getByRole("button", { name: "Back to Configure Profiles" })).toBeTruthy();
  expect(document.activeElement?.id).toBe("nmgr-content");
});
beforeEach(() => {
  window.history.replaceState(null, "", "/v3/guardrails");
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });
it("automatically imports and displays externally managed resources without edit or release actions", async () => {
  const imported = { remoteId: "nemo-policy", available: true, checkedAt: "2026-11-05T00:00:00Z", policyBindings: [] };
  const fetcher = serveWorkspace([liveEntity("imported-policy", "Guardrail", { imported })]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "imported-policy" }));
  expect(fetcher.mock.calls.some(([url, init]) => url === "/api/nmgr/workspace" && new Headers((init as RequestInit)?.headers).get("X-Marketplace-Import") === "true")).toBe(true);
  expect(screen.getByText(/Imported from NeMo/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create revision" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit requirements" })).toBeNull();
  expect(screen.queryByText(/NeMo draft sync:/)).toBeNull();
});
it("retries a rejected catalog merge once per provider when another tab refreshed first", async () => {
  const fetcher = serveWorkspace([liveEntity("current-policy", "Guardrail")]);
  const original = fetcher.getMockImplementation()!;
  const attempts = { nemo: 0, f5: 0 };
  fetcher.mockImplementation(async (url, init) => {
    const provider = url === "/api/nmgr/v1/integrations/f5/imports" ? "f5"
      : new Headers(init?.headers).has("X-Marketplace-Import") ? "nemo" : null;
    if (provider && ++attempts[provider] === 1) {
      return Response.json({ error: { code: provider + "_import_conflict" } }, { status: 409 });
    }
    const data = await (await original(url, init)).json();
    return Response.json({ ...data, sources: ["NeMo", "F5"] });
  });
  render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "current-policy" })).toBeTruthy();
  await waitFor(() => expect(attempts).toEqual({ nemo: 2, f5: 2 }));
  expect(screen.queryByRole("alert")).toBeNull();
});
it("keeps existing records visible with an import error when discovery fails", async () => {
  const fetcher = serveWorkspace([liveEntity("saved-policy", "Guardrail")]);
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init?: RequestInit) => new Headers(init?.headers).get("X-Marketplace-Import") === "true" ? Response.json({ error: { message: "NeMo catalog denied", code: "nemo_http_403" } }, { status: 503 }) : original(url));
  render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "saved-policy" })).toBeTruthy();
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("NeMo import failed");
  const details = within(alert).getByText("Technical details").closest("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("NeMo catalog denied");
  expect(fetcher.mock.calls.filter(([, options]) => new Headers(options?.headers).has("X-Marketplace-Import"))).toHaveLength(1);
});
it("imports F5 in the background, leaves NeMo usable while pending, and shows a separate failure", async () => {
  const fetcher = serveWorkspace([liveEntity("nemo-visible", "Guardrail")]);
  const original = fetcher.getMockImplementation()!;
  let resolve!: (value: Response) => void;
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/nmgr/v1/integrations/f5/imports") return new Promise<Response>(done => { resolve = done; });
    const response = await original(url, init), data = await response.json();
    return Response.json({ ...data, sources: ["NeMo", "F5"] });
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "nemo-visible" }));
  expect(screen.getByRole("heading", { name: "nemo-visible" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Back to list" }).hasAttribute("disabled")).toBe(false);
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  resolve(Response.json({ error: { code: "f5_http_403", message: "F5 catalog denied", requestId: "f5-reference" } }, { status: 403 }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("F5 import failed"));
  expect(screen.getByRole("heading", { name: "nemo-visible" })).toBeTruthy();
});
it.each([
  { phase: "draft without a candidate", deployed: 1, candidate: undefined, expected: ["Deployed project · v1 · first"] },
  { phase: "first evaluation", deployed: null, candidate: "second", expected: ["Evaluation project · v2 · second"] },
  { phase: "revision evaluation", deployed: 1, candidate: "second", expected: ["Deployed project · v1 · first", "Evaluation project · v2 · second"] },
  { phase: "same ID", deployed: 1, candidate: "first", expected: ["Deployed project · v1 · first"] },
  { phase: "promotion", deployed: 2, candidate: "second", expected: ["Deployed project · v2 · second"] },
])("shows distinct F5 Profile projects in Backend details during $phase", async ({ deployed, candidate, expected }) => {
  const profile = liveEntity("managed-profile", "Profile", { provider: "F5", version: 2, deployed,
    status: deployed === 2 ? "DEPLOYED" : candidate ? "TEST PASSED" : "DRAFT" });
  const bindings: Record<string, NmgrBinding> = {};
  if (deployed) bindings["managed-profile@1"] = { released: true, f5: {
    sourceId: "f5", projectPurpose: "DEPLOYMENT", projectId: "first", evaluationProjectId: "first",
  } };
  if (candidate) bindings["managed-profile@2"] = { released: deployed === 2, f5: {
    sourceId: "f5", projectPurpose: deployed === 2 ? "DEPLOYMENT" : "EVALUATION", projectId: candidate, evaluationProjectId: candidate,
  } };
  window.history.replaceState(null, "", "/v3/guardrails?role=tech#Profile/repository/managed-profile");
  serveWorkspace([profile], "IT Admin", bindings);
  render(<NmgrMode />);
  const details = (await screen.findByText("Backend details")).closest("details")!;
  expect(within(details).getAllByText(/^(Deployed|Evaluation) project/).map(p => p.textContent)).toEqual(expected);
  expect(details.textContent).not.toMatch(/Published version|F5 resource:|Awaiting release/);
});

it("filters F5 Profiles by effective status and keeps native status in backend details", async () => {
  const profile = (id: string, enabled: boolean, deploymentStatus = "draft") => liveEntity(id, "Profile", {
    provider: "F5", status: "DRAFT", deployed: null, location: "—",
    imported: { available: true, remoteId: id, checkedAt: "2026-11-09T00:00:00Z", policyBindings: [],
      f5: { versions: [], deploymentStatus, scannerBindings: [{ id: "gr", enabled }], packageBindings: [{ id: "pkg", enabled: true }] } },
  });
  window.history.replaceState(null, "", "/v3/guardrails#Profile/repository/");
  serveWorkspace([profile("enabled-gr", true), profile("disabled-gr", false), profile("released-profile", false, "live")]);
  render(<NmgrMode />);
  const row = within((await screen.findByRole("button", { name: "enabled-gr" })).closest("tr")!);
  expect(row.getByText("Draft")).toBeTruthy();
  expect(row.getByText("ALL")).toBeTruthy();
  expect(screen.getAllByText("Draft")).toHaveLength(2);
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Status" }), { key: "Enter" });
  expect(screen.queryByRole("option", { name: "Configured" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "Deployed" }));
  choose("Location", "sg");
  expect(screen.queryByRole("button", { name: "disabled-gr" })).toBeNull();
  expect(screen.queryByRole("button", { name: "enabled-gr" })).toBeNull();
  expect(screen.getByRole("button", { name: "released-profile" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View released-profile" }));
  expect((await screen.findByText("F5 deployment status · live")).closest("details")?.open).toBe(false);
  for (const field of ["Location", "BU/SU", "Agent type", "Data type"]) {
    expect(screen.getByText(field, { selector: "dt" }).nextElementSibling?.textContent).toBe("ALL");
  }
});
it("shows real F5 versions and exact disabled Project bindings with read-only drilldown", async () => {
  const meta = { available: true, checkedAt: "2026-11-09T00:00:00Z", policyBindings: [] };
  const scanner = liveEntity("external-scanner", "Guardrail", { provider: "F5", sourceInstanceId: "f5", imported: { ...meta, remoteId: "remote-scanner", f5: { currentVersionId: "v2-id", versions: [{ id: "v1-id", name: "Version One", published: true }, { id: "v2-id", name: "Version Two", published: false }], scannerBindings: [], packageBindings: [] } } });
  const project = liveEntity("external-project", "Profile", { provider: "F5", sourceInstanceId: "f5", deployed: null, refs: [scanner.id], imported: { ...meta, remoteId: "remote-project", f5: { versions: [], deploymentStatus: "draft", scannerBindings: [{ id: "remote-scanner", version: "v1-id", direction: "response", enabled: false, blocking: false, mode: "monitor" }], packageBindings: [] } } });
  window.history.replaceState(null, "", "/v3/guardrails#Profile/repository/external-project");
  serveWorkspace([scanner, project], "User", {
    "external-project@1": { f5: { sourceId: "f5", projectId: "remote-project", projectPurpose: "EXTERNAL" } },
  }); render(<NmgrMode />);
  const table = await screen.findByRole("table", { name: "Guardrails in this Profile", hidden: true });
  expect(within(table).getByText("Version One").getAttribute("title")).toBe("v1-id"); expect(within(table).getAllByText("No")).toHaveLength(2);
  expect(screen.queryByText("NeMo Policy bindings (draft)")).toBeNull();
  expect(screen.getByText(/Imported from F5/)).toBeTruthy();
  const details = screen.getByText("Backend details").closest("details")!;
  expect(within(details).getByText("F5 resource: remote-project")).toBeTruthy();
  expect(details.textContent).not.toMatch(/Deployed project|Evaluation project|Published version/);
  fireEvent.click(within(table).getByRole("button", { name: "external-scanner" }));
  expect(await screen.findByRole("table", { name: "Guardrail versions" })).toBeTruthy();
  expect(screen.getByText("Version Two")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create revision" })).toBeNull();
});
it("lists individual default Guardrails and hides legacy package rows", async () => {
  const meta = { available: true, checkedAt: "2026-11-09T00:00:00Z", policyBindings: [] };
  const policy = liveEntity("nemo-policy", "Guardrail", { provider: "NeMo", status: "DRAFT", deployed: null,
    imported: { ...meta, remoteId: "remote-policy" } });
  const scanner = liveEntity("f5-custom", "Guardrail", { provider: "F5", sourceInstanceId: "f5", status: "DRAFT", deployed: null,
    imported: { ...meta, remoteId: "remote-scanner", f5: { configType: "genai", versions: [{ id: "v1-id", name: "v1", published: true }], scannerBindings: [], packageBindings: [] } } });
  const pkg = liveEntity("f5-package", "Guardrail", { provider: "F5", sourceInstanceId: "f5", status: "DRAFT", deployed: null,
    imported: { ...meta, remoteId: "remote-package", f5: { versions: [], scannerBindings: [], packageBindings: [],
      package: { direction: "both", scannerIds: ["member-1"], sourceType: "vendor", vendored: true,
        members: [{ id: "member-1", name: "Packaged Guardrail", type: "genai", direction: "request", version: "v1" }] } } } });
  const profile = liveEntity("f5-profile", "Profile", { provider: "F5", sourceInstanceId: "f5", status: "DRAFT", deployed: null,
    imported: { ...meta, remoteId: "remote-project", f5: { versions: [], scannerBindings: [], packageBindings: [{ id: "remote-package", enabled: true }] } } });
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/repository/");
  const member = liveEntity("default-rule", "Guardrail", { provider: "F5", imported: { ...meta, remoteId: "member-1", f5: { packageId: "remote-package", currentVersionId: "member-v1", versions: [{ id: "member-v1", name: "v1", published: true }], scannerBindings: [], packageBindings: [] } } });
  serveWorkspace([policy, scanner, pkg, member, profile]); const { container } = render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "nemo-policy" })).toBeTruthy();
  for (const name of ["f5-custom", "default-rule"]) {
    const row = within(screen.getByRole("button", { name }).closest("tr")!);
    expect(row.getByText("Deployed")).toBeTruthy();
    expect(row.getByText("ALL")).toBeTruthy();
  }
  expect(screen.queryByRole("button", { name: "f5-package" })).toBeNull();
  expect(screen.getAllByText("F5", { selector: ".nm-record-meta" })).toHaveLength(2);
  expect(screen.getByText("NeMo", { selector: ".nm-record-meta" })).toBeTruthy();
  expect(container.querySelector(".nm-catalog-badge")).toBeNull();
  expect(screen.queryByText("Custom Guardrail")).toBeNull();
  expect(screen.queryByText("Guardrail Package")).toBeNull();
  expect(screen.getByRole("button", { name: "View default-rule" })).toBeTruthy();
});
it("filters providers separately from unassigned drafts and keeps the selection on return", async () => {
  serveWorkspace([
    liveEntity("unassigned", "Guardrail", { status: "DRAFT", sourcePending: true, deployed: null }),
    liveEntity("nemo-one", "Guardrail"), liveEntity("f5-one", "Guardrail", { provider: "F5" }),
    liveEntity("f5-two", "Guardrail", { provider: "F5", status: "TEST READY", deployed: null }),
  ]);
  render(<NmgrMode />);
  await screen.findByRole("combobox", { name: "Provider" });
  choose("Provider", "NeMo");
  expect(screen.queryByText("unassigned", { selector: "button" })).toBeNull();
  expect(screen.getByRole("button", { name: "nemo-one" })).toBeTruthy();
  choose("Provider", "Awaiting Tech configuration");
  expect(screen.getByRole("button", { name: "unassigned" })).toBeTruthy();
  choose("Provider", "F5");
  choose("Status", "Evaluation ready");
  expect(document.querySelectorAll(".nm-record-table tbody tr")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "f5-two" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(screen.getByRole("combobox", { name: "Provider" }).textContent).toBe("F5");
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(document.querySelectorAll(".nm-record-table tbody tr")).toHaveLength(4);
  expect(screen.queryByText(/^[0-9]+ records?$/)).toBeNull();
});

it("offers the configured locations, matches legacy casing, and keeps missing imports out of the default list", async () => {
  serveWorkspace([
    liveEntity("vietnam-control", "Guardrail", { location: "VN" }),
    liveEntity("hong-kong-control", "Guardrail", { location: "hk" }),
    liveEntity("global-control", "Guardrail", { location: "ALL" }),
    liveEntity("missing-control", "Guardrail", { provider: "F5", imported: { remoteId: "missing", available: false, checkedAt: "2026-12-18", policyBindings: [] } }),
  ]);
  render(<NmgrMode />);
  await screen.findByRole("combobox", { name: "Location" });
  expect(screen.queryByRole("button", { name: "missing-control" })).toBeNull();
  choose("Location", "vn");
  expect(screen.getByRole("button", { name: "vietnam-control" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "global-control" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "hong-kong-control" })).toBeNull();
  choose("Location", "ALL");
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Status" }), { key: "Enter" });
  expect(screen.queryByRole("option", { name: "Missing from source" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "All" }));
  expect(screen.queryByRole("button", { name: /Archived/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  expect(screen.getByText("Trash is empty.")).toBeTruthy();
  expect(screen.queryByText("missing-control")).toBeNull();
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Status" }), { key: "Enter" });
  expect(screen.queryByRole("option", { name: "Missing from source" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "All" }));
  fireEvent.click(screen.getByRole("button", { name: "Back to guardrails" }));
  expect(screen.getByRole("button", { name: "global-control" })).toBeTruthy();
});

it.each(["Guardrail", "Profile"] as const)("keeps missing %s information inside collapsed Backend details on old links", async kind => {
  window.history.replaceState(null, "", `/v3/guardrails#${kind}/repository/missing-import/archived`);
  serveWorkspace([liveEntity("missing-import", kind, {
    provider: kind === "Profile" ? "NeMo" : "F5", status: "DRAFT", deployed: null,
    imported: { remoteId: "missing", available: false, checkedAt: "2026-12-18", policyBindings: [] },
  })]);
  render(<NmgrMode />);
  const summary = await screen.findByText("Backend details");
  const details = summary.closest("details")!;
  expect(details.open).toBe(false);
  expect(screen.getByText("Missing from source").closest("details")).toBe(details);
  expect(screen.queryByRole("button", { name: /Archived|Restore as draft|Delete permanently|Create managed draft/ })).toBeNull();
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(within(details).getByText(/last complete .* import/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(window.location.hash).toBe(`#${kind}/repository/`);
  expect(screen.queryByText("missing-import")).toBeNull();
  expect(screen.getByRole("button", { name: "Trash" })).toBeTruthy();
});

it("shows pending approvals by default and explains blocking Profile references in detail", async () => {
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/signoff/");
  serveWorkspace([liveEntity("approval", "Guardrail", { status: "SIGNOFF REQUESTED", availableActions: ["approve", "reject"], evaluationCurrent: true, deployed: null }), liveEntity("protected-one", "Guardrail"), liveEntity("live-profile", "Profile", { deployedRefs: ["protected-one"] })], "User Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Guardrails" }));
  expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
  expect(screen.getByRole("button", { name: "View approval" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "protected-one" })).toBeNull();
  choose("Show records", "All records");
  expect(screen.queryByRole("button", { name: /Decommission/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "protected-one" }));
  fireEvent.click(screen.getByRole("button", { name: "Decommission Guardrail" }));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog.textContent).toContain("live-profile");
  expect((within(dialog).getByRole("button", { name: "Confirm decommission" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Keep record" }));
  fireEvent.click(screen.getByRole("button", { name: "Profiles" }));
  choose("Show records", "All records");
  fireEvent.click(screen.getByRole("button", { name: "live-profile" }));
  expect(screen.getByRole("button", { name: "Decommission Profile" })).toBeTruthy();
});

it.each(["Guardrail", "Profile"] as const)("archives a failed %s draft and shows a read-only record", async kind => {
  const entry = liveEntity("failed-draft", kind, { status: "DRAFT", deployed: null });
  window.history.replaceState(null, "", `/v3/guardrails#${kind}/repository/`);
  const fetcher = serveWorkspace([entry], "User");
  const original = fetcher.getMockImplementation()!;
  let command: any;
  fetcher.mockImplementation(async (url, init) => {
    const data = await (await original(url, init)).json();
    if (!data.state) return Response.json(data);
    if (url === "/api/nmgr/commands") {
      command = JSON.parse(String(init?.body));
      entry.status = entry.effectiveStatus = "CANCELED";
    }
    return Response.json({ ...data, state: { entities: [entry], audit: [] }, revision: command ? 2 : 1,
      jobs: { "failed-draft": { purpose: "draft-sync", phase: "sync-policy-save", status: "failed", actor: "u" } } });
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "failed-draft" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete " + kind }));
  fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Duplicate" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
  await screen.findByText("failed-draft moved to Trash.");
  expect(command).toMatchObject({ action: "cancel", id: "failed-draft", reason: "Duplicate", expectedRevision: 1 });
  expect(screen.queryByRole("button", { name: "failed-draft" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  fireEvent.click(screen.getByRole("button", { name: "failed-draft" }));
  expect(screen.getByText(/In Trash · Remote resources are unchanged/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Cancel|Reconcile|Request Evaluation/ })).toBeNull();
});

it("does not silently retry a stale archive confirmation or show a false success", async () => {
  const entry = liveEntity("reviewed-draft", "Guardrail", { status: "DRAFT", deployed: null, sourcePending: true });
  const fetcher = serveWorkspace([entry]);
  const original = fetcher.getMockImplementation()!;
  let attempts = 0;
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/nmgr/commands") {
      attempts++;
      return Response.json({ error: { code: "workspace_revision_changed", message: "Review the latest revision." } }, { status: 409 });
    }
    return original(url, init);
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "reviewed-draft" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete Guardrail" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
  expect(await within(screen.getByRole("alertdialog")).findByRole("alert")).toBeTruthy();
  expect(attempts).toBe(1);
  expect(screen.queryByText(/moved to Trash/)).toBeNull();
});

it("offers Cancel to the Control Unit User with a confirmation step", async () => {
  const guard = liveEntity("cancel-me", "Guardrail", { status: "TEST READY", deployed: null, provider: "NeMo" });
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Guardrail/repository/cancel-me");
  const fetcher = serveWorkspace([guard], "User");
  const original = fetcher.getMockImplementation()!;
  let sent: any;
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/nmgr/commands") {
      sent = JSON.parse(String(init?.body));
      const data = await (await original(url, init)).json();
      return Response.json({ ...data, revision: 2 });
    }
    return original(url, init);
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete Guardrail" }));
  const dialog = screen.getByRole("alertdialog", { name: "Confirm delete" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm delete" }));
  await waitFor(() => expect(sent).toMatchObject({ type: "action", id: "cancel-me", action: "cancel" }));
});
it("offers Decommission to the Control Unit Approver after sign-off with a confirmation step", async () => {
  const guard = liveEntity("decom-me", "Guardrail", { status: "SIGNED OFF", deployed: null, provider: "NeMo" });
  window.history.replaceState(null, "", "/v3/guardrails?role=approver#Guardrail/repository/decom-me");
  const fetcher = serveWorkspace([guard], "User Admin");
  const original = fetcher.getMockImplementation()!;
  let sent: any;
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/nmgr/commands") {
      sent = JSON.parse(String(init?.body));
      const data = await (await original(url, init)).json();
      return Response.json({ ...data, revision: 2 });
    }
    return original(url, init);
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Decommission Guardrail" }));
  const dialog = screen.getByRole("alertdialog", { name: "Confirm decommission" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm decommission" }));
  await waitFor(() => expect(sent).toMatchObject({ type: "action", id: "decom-me", action: "decommission" }));
});
it.each(["before", "after"])("retains NeMo backend observations when F5 import finishes %s the status query", async timing => {
  let revision = 1, imports = 0, readRevision = 0;
  let finishImport!: () => void;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/v1/integrations/f5/imports") {
      imports++;
      if (imports === 2 && timing === "after") await new Promise<void>(resolve => { finishImport = resolve; });
      revision++; return Response.json({ revision, imported: { guardrails: 0, profiles: 0 } });
    }
    if (url.includes("?resource=")) return Response.json({ id: "stable-nemo", revision, checkedAt: "2026-11-09T00:00:00Z", status: "available", message: "Backend resource readable" });
    readRevision = revision;
    return Response.json({ revision, sources: ["NeMo", "F5"], actor: { id: "u", name: "User", role: "User", unit: "ISS" }, state: { entities: [liveEntity("stable-nemo", "Guardrail")], audit: [] }, jobs: {}, bindings: {} });
  }));
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "stable-nemo" }));
  await waitFor(() => expect(readRevision).toBe(2));
  fireEvent.click(screen.getByRole("button", { name: "Refresh backend status" }));
  if (timing === "after") {
    await screen.findByText("Backend resource readable");
    finishImport();
  }
  await waitFor(() => expect(readRevision).toBe(3));
  await waitFor(() => expect(screen.getByText("Backend resource readable")).toBeTruthy());
  expect(screen.queryByText(/Workspace changed during the query/)).toBeNull();
});
it("renders unavailable telemetry with past-tense labels, published counts, and working create navigation", async () => {
  serveWorkspace([liveEntity("published-control", "Guardrail"), liveEntity("draft-control", "Guardrail", { deployed: null, status: "DRAFT" }), liveEntity("published-profile", "Profile", { refs: ["published-control"], deployedRefs: ["published-control"] })]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));
  const scans = screen.getByRole("region", { name: "In Last 10 Minutes" });
  expect(await within(scans).findByText("Passed: —")).toBeTruthy();
  expect(within(scans).getByText("Blocked: —")).toBeTruthy();
  expect(within(scans).getByText("Modified: —")).toBeTruthy();
  expect(within(scans).getByText("Errors: —")).toBeTruthy();
  expect(within(scans).queryByText("0.00 %")).toBeNull();
  expect(within(screen.getByRole("region", { name: "Deployed Protection" })).getAllByText("1")).toHaveLength(2);
  expect(await screen.findByText(/Traffic metrics unavailable/)).toBeTruthy();
  expect(screen.getByRole("table", { name: "Enforce & Prevent" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "New Guardrail" }));
  expect(screen.getByLabelText("Name")).toBeTruthy();
  expect(screen.queryByLabelText("ID")).toBeNull();
});
it.each(["Guardrail/repository/", "Profile/dashboard/"])("opens V3 Guardrail creation from %s without navigating and protects unsaved changes", async route => {
  window.history.replaceState(null, "", `/v3/guardrails?role=user#${route}`);
  const fetcher = serveWorkspace([]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: /New Guardrail$/ }));
  expect(screen.getByRole("dialog", { name: "Create Guardrail" })).toBeTruthy();
  expect(window.location.hash).toBe(`#${route}`);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Unsaved Guardrail" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByText("Discard unsaved changes?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Unsaved Guardrail");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(window.location.hash).toBe(`#${route}`);
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(false);
});
it("retains the V3 drawer on create failure and closes it after a successful retry", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Profile/dashboard/");
  const fetcher = serveWorkspace([]);
  const original = fetcher.getMockImplementation()!;
  let accepted = false;
  fetcher.mockImplementation(async (url, init) => {
    if (url !== "/api/nmgr/commands") return original(url, init);
    const command = JSON.parse(init!.body as string);
    expect(command.type).toBe("create");
    expect(command.draft.kind).toBe("Guardrail");
    if (!accepted) return Response.json({ error: { message: "Create request rejected" } }, { status: 422 });
    const snapshot = await (await original("/api/nmgr/workspace")).json();
    return Response.json({ ...snapshot, revision: 2, state: { ...snapshot.state, entities: [liveEntity(command.draft.id, "Guardrail", { ...command.draft, sourcePending: true, status: "DRAFT", deployed: null })] } });
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "New Guardrail" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Drawer submission" } });
  fireEvent.change(screen.getByLabelText("Control intent"), { target: { value: "Protect confidential content" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect((await within(screen.getByRole("dialog")).findByRole("alert")).textContent).toContain("Create request rejected");
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Drawer submission");
  expect(window.location.hash).toBe("#Profile/dashboard/");
  accepted = true;
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("heading", { name: "Drawer submission" })).toBeTruthy();
  expect(window.location.pathname).toBe("/v3/guardrails");
  expect(window.location.hash).toMatch(/^#Guardrail\/repository\/gr-/);
});
it("shows published profile configuration without simulating runtime modes or writing backend changes", async () => {
  const fetcher = serveWorkspace([liveEntity("released-control", "Guardrail"), liveEntity("released-profile", "Profile", { refs: ["released-control"], deployedRefs: ["released-control"] })]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));
  fireEvent.click(screen.getByRole("button", { name: "View operations for released-profile" }));
  expect(await screen.findByText(/Protection mode unavailable/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Request mode change" })).toBeNull();
  expect(screen.queryByText("Monitoring ·")).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(false);
});
it.each(["NeMo", "F5"] as const)("shows the pinned %s Guardrail revision in published profile operations", async provider => {
  const original = liveEntity("control", "Guardrail", { name: "Approved original", provider });
  const second = { ...original, name: "Later release", version: 2, deployed: 2 };
  const draft = { ...second, name: "Unpublished rename", version: 3, status: "DRAFT" as const, revisions: { 1: original, 2: second } };
  const binding = (version: string): NmgrBinding => provider === "F5" ? { f5: { sourceId: "f5", scannerId: "remote-control", versionId: version } } : { policyId: "remote-control", publishedVersion: version };
  serveWorkspace([draft, liveEntity("profile", "Profile", { provider, refs: ["control"], deployedRefs: ["control"] })], "User", {
    "control@1": binding("v1"), "control@2": binding("v2"),
    "profile@1": { publishedRefs: { control: { policyId: "remote-control", policyVersion: "v1", enabledRuleIds: [], enabledRails: [] } } },
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));
  fireEvent.click(screen.getByRole("button", { name: "View operations for profile" }));
  expect(screen.getByRole("article", { name: "Approved original" })).toBeTruthy();
  expect(screen.queryByText("Later release")).toBeNull();
  expect(screen.queryByText("Unpublished rename")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View Guardrail" }));
  expect(screen.getByRole("heading", { name: "Unpublished rename" })).toBeTruthy();
});
it.each(["NeMo", "F5"] as const)("shows newly published %s metadata before a historical snapshot exists", async provider => {
  serveWorkspace([liveEntity("control", "Guardrail", { name: "First release", provider }), liveEntity("profile", "Profile", { provider, refs: ["control"], deployedRefs: ["control"] })], "User", {
    "control@1": provider === "F5" ? { f5: { sourceId: "f5", scannerId: "remote-control", versionId: "v1" } } : { policyId: "remote-control", publishedVersion: "v1" },
    "profile@1": { publishedRefs: { control: { policyId: "remote-control", policyVersion: "v1", enabledRuleIds: [], enabledRails: [] } } },
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));
  fireEvent.click(screen.getByRole("button", { name: "View operations for profile" }));
  expect(screen.getByRole("article", { name: "First release" })).toBeTruthy();
  expect(screen.queryByText("Published metadata unavailable")).toBeNull();
});
it("filters Last modified by UTC+8 calendar date and rejects impossible dates", async () => {
  serveWorkspace([
    liveEntity("before", "Guardrail", { updated: "2026-12-17T15:59:59Z" }),
    liveEntity("after", "Guardrail", { updated: "2026-12-17T16:00:00Z" }),
  ]);
  render(<NmgrMode />);
  const input = await screen.findByLabelText("Last modified");
  fireEvent.change(input, { target: { value: "31/02/2026" } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(input, { target: { value: "18/12/2026" } });
  expect(screen.getByRole("button", { name: "after" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "before" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByRole("button", { name: "before" })).toBeTruthy();
});
it("filters and paginates real records instead of dropping all records into one table", async () => {
  serveWorkspace(Array.from({ length: 12 }, (_, i) => liveEntity(`control-${i}`, "Guardrail", { status: i === 11 ? "DRAFT" : "DEPLOYED", deployed: i === 11 ? null : 1 })));
  render(<NmgrMode />);
  await screen.findByRole("button", { name: "control-0" });
  expect(screen.queryByText("control-11", { selector: "button" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("button", { name: "control-11" })).toBeTruthy();
  choose("Status", "Draft");
  expect(document.querySelectorAll(".nm-record-table tbody tr")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "control-6" })).toBeNull();
});
it("uses one effective status for the Tech list, detail and workflow", async () => {
  serveWorkspace([liveEntity("pending-check", "Guardrail", { status: "TEST PASSED", effectiveStatus: "TEST READY", deployed: null, evaluationCurrent: false, availableActions: ["evaluate"],
    config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" } })], "IT Admin");
  render(<NmgrMode />);
  const view = await screen.findByRole("button", { name: "View pending-check" });
  expect(screen.getByText("Evaluation ready")).toBeTruthy();
  expect(screen.queryByText("Validation required")).toBeNull();
  fireEvent.click(view);
  expect(screen.getByRole("list", { name: "Workflow: Evaluation ready" })).toBeTruthy();
  expect(screen.queryByText("Validation required")).toBeNull();
});

it.each([
  ["DRAFT", "Waiting for Tech to configure this Guardrail."],
  ["TEST READY", "Waiting for Tech to evaluate this revision."],
  ["TEST PASSED", "Waiting for Tech to evaluate this revision."],
] as const)("shows User the Tech handoff for %s without premature evaluation or sign-off controls", async (status, message) => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Guardrail/repository/request");
  serveWorkspace([liveEntity("request", "Guardrail", { status, sourcePending: status === "DRAFT", deployed: null,
    ...(status === "TEST PASSED" ? { effectiveStatus: "TEST READY", evaluationCurrent: false } : {}) })]);
  render(<NmgrMode />);
  expect((await screen.findByText(message)).getAttribute("role")).toBe("status");
  expect(screen.queryByRole("region", { name: "Evaluation" })).toBeNull();
  expect(screen.queryByRole("button", { name: /evaluate|request sign-off|view results/i })).toBeNull();
  expect(screen.getByRole("button", { name: "Edit requirements" })).toBeTruthy();
});

it.each(["NeMo", "F5"] as const)("opens the current %s draft from Go Evaluate without submitting it", async provider => {
  window.history.replaceState(null, "", "/v3/guardrails?role=tech#Guardrail/repository/ready");
  const fetcher = serveWorkspace([liveEntity("ready", "Guardrail", {
    status: "TEST READY", provider, deployed: null, availableActions: ["evaluate"],
    config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" },
  })], "IT Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Go Evaluate" }));
  const drawer = await screen.findByRole("dialog", { name: "Evaluate Guardrail" });
  expect(drawer.textContent).toContain("ready · " + provider + " · v1");
  expect(await within(drawer).findByRole("option", { name: "Customer secrets · v3" })).toBeTruthy();
  expect(within(drawer).getByRole("button", { name: "Evaluate" }).hasAttribute("disabled")).toBe(false);
  expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("does not infer evaluation access from the Tech role and ready status", async () => {
  window.history.replaceState(null, "", "/v3/guardrails#Guardrail/repository/unavailable");
  const fetcher = serveWorkspace([liveEntity("unavailable", "Guardrail", {
    status: "TEST READY", availableActions: [], deployed: null,
    config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" },
  })], "IT Admin");
  render(<NmgrMode />);
  expect(await screen.findByRole("heading", { name: "unavailable" })).toBeTruthy();
  expect(screen.getByRole("list", { name: "Workflow: Evaluation ready" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /evaluate|configure/i })).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => url.includes("guardrail-evaluation") || url === "/api/nmgr/commands")).toBe(false);
});

it("offers results and sign-off to User after evaluation of the current configuration", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Guardrail/repository/review");
  const fetcher = serveWorkspace([{ ...liveEntity("review", "Guardrail", { status: "TEST PASSED", deployed: null, evaluationCurrent: true, availableActions: ["request"], runs: [
    { id: "assessment", passed: true, version: 1, configurationRevision: 0, cases: 1, base: null, dataset: "suite",
      start: "2026-10-23T00:00:00Z", end: "2026-10-23T00:00:01Z", tester: "IT Admin",
      evidence: { source: "NeMo", status: "passed", results: [
        { caseId: "one", passed: true, expectedDecision: "block", actualDecision: "block" },
      ], failureReason: null } },
  ] }), canReviewProviders: true, providerCandidates: [{ provider: "NeMo", runId: "assessment" }] } as Entity], "User", { "review@1": { validatedRunId: "assessment", policyId: "remote", revision: 1 } });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Review results" }));
  expect(screen.queryByText(/Waiting for Tech/)).toBeNull();
  const dialog = within(await screen.findByRole("dialog", { name: "Guardrail results" }));
  expect(dialog.getByRole("button", { name: "Request Signoff" }).hasAttribute("disabled")).toBe(true);
  expect(dialog.getByRole("radio", { name: "F5" }).hasAttribute("disabled")).toBe(true);
  expect(dialog.getByRole("table", { name: "Provider comparison" }).textContent).not.toContain("%");
  fireEvent.click(dialog.getByRole("radio", { name: "No suitable provider" }));
  expect(dialog.getByRole("button", { name: "Return to Tech" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(dialog.getByRole("radio", { name: "NeMo" }));
  fireEvent.click(dialog.getByRole("button", { name: "Request Signoff" }));
  fireEvent.click(dialog.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url, init]) => url === "/api/nmgr/commands" &&
    JSON.parse(String(init?.body)).reviewRunId === "assessment")).toBe(true));
});

it("lets Tech validate a legacy signed draft without offering a premature release", async () => {
  const fetcher = serveWorkspace([liveEntity("legacy-control", "Guardrail", { status: "SIGNED OFF", deployed: null, evaluationCurrent: false, availableActions: ["evaluate"],
    config: { scannerType: "keyword", direction: "both", content: "secret", versionName: "v1", versionDescription: "" } })], "IT Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "View legacy-control" }));
  expect(screen.getByRole("button", { name: "Deploy" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/Evaluate again, then request a new sign-off/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Re-evaluate" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Re-evaluate Guardrail" }));
  expect(await drawer.findByRole("option", { name: "Customer secrets · v3" })).toBeTruthy();
  expect(drawer.queryByText(/Should block|Should allow|Examples/)).toBeNull();
  fireEvent.change(drawer.getByLabelText("Dataset"), { target: { value: "secrets@3" } });
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(false);
  fireEvent.click(drawer.getByRole("button", { name: "Re-evaluate" }));
  await waitFor(() => expect(fetcher.mock.calls.filter(([url]) => url === "/api/nmgr/commands")).toHaveLength(1));
  const payload = JSON.parse(String(fetcher.mock.calls.find(([url]) => url === "/api/nmgr/commands")![1]?.body));
  expect(payload).toMatchObject({
    type: "evaluate", id: "legacy-control", expectedRevision: 1, dataset: "Customer secrets",
    evaluation: { target: "privacy", revision: "v3:1", dataset_id: "secrets", dataset_version: 3 },
  });
  expect(payload).not.toHaveProperty("cases");
});

it("uses the deployment queue and keeps the real release action in the detail", async () => {
  const fetcher = serveWorkspace([liveEntity("approved-control", "Guardrail", { status: "SIGNED OFF", deployed: null, evaluationCurrent: true, availableActions: ["deploy"], runs: [
    { id: "acceptance", passed: true, version: 1, configurationRevision: 0, cases: 1, base: null, dataset: "suite",
      start: "2026-10-23T00:00:00Z", end: "2026-10-23T00:00:01Z", tester: "IT Admin",
      evidence: { source: "NeMo", status: "passed", results: [{ caseId: "one", passed: true }], failureReason: null } },
  ] })], "IT Admin", { "approved-control@1": { validatedRunId: "acceptance", policyId: "remote", revision: 1 } });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "View approved-control" }));
  expect(screen.getByRole("list", { name: /Workflow:/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Deploy" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => {
    if (!init?.body) return false;
    const command = JSON.parse(String(init.body));
    return command.type === "action" && command.action === "deploy" && command.id === "approved-control" && command.expectedRevision === 1;
  })).toBe(true));
});
it("enters the local workspace without asking for credentials or sending stored tokens", async () => {
  sessionStorage.setItem("marketplace-v2-token", "obsolete-token");
  const snapshot = { accessMode: "local", revision: 1, actor: { id: "u", name: "Configured Author", role: "User", unit: "ISS" }, state: { entities: [], audit: [] }, jobs: {}, bindings: {} };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    return url === "/api/marketplace-config?workspace=v3" ? Response.json({ mode: "live" }) : Response.json(snapshot);
  });
  vi.stubGlobal("fetch", fetcher); render(<NmgrMode />);
  expect(await screen.findByText("Configured Author")).toBeTruthy();
  expect(screen.queryByLabelText("Username")).toBeNull(); expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.queryByLabelText("NeMo access token")).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  expect(sessionStorage.getItem("marketplace-v2-token")).toBeNull();
  expect(screen.queryByText(/Local test identity/)).toBeNull();
  expect(screen.getByLabelText("Workbench")).toMatchObject({ disabled: true, value: "User" });
});
it("shows backend configuration errors without offering a credential form", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => url === "/api/marketplace-config?workspace=v3" ? Response.json({ mode: "live" }) : Response.json({ error: { message: "Configure the NeMo username and password on the Marketplace server." } }, { status: 503 })));
  render(<NmgrMode />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry connection" })).toBeTruthy();
  expect(screen.queryByLabelText("Password")).toBeNull();
  expect(screen.queryByLabelText("NeMo URL")).toBeNull();
});
it("actively queries backend status on click and shows missing resources without deleting the row", async () => {
  const snapshot = { revision: 2, actor: { id: "u", name: "Author", role: "User", unit: "ISS" }, state: { entities: [{ id: "control", name: "Existing control", provider: "NeMo", kind: "Guardrail", status: "TEST PASSED", version: 1, unit: "ISS", updated: "2026-10-21T00:00:00Z" }], audit: [] }, jobs: {}, bindings: {} };
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => url === "/api/marketplace-config?workspace=v3" ? Response.json({ mode: "live" }) : url.includes("?resource=") ? Response.json({ id: "control", revision: 2, status: "missing", message: "Not found in backend", checkedAt: "2026-10-21T00:01:00Z" }) : Response.json(snapshot));
  vi.stubGlobal("fetch", fetcher); render(<NmgrMode demo={<p>Demo</p>} />);
  expect(await screen.findByText("Existing control")).toBeTruthy();
  expect(fetcher.mock.calls.some(([url]) => url.includes("?resource="))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Refresh backend status" }));
  expect(await screen.findByText("Needs review")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Existing control" }));
  expect(screen.getByText("Not found in backend")).toBeTruthy();
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/workspace?resource=control")).toBe(true);
});
it("clears old observations on a failed refresh and rejects results from a different revision", async () => {
  const snapshot = { revision: 2, actor: { id: "u", name: "Author", role: "User", unit: "ISS" }, state: { entities: [{ id: "control", name: "Existing control", kind: "Guardrail", status: "TEST PASSED", version: 1, updated: "2026-10-21T00:00:00Z" }], audit: [] }, jobs: {}, bindings: {} };
  let mode = "ok";
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url.includes("?resource=")) { if (mode === "fail") throw new Error("offline"); return Response.json({ id: "control", revision: mode === "stale" ? 3 : 2, status: "available", message: "Backend resource readable", checkedAt: "2026-10-21T00:01:00Z" }); }
    return Response.json(snapshot);
  }));
  render(<NmgrMode demo={<p>Demo</p>} />);
  fireEvent.click(await screen.findByRole("button", { name: "Existing control" }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh backend status" }));
  expect(await screen.findByText("Backend resource readable")).toBeTruthy();
  mode = "fail"; fireEvent.click(await screen.findByRole("button", { name: "Refresh backend status" }));
  expect(await screen.findByText(/api_unreachable.*Cannot reach the Marketplace API/)).toBeTruthy();
  expect(screen.queryByText("Backend resource readable")).toBeNull();
  mode = "stale"; fireEvent.click(await screen.findByRole("button", { name: "Refresh backend status" }));
  expect(await screen.findByText("Workspace changed during the query. Refresh backend status again.")).toBeTruthy();
  expect(screen.queryByText("Backend resource readable")).toBeNull();
});
it("fails closed when runtime configuration is unavailable", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 503 })));
  render(<NmgrMode demo={<p>Fabricated demo data</p>} />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Fabricated demo data")).toBeNull();
});
it("never silently switches the real V2 entry to mock data", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ mode: "mock" })));
  render(<NmgrMode demo={<p>Fabricated demo data</p>} />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Fabricated demo data")).toBeNull();
});
it("shows draft sync failures and lets the authorized author reconcile", async () => {
  const snapshot = { revision: 2, actor: { id: "u", name: "Author", role: "User", unit: "ISS" }, state: { entities: [{ id: "control", name: "Unsynced control", provider: "NeMo", kind: "Guardrail", status: "DRAFT", version: 1, unit: "ISS", runs: [], refs: [], updated: "2026-10-21T00:00:00Z" }], audit: [] }, jobs: { control: { actor: "u", canResume: true, purpose: "draft-sync", status: "uncertain", phase: "sync-profile-save", message: "Response lost" } }, bindings: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => url === "/api/marketplace-config?workspace=v3" ? Response.json({ mode: "live" }) : Response.json(snapshot)));
  render(<NmgrMode demo={<p>Demo</p>} />);
  fireEvent.click(await screen.findByText("Unsynced control"));
  expect(await screen.findByText("NeMo draft sync: outcome needs verification")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reconcile with NeMo" })).toBeTruthy();
  expect(screen.getByLabelText("Remote resource ID")).toBeTruthy();
});
it.each(["Guardrail", "Profile"] as const)("creates %s with a hidden stable ID and retains the form when a save is rejected", async kind => {
  localStorage.setItem("nmgr-owner", "IT Admin");
  window.history.replaceState(null, "", "/v3/guardrails?role=tech");
  const snapshot = { revision: 3, actor: { id: "real-author", name: "Real author", role: "User", unit: "RMG" }, state: { entities: [], audit: [] }, jobs: {}, bindings: {} };
  let sent: any;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/commands") { sent = JSON.parse(init!.body as string); return Response.json({ error: { message: "Workspace changed. Review before retrying." } }, { status: 409 }); }
    return Response.json(snapshot);
  }));
  render(<NmgrMode demo={<p>Fabricated demo data</p>} />);
  expect(await screen.findByText("Real author")).toBeTruthy();
  expect((screen.getByLabelText("Workbench") as HTMLSelectElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Guardrail Deployment" })).toBeNull();
  if (kind === "Profile") fireEvent.click(screen.getByRole("button", { name: "Profiles" }));
  fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "New Profile" : "New Guardrail" }));
  expect(screen.queryByLabelText("ID")).toBeNull();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New control" } });
  fireEvent.change(screen.getByLabelText(kind === "Guardrail" ? "Control intent" : "Use case"), { target: { value: "Block secrets" } });
  fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "Save Draft" : /^Save$/ }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Workspace changed"));
  expect(screen.getByLabelText("Name")).toBeTruthy();
  expect(sent.expectedRevision).toBe(3);
  const firstId = sent.draft.id;
  expect(firstId).toMatch(new RegExp(`^${kind === "Guardrail" ? "gr" : "pf"}-[0-9a-f-]{36}$`));
  expect(firstId).toMatch(/^[a-z][a-z0-9-]{2,63}$/);
  const firstRequest = sent.requestId;
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Corrected name" } });
  fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "Save Draft" : /^Save$/ }));
  await waitFor(() => expect(sent.requestId).not.toBe(firstRequest));
  expect(sent.draft.id).toBe(firstId);
  expect(sent.draft.status).toBeUndefined(); expect(sent.role).toBeUndefined();
  expect(screen.queryByText("Fabricated demo data")).toBeNull();
});
it("keeps only View in Tech tasks and offers Configure then Go Evaluate in the detail", async () => {
  const item = liveEntity("guardrail-abc", "Guardrail", { availableActions: ["implement"], status: "DRAFT", deployed: null });
  const fetcher = serveWorkspace([item], "IT Admin");
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (url !== "/api/nmgr/commands") return response;
    const saved = await response.json();
    const command = JSON.parse(String(init?.body));
    saved.revision++;
    Object.assign(saved.state.entities[0], { config: command.config, sourcePending: false, status: "TEST READY", effectiveStatus: "TEST READY", availableActions: ["evaluate"] });
    return Response.json(saved);
  });
  render(<NmgrMode />);
  const view = await screen.findByRole("button", { name: "View guardrail-abc" });
  expect(view.textContent).toBe("View");
  expect(screen.queryByRole("button", { name: /^Configure/ })).toBeNull();
  fireEvent.click(view);
  fireEvent.click(await screen.findByRole("button", { name: "Configure" }));
  const dialog = within(screen.getByRole("dialog", { name: "Tech Configuration" }));
  expect(dialog.queryByLabelText("Guardrail provider")).toBeNull();
  fireEvent.change(dialog.getByRole("combobox", { name: /Scanner type/ }), { target: { value: "regex" } });
  fireEvent.change(dialog.getByRole("textbox", { name: /Regex pattern/ }), { target: { value: String.raw`\bSECRET\b` } });
  fireEvent.click(dialog.getByRole("button", { name: "Save configuration" }));
  expect(await screen.findByRole("button", { name: "Go Evaluate" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(await screen.findByRole("button", { name: "View guardrail-abc" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Go Evaluate/ })).toBeNull();
});

it("resizes the Tech drawer, preserves JSON in full screen and confirms unsaved edits", async () => {
  serveWorkspace([liveEntity("custom", "Guardrail", { availableActions: ["implement"], status: "DRAFT", deployed: null })], "IT Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "View custom" }));
  const configure = await screen.findByRole("button", { name: "Configure" });
  fireEvent.click(configure);
  const drawer = screen.getByRole("dialog", { name: "Tech Configuration" });
  const handle = screen.getByRole("separator");
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  expect(drawer.style.width).toBe("660px");
  fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
  expect(drawer.style.width).toBe("100vw");
  expect(screen.queryByLabelText("Source")).toBeNull();
  const editor = screen.getByRole("textbox", { name: "NeMo Policy JSON" });
  fireEvent.keyDown(editor, { key: "Tab" });
  const content = (editor as HTMLTextAreaElement).value;
  expect(JSON.parse(content).kind).toBe("Policy");
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(drawer.style.width).toBe("660px");
  expect((screen.getByLabelText("NeMo Policy JSON") as HTMLTextAreaElement).value).toBe(content);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(configure);
  expect(screen.getByRole("dialog").style.width).toBe("660px");
  expect((screen.getByLabelText("NeMo Policy JSON") as HTMLTextAreaElement).value).toBe("");
});

it("corrects a rejected draft in place and refreshes the filtered page after sync", async () => {
  const entities = Array.from({ length: 11 }, (_, i) => liveEntity(`record-${i}`, "Guardrail", { availableActions: ["implement"], status: "DRAFT", deployed: null, sourcePending: true }));
  const fetcher = serveWorkspace(entities, "IT Admin");
  const original = fetcher.getMockImplementation()!;
  const revisions: number[] = [];
  fetcher.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (url !== "/api/nmgr/commands") return response;
    const command = JSON.parse(String(init?.body));
    revisions.push(command.expectedRevision);
    const saved = await response.json();
    saved.revision = revisions.length + 1;
    const status = revisions.length === 1 ? "DRAFT" : "TEST READY";
    Object.assign(saved.state.entities[10], { config: command.config, sourcePending: false, status, effectiveStatus: status, availableActions: status === "DRAFT" ? ["implement"] : ["evaluate"] });
    saved.jobs[command.id] = { actor: "u", purpose: "draft-sync", phase: "sync-policy-save", status: revisions.length === 1 ? "failed" : "done",
      canCorrect: revisions.length === 1, message: "Check rule ID\nSupplemental diagnostics" };
    return Response.json(saved);
  });
  render(<NmgrMode />);
  const search = await screen.findByLabelText("Search records");
  fireEvent.change(search, { target: { value: "record-" } });
  choose("Control Unit", "ISS");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));

  expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^View record-/ }));
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  fireEvent.keyDown(within(screen.getByRole("dialog")).getByLabelText("NeMo Policy JSON"), { key: "Tab" });
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  expect(await screen.findByText("Check rule ID")).toBeTruthy();
  expect(screen.queryByLabelText("Guardrail provider")).toBeNull();
  const editor = within(screen.getByRole("dialog")).getByLabelText("NeMo Policy JSON") as HTMLTextAreaElement;
  const policy = JSON.parse(editor.value);
  policy.rules[0].id = "fixed";
  fireEvent.change(editor, { target: { value: JSON.stringify(policy) } });
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await screen.findByText("Saved and synced to an unpublished NeMo draft.");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(revisions).toEqual([1, 2]);
  fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
  expect(window.location.hash).toBe("#Guardrail/repository/");
  expect(screen.getByText("Page 2 / 2")).toBeTruthy();
  expect((screen.getByLabelText("Search records") as HTMLInputElement).value).toBe("record-");
  expect(screen.getByRole("combobox", { name: "Control Unit" }).textContent).toBe("ISS");
  expect(screen.getByRole("table")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
});

it("keeps edits available for copying and blocks another save if the record has changed", async () => {
  const record = liveEntity("conflicting", "Guardrail", { availableActions: ["implement"], status: "DRAFT", deployed: null });
  const fetcher = serveWorkspace([record], "IT Admin");
  const original = fetcher.getMockImplementation()!;
  let rejected = false;
  fetcher.mockImplementation(async (url, init) => {
    if (url === "/api/nmgr/commands") {
      rejected = true;
      return Response.json({ error: { message: "Workspace changed" } }, { status: 409 });
    }
    const response = await original(url, init);
    if (!rejected || url !== "/api/nmgr/workspace") return response;
    const latest = await response.json();
    latest.revision++;
    latest.state.entities[0].description = "Changed by another user";
    return Response.json(latest);
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "View conflicting" }));
  fireEvent.click(await screen.findByRole("button", { name: "Configure" }));
  fireEvent.keyDown(screen.getByLabelText("NeMo Policy JSON"), { key: "Tab" });
  const content = (screen.getByLabelText("NeMo Policy JSON") as HTMLTextAreaElement).value;
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await screen.findByText(/This record changed/);
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(true);
  expect((screen.getByLabelText("NeMo Policy JSON") as HTMLTextAreaElement).value).toBe(content);
});

it("withholds Configure while draft synchronization needs verification", async () => {
  const fetcher = serveWorkspace([liveEntity("uncertain", "Guardrail", { status: "DRAFT", deployed: null })], "IT Admin");
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (url !== "/api/nmgr/workspace") return response;
    const snapshot = await response.json();
    snapshot.jobs.uncertain = { actor: "u", purpose: "draft-sync", phase: "sync-policy-save", status: "uncertain" };
    return Response.json(snapshot);
  });
  render(<NmgrMode />);
  expect(await screen.findByText("Needs review")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "uncertain" }));
  expect(screen.getByRole("button", { name: "Reconcile with NeMo" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
});

it("lets Tech correct a definitely rejected draft configuration", async () => {
  const snapshot = { revision: 2, actor: { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" }, state: { entities: [liveEntity("control", "Guardrail", { name: "Rejected control", status: "DRAFT", availableActions: ["implement"], deployed: null, updated: "2026-10-21T00:00:00Z" })], audit: [] }, jobs: { control: { actor: "tech", canResume: true, canCorrect: true, purpose: "draft-sync", status: "failed", phase: "sync-policy-save" } }, bindings: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: string, _init?: RequestInit) => url === "/api/marketplace-config?workspace=v3" ? Response.json({ mode: "live" }) : Response.json(snapshot)));
  render(<NmgrMode />);
  fireEvent.click(await screen.findByText("Rejected control"));
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(await screen.findByRole("button", { name: "Save configuration" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Evaluate" })).toBeNull();
});
it("saves one automatically versioned configuration without a Tech provider choice", async () => {
  let sent: any;
  const snapshot = { revision: 1, sources: ["NeMo", "F5"], actor: { id: "tech", name: "Engineer", role: "IT Admin", unit: "ISS" }, state: { entities: [liveEntity("pending-control", "Guardrail", { availableActions: ["implement"], deployed: null, status: "DRAFT", sourcePending: true })], audit: [] }, jobs: {}, bindings: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/commands") { sent = JSON.parse(init!.body as string); return Response.json({ error: { message: "test conflict" } }, { status: 409 }); }
    return Response.json(snapshot);
  }));
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "pending-control" }));
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  expect(screen.queryByLabelText("Guardrail provider")).toBeNull();
  expect(screen.queryByLabelText("Version name")).toBeNull();
  expect(screen.queryByLabelText("Version description")).toBeNull();
  expect(screen.getByRole("dialog", { name: "Tech Configuration" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: /LLM prompt/ }), { target: { value: "Block secrets" } });
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await waitFor(() => expect(sent?.config.versionName).toBe("v1"));
  expect(sent).not.toHaveProperty("provider");
  expect(sent.action).toBe("implement");
  expect(await screen.findByText("test conflict", { exact: false })).toBeTruthy();
  expect((screen.getByRole("textbox", { name: /LLM prompt/ }) as HTMLTextAreaElement).value).toBe("Block secrets");
});
it("explains NeMo custom JSON and prevents natural-language synchronization without losing the input", async () => {
  const fetcher = serveWorkspace([liveEntity("custom-control", "Guardrail", { availableActions: ["implement"], deployed: null, status: "DRAFT" })], "IT Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "custom-control" }));
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  const editor = screen.getByRole("textbox", { name: "NeMo Policy JSON" });
  expect(screen.queryByRole("textbox", { name: /LLM prompt/ })).toBeNull();
  expect(screen.queryByLabelText("Direction")).toBeNull();
  fireEvent.change(editor, { target: { value: "Block private customer information" } });
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("valid NeMo Policy JSON");
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(false);
  expect((editor as HTMLTextAreaElement).value).toBe("Block private customer information");
  const missingStage = { schema_version: 1, kind: "Policy", rules: [{ id: "control" }], tests: [] };
  fireEvent.change(editor, { target: { value: JSON.stringify(missingStage) } });
  expect(screen.getByRole("alert").textContent).toContain("rule stages");
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(true);
  const definition = JSON.stringify({ ...missingStage, rules: [{ id: "control", stages: ["input"] }] });
  fireEvent.change(editor, { target: { value: definition } });
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(true));
  const call = fetcher.mock.calls.find(([url]) => url === "/api/nmgr/commands")!;
  expect(JSON.parse(call[1]!.body as string).config.content).toBe(definition);
});
it("retains the input while switching between prompt and JSON formats", async () => {
  const snapshot = { revision: 1, sources: ["NeMo", "F5"], actor: { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" }, state: { entities: [liveEntity("source-control", "Guardrail", { availableActions: ["implement"], deployed: null, status: "DRAFT", sourcePending: true })], audit: [] }, jobs: {}, bindings: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url === "/api/marketplace-config?workspace=v3" ? { mode: "live" } : snapshot)));
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "source-control" }));
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  fireEvent.change(screen.getByRole("textbox", { name: /LLM prompt/ }), { target: { value: "Block secrets" } });
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(false);
  fireEvent.change(screen.getByRole("combobox", { name: /Scanner type/ }), { target: { value: "policy" } });
  expect((screen.getByRole("textbox", { name: "NeMo Policy JSON" }) as HTMLTextAreaElement).value).toBe("Block secrets");
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByRole("combobox", { name: /Scanner type/ }), { target: { value: "custom" } });
  expect(screen.getByRole("button", { name: "Save configuration" }).hasAttribute("disabled")).toBe(false);
});
it("labels a saved NeMo custom definition as Policy JSON instead of an LLM prompt", async () => {
  serveWorkspace([liveEntity("saved-custom", "Guardrail", { deployed: null, status: "TEST READY", availableActions: ["evaluate"], config: { scannerType: "custom", content: '{"kind":"Policy"}', direction: "request", versionName: "v1", versionDescription: "" } })], "IT Admin");
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "saved-custom" }));
  expect(screen.getByRole("heading", { name: "NeMo Policy JSON" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "LLM prompt" })).toBeNull();
  expect(screen.getByText("Custom Policy (JSON)")).toBeTruthy();
  expect(screen.getByText("Defined by Policy rule stages")).toBeTruthy();
});
it("keeps source selection out of User requests even when F5 is configured", async () => {
  let sent: any;
  const snapshot = { revision: 1, sources: ["NeMo", "F5"], actor: { id: "author", name: "Author", role: "User", unit: "ISS" }, state: { entities: [], audit: [] }, jobs: {}, bindings: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/commands") { sent = JSON.parse(init!.body as string); return Response.json({ error: { message: "test conflict" } }, { status: 409 }); }
    return Response.json(snapshot);
  }));
  render(<NmgrMode demo={<p>Demo</p>} />);
  fireEvent.click(await screen.findByRole("button", { name: "New Guardrail" }));
  expect(screen.queryByLabelText("Source")).toBeNull();
  expect(screen.queryByLabelText("ID")).toBeNull();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "F5 control" } });
  fireEvent.change(screen.getByLabelText("Control intent"), { target: { value: "Block secrets" } });
  fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
  await waitFor(() => expect(sent?.draft).toBeTruthy()); expect(sent.draft).not.toHaveProperty("provider");
});

it("shows an F5 configuration error with a trace reference while keeping NeMo usable", async () => {
  const fetcher = serveWorkspace([liveEntity("nemo-policy", "Guardrail")]);
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    const response = await original(url, init);
    if (url !== "/api/nmgr/workspace") return response;
    return Response.json({ ...await response.json(), sourceErrors: { F5: { code: "f5_config_invalid", message: "Check F5 URL and Token", requestId: "f5-reference" } } });
  });
  render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "nemo-policy" })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("f5-reference");
  fireEvent.click(screen.getByRole("button", { name: "New Guardrail" }));
  expect(screen.getByLabelText("Name")).toBeTruthy();
});

it.each([false, true])("retries an F5-only revision conflict only if NeMo state is unchanged (changed=%s)", async changed => {
  const entity = liveEntity("nemo-control", "Guardrail", { status: "DRAFT", deployed: null });
  const base = { revision: 1, sources: ["NeMo", "F5"], actor: { id: "u", name: "Author", role: "User", unit: "ISS" }, state: { entities: [entity], audit: [] }, jobs: {}, bindings: {} };
  let attempts = 0;
  const latest = { ...base, revision: 2, state: { ...base.state, entities: changed ? [{ ...entity, name: "Changed remotely" }] : base.state.entities } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    if (url === "/api/nmgr/commands") {
      attempts++;
      if (attempts === 1) return Response.json({ error: { code: "workspace_revision_changed", message: "Workspace changed" } }, { status: 409 });
      expect(JSON.parse(init!.body as string).expectedRevision).toBe(2);
      return Response.json({ ...latest, revision: 3 });
    }
    return Response.json(attempts ? latest : base);
  }));
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "New Guardrail" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New NeMo control" } });
  fireEvent.change(screen.getByLabelText("Control intent"), { target: { value: "Block secrets" } });
  fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
  if (changed) {
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Workspace changed"));
    expect(attempts).toBe(1);
  } else await waitFor(() => expect(attempts).toBe(2));
});

it("shows a provider evaluation as running while the preceding operation finishes", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=tech#Guardrail/tests/accepted-control");
  const fetcher = serveWorkspace([liveEntity("accepted-control", "Guardrail", { status: "TEST READY" })], "IT Admin");
  const original = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path, init) => {
    const response = await original(path, init);
    if (path !== "/api/nmgr/workspace") return response;
    const snapshot = await response.json();
    snapshot.jobs["accepted-control"] = { phase: "sync-policy-read", purpose: "draft-sync", status: "pending", actor: "u" };
    snapshot.evaluationJobs = { task: { resourceId: "accepted-control", status: "pending", phase: "running" } };
    return Response.json(snapshot);
  });
  render(<NmgrMode />);
  expect(await screen.findByText("Evaluation running")).toBeTruthy();
  expect(screen.queryByText(/queued|in queue/i)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
it("reports missing Evaluation configuration without offering inline cases or submitting a command", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=tech#Guardrail/tests/ne-mo-live");
  const record = liveEntity("ne-mo-live", "Guardrail", {
    status: "TEST READY", availableActions: ["evaluate"], deployed: null, sourcePending: false, provider: "NeMo",
    config: { scannerType: "keyword", direction: "request", content: "secret", versionName: "v1", versionDescription: "" },
  });
  const fetcher = vi.fn(async (url: string) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live", independentEvaluation: false });
    if (url.includes("/guardrail-evaluation?")) return Response.json({ error: { message: "Evaluation URL is missing." } }, { status: 503 });
    return Response.json({ revision: 1, actor: { id: "tech", name: "Tech", role: "IT Admin", unit: "ISS" }, state: { entities: [record], audit: [] }, jobs: {}, bindings: {} });
  });
  vi.stubGlobal("fetch", fetcher);
  render(<NmgrMode />);
  expect(await screen.findByText("ne-mo-live")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Acceptance tests (required for sign-off)" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Run tests" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Independent evaluation" })).toBeNull();
  expect(screen.queryByText("Provider acceptance for sign-off")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Evaluate Guardrail" }));
  expect(await drawer.findByText("Evaluation URL is missing.")).toBeTruthy();
  expect(drawer.queryByText(/Should block|Should allow|Examples|Mock evaluation/i)).toBeNull();
  expect(drawer.queryByLabelText("Dataset")).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => url === "/api/nmgr/commands")).toBe(false);
});

it("hides terminal lifecycle records from the workbench list", async () => {
  serveWorkspace([
    liveEntity("active-control", "Guardrail", { availableActions: ["implement"], status: "DRAFT", deployed: null }),
    liveEntity("cancelled-control", "Guardrail", { status: "CANCELED", deployed: null }),
    liveEntity("retired-control", "Guardrail", { status: "DECOMMISSIONED", deployed: 1 }),
  ], "IT Admin");
  render(<NmgrMode />);
  expect(await screen.findByRole("button", { name: "active-control" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "cancelled-control" })).toBeNull();
  expect(screen.queryByRole("button", { name: "retired-control" })).toBeNull();
});

it("takes Tech from the unified Profiles list to the evaluation form", async () => {
  localStorage.setItem("nmgr-owner", "User");
  window.history.replaceState(null, "", "/v3/guardrails?role=user#Profile/repository/");
  const profile = liveEntity("retail-profile", "Profile", { name: "Retail Banking Assistant", status: "TEST READY", deployed: null, refs: ["guard-one"] });
  const guard = liveEntity("guard-one", "Guardrail", { name: "PII protection" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live", demoRoleSwitching: true });
    const requested = new Headers(init?.headers).get("X-Marketplace-Role");
    const role = requested === "IT Admin" ? "IT Admin" : requested === "User Admin" ? "User Admin" : "User";
    if (url.includes("/guardrail-evaluation?")) {
      expect(requested).toBe("IT Admin");
      return evaluationSetup(url);
    }
    const item = { ...profile, availableActions: role === "IT Admin" ? ["evaluate"] : [] };
    return Response.json({ revision: 1, actor: { id: role, name: role, role, unit: "ISS" }, state: { entities: [item, guard], audit: [] }, jobs: {}, bindings: {} });
  }));
  render(<NmgrMode />);
  expect(await screen.findByRole("heading", { name: "Profiles" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "View Retail Banking Assistant" }));
  expect(screen.queryByRole("button", { name: /evaluate/i })).toBeNull();
  fireEvent.change(screen.getByLabelText("Workbench"), { target: { value: "IT Admin" } });
  fireEvent.click(await screen.findByRole("button", { name: "Profiles" }));
  fireEvent.click(await screen.findByRole("button", { name: "View Retail Banking Assistant" }));
  fireEvent.click(await screen.findByRole("button", { name: "Go Evaluate" }));
  expect(screen.getByRole("dialog", { name: "Evaluate Profile" })).toBeTruthy();
  expect(await screen.findByRole("option", { name: "Customer secrets · v3" })).toBeTruthy();
  expect(screen.queryByRole("columnheader", { name: "Backend Status" })).toBeNull();
  expect(screen.getByLabelText("Dataset")).toBeTruthy();
});

it("shows a compact backend summary in the list and collapses raw sync diagnostics in details", async () => {
  const control = liveEntity("synced-control", "Guardrail", { status: "DEPLOYED", provider: "NeMo" });
  serveWorkspace([control], "User", {
    "synced-control@1": { draftSyncedAt: "2026-12-08T00:24:10Z", released: true, publishedVersion: "r2-abc", policyId: "mp-workspace-synced-control-v1" },
  });
  window.history.replaceState(null, "", "/v3/guardrails?role=user");
  render(<NmgrMode />);
  const row = (await screen.findByRole("button", { name: "synced-control" })).closest("tr")!;
  expect(within(row).getByText("Deployed")).toBeTruthy();
  expect(within(row).queryByText("Not queried")).toBeNull();
  expect(within(row).queryByText(/Confirmed:/)).toBeNull();
  expect(screen.queryByText("Not queried")).toBeNull();
  fireEvent.click(within(row).getByRole("button", { name: "synced-control" }));
  const details = screen.getByText("Backend details").closest("details")!;
  expect(details.hasAttribute("open")).toBe(false);
  expect(within(details).getByText(/NeMo draft sync: synchronized/)).toBeTruthy();
  expect(within(details).getByText("Published version: r2-abc")).toBeTruthy();
  expect(details.textContent).not.toMatch(/Deployed project|Evaluation project/);
  expect(screen.queryByText("Not queried")).toBeNull();
});

it("renders the Guardrail Evaluation queue with the same compact filters and table as Profile Evaluation", async () => {
  window.history.replaceState(null, "", "/v3/guardrails?role=tech#Guardrail/tests/");
  const control = liveEntity("testable-control", "Guardrail", { name: "Customer Support Filter", status: "TEST READY", deployed: null, unit: "ISS", attributes: { bu: "IBG", agent: "Customer", data: "Personal data" }, updated: "2026-12-08T00:25:10Z" });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/marketplace-config?workspace=v3") return Response.json({ mode: "live" });
    const role = new Headers(init?.headers).get("X-Marketplace-Role") ?? "IT Admin";
    return Response.json({ revision: 1, actor: { id: "tech", name: "Demo Tech", role, unit: "ISS" }, state: { entities: [control], audit: [] }, jobs: {}, bindings: {} });
  }));
  render(<NmgrMode />);
  const list = await screen.findByRole("region", { name: "Guardrail Evaluation" });
  expect(within(list).getByRole("button", { name: "Customer Support Filter" })).toBeTruthy();
  expect(within(list).getByLabelText("Search guardrails")).toBeTruthy();
  expect(within(list).getByRole("group", { name: "Status" })).toBeTruthy();
  expect(within(list).getByRole("group", { name: "BSU" })).toBeTruthy();
  const provider = within(list).getByRole("group", { name: "Provider" });
  fireEvent.click(within(provider).getByRole("checkbox", { name: "F5" }));
  expect(within(list).queryByRole("button", { name: "Customer Support Filter" })).toBeNull();
  fireEvent.click(within(provider).getByRole("checkbox", { name: "F5" }));
  expect(within(list).getByRole("columnheader", { name: "Guardrail" })).toBeTruthy();
  expect(within(list).queryByRole("columnheader", { name: "Backend Status" })).toBeNull();
  expect(within(list).getByText("NeMo · v1")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Profiles" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Profile Deployment" })).toBeNull();
});

it("adds filtered F5 defaults and a custom rule together without crossing providers", async () => {
  const provider = "F5";
  const defaults = ["first", "second"].map(id => liveEntity(id, "Guardrail", { provider,
    imported: { remoteId: id, available: true, checkedAt: "2026-12-01", bindable: true, policyBindings: [],
      f5: { packageId: "shared", versions: [], scannerBindings: [], packageBindings: [] } } }));
  serveWorkspace([...defaults, liveEntity("custom", "Guardrail", { provider }), liveEntity("other", "Guardrail")]);
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Profiles" }));
  fireEvent.click(screen.getByRole("button", { name: "New Profile" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "custom" }));
  fireEvent.click(screen.getByRole("button", { name: "Add all matches · F5 (2)" }));
  expect(screen.getByText("3 selected")).toBeTruthy();
  expect((screen.getByRole("checkbox", { name: "other" }) as HTMLInputElement).disabled).toBe(true);
});

it("confirms remaining upstream counts in V3 and only submits reviewed backup IDs", async () => {
  const backup = liveEntity("cleanup-rule", "Guardrail", {
    status: "CANCELED", deployed: null, canManageTrash: true,
    cleanup: { nemo: 1, f5: 2, unverified: true, partial: true, busy: false },
  });
  const fetcher = serveWorkspace([backup]);
  const original = fetcher.getMockImplementation()!;
  const sent: unknown[] = [];
  fetcher.mockImplementation(async (url, init) => {
    const result = await original(url, init);
    if (url !== "/api/nmgr/commands") return result;
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ...await result.json(), revision: 2, state: { entities: [], audit: [] } });
  });
  render(<NmgrMode />);
  fireEvent.click(await screen.findByRole("button", { name: "Trash" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete cleanup-rule permanently" }));
  const confirm = within(await screen.findByRole("alertdialog"));
  expect(confirm.getByText("Upstream deletion · NeMo × 1 · F5 × 2")).toBeTruthy();
  expect(confirm.getByText(/Previously removed/)).toBeTruthy();
  expect(confirm.getByText(/without a verified Workspace/)).toBeTruthy();
  expect(sent).toEqual([]);
  fireEvent.click(confirm.getByRole("button", { name: "Delete backups and resources" }));
  await screen.findByText(/Backups deleted. Upstream resources without/);
  expect(sent).toEqual([{ type: "purge", ids: ["cleanup-rule"], expectedRevision: 1, requestId: expect.any(String), deleteUpstream: true }]);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});
