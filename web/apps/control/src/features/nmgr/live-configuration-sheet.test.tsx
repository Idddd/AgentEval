/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LiveConfigurationSheet } from "./live-configuration-sheet";
import type { Entity } from "./model";

const item: Entity = {
  id: "guard-one", kind: "Guardrail", name: "Customer support", description: "Detect confidential markers",
  location: "ALL", unit: "ISS", custodian: "Owner", approver: "Alex", mandatory: false,
  status: "DRAFT", version: 2, deployed: 1, updated: "2026-12-24T00:00:00Z", sourcePending: true,
  refs: [], deployedRefs: [], runs: [], policies: [], mode: "Normal", threshold: 5,
  attributes: { agent: "ALL", data: "ALL", bu: "ALL" },
};
const props = { item, sources: ["NeMo", "F5"] as ("NeMo" | "F5")[], busy: false, stale: false, rejection: undefined,
  onClose: vi.fn(), onSave: vi.fn(async () => {}) };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("uses the Policy stages when switching away from an output-only prompt", () => {
  render(<LiveConfigurationSheet {...props} />);
  const scanner = screen.getByRole("combobox", { name: /Scanner type/ });
  fireEvent.change(scanner, { target: { value: "custom" } });
  fireEvent.change(screen.getByRole("combobox", { name: /Direction/ }), { target: { value: "response" } });
  fireEvent.change(scanner, { target: { value: "policy" } });
  fireEvent.keyDown(screen.getByRole("textbox", { name: /NeMo Policy JSON/ }), { key: "Tab" });
  expect(screen.getByText(/Direction from rules/).textContent).toContain("Input");
  expect(screen.queryByRole("combobox", { name: /Direction/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ direction: "request" }), expect.any(Function));
});

it("keeps the revision and intent visible while editing one Regex for both providers", () => {
  render(<LiveConfigurationSheet {...props} />);
  const scope = within(screen.getByRole("region", { name: "Guardrail revision" }));
  expect(scope.getByText("Customer support")).toBeTruthy();
  expect(scope.getByText("Target v2.0 · Base v1.0")).toBeTruthy();
  expect(scope.getByText("Alex")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Control Intent" }).textContent).toContain(item.description);
  expect(screen.queryByRole("combobox", { name: /provider/i })).toBeNull();
  expect(screen.queryByLabelText("Version name")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: /Scanner type/ }), { target: { value: "regex" } });
  fireEvent.change(screen.getByRole("combobox", { name: /Direction/ }), { target: { value: "request" } });
  const button = screen.getByRole("button", { name: "Save configuration" });
  expect(button.hasAttribute("disabled")).toBe(true);
  const pattern = String.raw`(?i)\bsecret\b`;
  fireEvent.change(screen.getByRole("textbox", { name: /Regex pattern/ }), { target: { value: pattern } });
  expect(screen.getByText("Evaluate").parentElement?.textContent).toContain("NeMo and F5");
  fireEvent.click(button);
  expect(props.onSave).toHaveBeenCalledWith({
    scannerType: "regex", content: pattern, direction: "request", versionName: "v2", versionDescription: "",
  }, expect.any(Function));
});

it("retains precise provider errors and edits, then disables save on a stale revision", async () => {
  const onSave = vi.fn(async (_config: unknown, onError: (message: string) => void) => onError("Unsupported expression\nCheck the flag."));
  const configured = { ...item, sourcePending: false, provider: "F5" as const,
    config: { scannerType: "regex" as const, direction: "response" as const, versionName: "v2", versionDescription: "", content: "secret" } };
  const view = render(<LiveConfigurationSheet {...props} item={configured} onSave={onSave} />);
  expect(screen.getByText("Evaluate").parentElement?.textContent).toContain("with F5.");
  const editor = screen.getByRole("textbox", { name: /Regex pattern/ }) as HTMLTextAreaElement;
  const button = screen.getByRole("button", { name: "Save configuration" });
  fireEvent.change(editor, { target: { value: "secret.*" } });
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Unsupported expression"));
  expect(screen.getByText("Technical details")).toBeTruthy();
  expect(props.onClose).not.toHaveBeenCalled();
  expect(editor.value).toBe("secret.*");
  view.rerender(<LiveConfigurationSheet {...props} item={configured} onSave={onSave} stale />);
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("This record changed");
  expect(editor.value).toBe("secret.*");
});
