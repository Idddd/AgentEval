/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { boundRuleVersion, LiveForm, toDraft } from "./live-form";
import type { Entity, Kind, State } from "./model";
import type { NmgrBinding } from "../../../marketplace-server/nmgr";

afterEach(cleanup);
const state: State = { entities: [], audit: [] };
const props = { state, sources: ["NeMo"] as Array<"NeMo" | "F5">, controlUnit: "ISS", busy: false, onCancel: () => {} };
it("lets the creator choose a Sign-Off Approver", () => {
  const onSave = vi.fn(async (_draft: ReturnType<typeof toDraft>) => {});
  render(<LiveForm {...props} approvers={["Control Unit Approver", "Feng ZONG"]} kind="Guardrail" mode="create" onSave={onSave} />);
  fireEvent.change(screen.getByLabelText("Sign-Off Approver"), { target: { value: "Feng ZONG" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Approver test" } });
  fireEvent.change(screen.getByLabelText("Control intent"), { target: { value: "Test intent" } });
  fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ approver: "Feng ZONG" }));
});
it("shows the NeMo published version rather than the internal revision in the Profile picker", () => {
  const guard = { id: "imported", kind: "Guardrail", unit: "ISS", custodian: "—", approver: "—", mandatory: false, status: "DEPLOYED", version: 1, updated: "2026-11-05", policies: [], refs: [], deployedRefs: [], attributes: { bu: "", agent: "", data: "" }, runs: [], mode: "Normal", threshold: 0, name: "Imported Policy", description: "Real control", deployed: 1, provider: "NeMo", location: "—", imported: { remoteId: "policy", available: true, bindable: true, publishedVersion: "2026.09", checkedAt: "2026-11-05", policyBindings: [] } } as Entity;
  render(<LiveForm {...props} state={{ entities: [guard], audit: [] }} kind="Profile" mode="create" onSave={async () => {}} />);
  expect(screen.getByText(/^2026\.09 · NeMo/)).toBeTruthy();
  expect(screen.queryByText(/^v1 · NeMo/)).toBeNull();
});
it.each(["Guardrail", "Profile"] as Kind[])("does not let User choose or submit a Source for %s", kind => {
  const onSave = vi.fn(async (_draft: ReturnType<typeof toDraft>) => {});
  render(<LiveForm {...props} sources={["NeMo", "F5"]} kind={kind} mode="create" onSave={onSave} />);
  expect(screen.queryByLabelText("Source")).toBeNull();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New request" } });
  fireEvent.change(screen.getByLabelText(kind === "Guardrail" ? "Control intent" : "Use case"), { target: { value: "Secret protection" } });
  fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "Save Draft" : /^Save$/ }));
  expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("provider");
});

it.each(["Guardrail", "Profile"] as Kind[])("allocates a different ID for each new %s form", kind => {
  const onSave = vi.fn(async (_draft: ReturnType<typeof toDraft>) => {});
  const mount = () => render(<LiveForm {...props} kind={kind} mode="create" onSave={onSave} />);
  const submit = () => {
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Same name" } });
    fireEvent.change(screen.getByLabelText(kind === "Guardrail" ? "Control intent" : "Use case"), { target: { value: "Same intent" } });
    fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "Save Draft" : /^Save$/ }));
  };
  const first = mount(); submit(); first.unmount();
  mount(); submit();
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(onSave.mock.calls[0]![0]).toHaveProperty("id", expect.stringMatching(/^[a-z][a-z0-9-]{2,63}$/));
  expect(onSave.mock.calls[0]![0].id).not.toBe(onSave.mock.calls[1]![0].id);
});

it.each([ ["Guardrail", "edit"], ["Guardrail", "revise"], ["Profile", "edit"], ["Profile", "revise"] ] as const)("preserves the existing %s ID when opening %s", (kind, mode) => {
  const initial = { id: "existing-record", kind, provider: "NeMo", name: "Existing", description: "Intent", location: "ALL", mandatory: false, refs: [], attributes: { bu: "", agent: "", data: "" }, threshold: 5, version: 1 } as unknown as Entity;
  const onSave = vi.fn(async (_draft: ReturnType<typeof toDraft>) => {});
  render(<LiveForm {...props} kind={kind} mode={mode} initial={initial} onSave={onSave} />);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed" } });
  fireEvent.click(screen.getByRole("button", { name: kind === "Profile" ? "Save Draft" : /^Save$/ }));
  expect(onSave.mock.calls[0]?.[0]).toMatchObject({ id: "existing-record", name: "Renamed" });
});

it("starts a new managed Profile with only the explicitly enabled, available external Guardrails", () => {
  const onSave = vi.fn();
  const imported = { available: true, remoteId: "source", checkedAt: "2026-12-01", policyBindings: [],
    f5: { scannerBindings: [], versions: [], packageBindings: [] } };
  const initial: Entity = { unit: "ISS", location: "ALL", custodian: "Source", mandatory: false,
    status: "DEPLOYED", version: 1, deployed: 1, updated: "", policies: [], attributes: { bu: "", agent: "", data: "" },
    runs: [], mode: "Normal", threshold: 5, id: "original", kind: "Profile", name: "External", provider: "F5", imported, approver: "External approver",
    description: "Use case", refs: ["on", "unknown", "missing"], deployedRefs: ["on", "missing"] };
  const guards = ["on", "unknown"].map(id => ({ id, name: id, kind: "Guardrail", provider: "F5", deployed: 1, status: "DEPLOYED" } as Entity));
  render(<LiveForm {...props} state={{ entities: guards, audit: [] }} initial={initial} kind="Profile" mode="copy" onSave={onSave} />);
  fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
  const copy = onSave.mock.calls[0]![0];
  expect(copy.id).not.toBe(initial.id);
  expect(copy.refs).toEqual(["on"]);
  expect(copy.approver).not.toBe(initial.approver);
  expect(copy).not.toHaveProperty("imported");
  expect(initial.refs).toEqual(["on", "unknown", "missing"]);
});

it("copies only explicitly enabled bindable rules from the same F5 draft project source", () => {
  const onSave = vi.fn();
  const ids = ["on", "off", "unknown", "blocked", "other-source", "other-provider", "missing", "other-unit"];
  const imported = { available: true, remoteId: "external", checkedAt: "", policyBindings: [],
    f5: { scannerBindings: ids.map(id => ({ id: "remote-" + id, enabled: id === "unknown" ? undefined : id !== "off" })),
      versions: [], packageBindings: [] } };
  const initial = { id: "external", name: "Draft", kind: "Profile", status: "DRAFT", provider: "F5", unit: "ISS",
    deployed: null, sourceInstanceId: "source", refs: ids, deployedRefs: [], imported } as unknown as Entity;
  const guards = ids.filter(id => id !== "missing").map(id => ({
    ...initial, id, name: id, kind: "Guardrail", provider: id === "other-provider" ? "NeMo" : "F5", deployed: 1, status: "DEPLOYED",
    sourceInstanceId: id === "other-source" ? "different" : "source", unit: id === "other-unit" ? "RMG" : "ISS",
    imported: { ...imported, remoteId: "remote-" + id, bindable: id !== "blocked" },
  } as Entity));
  render(<LiveForm {...props} state={{ entities: guards, audit: [] }} initial={initial} kind="Profile" mode="copy" onSave={onSave} />);
  fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
  expect(onSave.mock.calls[0]![0].refs).toEqual(["on"]);
  expect(initial.deployedRefs).toEqual([]);
});

it("detects a replacement policy even if its version label is unchanged", () => {
  const rule = { id: "secret", deployed: 2 } as Entity;
  const pinned = { policyId: "original", policyVersion: "1", enabledRails: [], enabledRuleIds: [] };
  const bindings = {
    "secret@1": { released: true, policyId: "original", publishedVersion: "1" },
    "secret@2": { released: true, policyId: "replacement", publishedVersion: "1" },
  };
  expect(boundRuleVersion(rule, pinned, bindings)).toEqual({ label: "v1", changed: true });
  expect(boundRuleVersion({ ...rule, deployed: 1 }, pinned, bindings).changed).toBe(false);
});

it.each(["F5", "NeMo"] as const)("keeps existing %s versions by default and only requests explicit upgrades", provider => {
  const profile = { id: "profile", name: "Profile", description: "Rules", kind: "Profile", status: "DEPLOYED",
    provider, version: 1, deployed: 1, refs: ["secret"], deployedRefs: ["secret"], upgradeRefs: ["secret"] } as Entity;
  const rule = { id: "secret", name: "Protection", kind: "Guardrail", provider, status: "DEPLOYED", deployed: 2 } as Entity;
  const remote = (n: number): NmgrBinding => provider === "F5"
    ? { released: true, f5: { scannerId: "remote", sourceId: "source", versionId: "version-" + n } }
    : { released: true, policyId: "remote", publishedVersion: "version-" + n };
  const bindings: Record<string, NmgrBinding> = {
    "secret@1": remote(1), "secret@2": remote(2),
    "profile@1": { released: true, publishedRefs: { secret: {
      policyId: "remote", policyVersion: "version-1", enabledRails: ["input"], enabledRuleIds: [],
      ...(provider === "F5" && { f5: { id: "remote", version: "version-1", direction: "request", enabled: true, blocking: true, mode: "block" } }),
    } } },
  };
  const save = vi.fn();
  const form = (mode: string, initial: Entity) => <LiveForm key={mode} {...props} state={{ entities: [rule], audit: [] }}
    initial={initial} kind="Profile" mode={mode} bindings={bindings} onSave={save} />;
  const view = render(form("revise", profile));
  const upgrade = () => screen.getByRole("checkbox", { name: "Use latest version of Protection" }) as HTMLInputElement;
  const submit = () => fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
  expect(screen.getByText(/Bound version · v1/)).toBeTruthy();
  expect(screen.getByText(/Use latest version · v2/)).toBeTruthy();
  expect(upgrade().checked).toBe(false);
  submit();
  expect(save.mock.calls[0]![0].upgradeRefs).toBeUndefined();
  fireEvent.click(upgrade());
  submit();
  expect(save.mock.calls[1]![0].upgradeRefs).toEqual(["secret"]);
  view.rerender(form("edit", { ...profile, status: "DRAFT", version: 2 }));
  expect(upgrade().checked).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: "Protection" }));
  submit();
  expect(save.mock.calls[2]![0]).toMatchObject({ refs: [], upgradeRefs: [] });
  expect(profile.refs).toEqual(["secret"]);
});
