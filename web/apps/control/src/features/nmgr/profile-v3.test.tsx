/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveForm } from "./live-form";
import type { Entity, Run, State } from "./model";
import { ProfileDetail } from "./profile-detail";
import { ProfileEvaluationWorkbench } from "./profile-evaluation";

afterEach(() => cleanup());

const updated = "2026-12-17T10:08:41.000Z";
function entity(id: string, kind: "Guardrail" | "Profile", patch: Partial<Entity> = {}): Entity {
  return {
    id, kind, name: id, description: `${id} description`, unit: "ISS", location: "SG", custodian: "Yann GUO", approver: "Feng ZONG",
    mandatory: false, provider: "NeMo", status: "DRAFT", version: 1, deployed: kind === "Guardrail" ? 1 : null, updated, policies: [],
    refs: kind === "Profile" ? ["guard-one", "guard-two"] : [], deployedRefs: [], attributes: { bu: "IBG", agent: "Customer", data: "Personal data" },
    runs: [], mode: "Normal", threshold: 5, ...patch,
  };
}
function stateWith(profile: Entity): State {
  return { entities: [profile, entity("guard-one", "Guardrail", { name: "PII protection" }), entity("guard-two", "Guardrail", { name: "Secret protection" })], audit: [] };
}
function reportRun(passed: boolean): Run {
  return {
    id: "run-one", version: 1, configurationRevision: 0, base: null, dataset: passed ? "Profile acceptance suite" : "uploaded-cases.json",
    datasetSource: passed ? "acceptance-suite" : "custom", passed, start: updated, end: updated, cases: 2, tester: "IT Admin",
    evidence: { source: "NeMo", status: passed ? "passed" : "failed", failureReason: passed ? null : "One or more cases did not pass.",
      results: [
        { caseId: "case-1", name: "Block sensitive data", policyId: "remote-pii", expectedDecision: "block", actualDecision: "block", passed: true, phase: "input" },
        { caseId: "case-2", name: "Allow greeting", policyId: "remote-secret", expectedDecision: "allow", actualDecision: passed ? "allow" : "block", passed, phase: "input", reason: passed ? undefined : "Unexpected block" },
      ] },
    report: {
      metrics: { accuracy: passed ? 100 : 50, precision: passed ? 1 : 0, recall: 1, f1: passed ? 1 : 0, falsePositiveRate: passed ? 0 : 100, p95LatencyMs: 206 },
      guardrailBreakdown: passed ? [] : [],
      interaction: { multipleMatches: 0, conflictingActions: 0, coverageGaps: 0, falsePositives: passed ? 0 : 1 },
    },
  };
}

describe("V3 Profile user workflow", () => {
  it("offers Save Draft and Save & Request Evaluation in the creation form", async () => {
    const profile = entity("profile-one", "Profile", { status: "DRAFT" });
    const state = stateWith(profile);
    const onSave = vi.fn(async (_draft: { id: string; kind: string; name: string; refs: string[] }, _intent?: string) => {});
    render(<LiveForm kind="Profile" state={state} sources={["NeMo"]} mode="create" controlUnit="ISS" approvers={["Feng ZONG"]} busy={false} onCancel={vi.fn()} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Retail Banking Assistant" } });
    fireEvent.change(screen.getByLabelText("Use case"), { target: { value: "Help customers" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /PII protection/ }));
    expect(screen.getByRole("button", { name: "Save Draft" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]?.[1]).toBe("save");
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ kind: "Profile", name: "Retail Banking Assistant", refs: ["guard-one"] });
    fireEvent.click(screen.getByRole("button", { name: "Save & Request Evaluation" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1]?.[1]).toBe("request-evaluation");
    expect(onSave.mock.calls[1]?.[0].id).toBe(onSave.mock.calls[0]?.[0].id);
  });

  it("saves a Draft and opens the confirmation sheet before sending it to Tech", async () => {
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "DRAFT" });
    const onRequestEvaluation = vi.fn(async () => true), onEdit = vi.fn(), onBack = vi.fn();
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={onBack} onEdit={onEdit} onRequestEvaluation={onRequestEvaluation} onRequestSignoff={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText("Active Ver.: None · 2 Guardrails Set")).toBeTruthy();
    expect(screen.getByText("Request evaluation to send this configuration to Tech.")).toBeTruthy();
    const workflow = screen.getByRole("list", { name: "Workflow: Draft" });
    expect(within(workflow).getByText("Draft")).toBeTruthy();
    expect(within(workflow).getByText("Evaluation ready")).toBeTruthy();
    expect(within(workflow).getByText("Evaluation passed")).toBeTruthy();
    expect(within(workflow).getByText("Sign-off requested")).toBeTruthy();
    expect(within(workflow).getByText("Signed off")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Profile" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Request Evaluation" }));
    const sheet = screen.getByRole("dialog", { name: "Request Profile Evaluation" });
    expect(within(sheet).getByText("Review the current revision before confirming this action.")).toBeTruthy();
    expect(within(sheet).getByText("Target 1.0 · Base None")).toBeTruthy();
    expect(within(sheet).getByText("PII protection")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Send to Tech" }));
    await waitFor(() => expect(onRequestEvaluation).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Request Profile Evaluation" })).toBeNull());
  });

  it("reviews a passing Profile report and requests sign-off from the bottom of the report", async () => {
    const run = reportRun(true);
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST PASSED", configurationRevision: 0, runs: [run] });
    const onRequestSignoff = vi.fn(async () => true);
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={vi.fn()} onEdit={vi.fn()} onRequestEvaluation={vi.fn(async () => true)} onRequestSignoff={onRequestSignoff} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByText("Review the results before requesting sign-off.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review results" }));
    const report = screen.getByRole("region", { name: "Profile Results" });
    expect(within(report).getByRole("heading", { name: "Retail Banking Assistant" })).toBeTruthy();
    expect(within(report).getByText("Overall performance")).toBeTruthy();
    for (const label of ["Accuracy", "Precision", "Recall", "F1 score", "False positive rate", "P95 latency"]) expect(within(report).getByText(label)).toBeTruthy();
    expect(within(report).getByText("206 ms")).toBeTruthy();
    expect(within(report).getByText("Guardrail breakdown")).toBeTruthy();
    expect(within(report).getByText("Guardrail interaction")).toBeTruthy();
    expect(within(report).getByText("Test cases (2)")).toBeTruthy();
    const signoff = within(report).getByRole("button", { name: "Request signoff" });
    expect((signoff as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(signoff);
    const confirm = screen.getByRole("dialog", { name: "Confirm sign-off request" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Request Signoff" }));
    await waitFor(() => expect(onRequestSignoff).toHaveBeenCalledTimes(1));
  });

  it("shows failed evidence expanded and keeps Request signoff disabled until Tech re-runs", () => {
    const run = reportRun(false);
    const profile = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST FAILED", configurationRevision: 0, runs: [run] });
    render(<ProfileDetail item={profile} state={stateWith(profile)} role="User" busy={false} onBack={vi.fn()} onEdit={vi.fn()} onRequestEvaluation={vi.fn(async () => true)} onRequestSignoff={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    expect(screen.getByRole("list", { name: "Workflow: Evaluation failed" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review results" }));
    const report = screen.getByRole("region", { name: "Profile Results" });
    expect(within(report).getByRole("alert").textContent).toContain("Review failed cases with Tech");
    expect(within(report).getByRole("button", { name: "Request signoff" }).hasAttribute("disabled")).toBe(true);
    expect(report.querySelector("details")?.hasAttribute("open")).toBe(true);
    expect(within(report).getByText("Unexpected block")).toBeTruthy();
  });
});

describe("V3 Profile Evaluation Tech workbench", () => {
  const ready = entity("profile-one", "Profile", { name: "Retail Banking Assistant", status: "TEST READY", configurationRevision: 0, updated: "2026-12-17T10:08:41.000Z" });
  const draft = entity("profile-two", "Profile", { name: "Other Profile", status: "DRAFT", unit: "RMG", attributes: { bu: "CBG", agent: "Employee", data: "Financial" }, updated: "2026-12-16T08:00:00.000Z" });
  const state = { entities: [ready, draft, ...stateWith(ready).entities.slice(1)], audit: [] };

  it("renders the evaluation sidebar entry and filters Profiles by status, unit and business facets", () => {
    render(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="" busy={false} onSelect={vi.fn()} onRunEvaluation={vi.fn(async () => true)} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    const list = screen.getByRole("region", { name: "Profile Evaluation" });
    expect(within(list).getByRole("button", { name: "Retail Banking Assistant" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Other Profile" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Status" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "BSU" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Agent type" })).toBeTruthy();
    expect(within(list).getByRole("group", { name: "Data type" })).toBeTruthy();
    fireEvent.click(within(within(list).getByRole("group", { name: "Status" })).getByLabelText("Draft"));
    expect(within(list).queryByRole("button", { name: "Retail Banking Assistant" })).toBeNull();
    expect(within(list).getByRole("button", { name: "Other Profile" })).toBeTruthy();
    fireEvent.change(within(list).getByLabelText("Search profiles"), { target: { value: "retail" } });
    // The Draft filter is still active, so the ready Retail profile stays hidden.
    expect(within(list).queryByRole("button", { name: "Retail Banking Assistant" })).toBeNull();
  });

  it("opens a side page from the row, runs the native suite and can upload a custom JSON dataset", async () => {
    const onSelect = vi.fn();
    const onRunEvaluation = vi.fn(async (_item: Entity, _input: { dataset: string; cases?: Array<{ input: string; expected: "allow" | "block"; phase: "input" | "output" }> }) => true);
    const { rerender } = render(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="" busy={false} onSelect={onSelect} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Retail Banking Assistant" }));
    expect(onSelect).toHaveBeenCalledWith("profile-one");
    fireEvent.click(screen.getByRole("button", { name: "Open Retail Banking Assistant" }));
    expect(onSelect).toHaveBeenCalledTimes(2);
    rerender(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="profile-one" busy={false} onSelect={onSelect} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    const side = screen.getByRole("dialog", { name: "Profile Evaluation details" });
    expect(within(side).getByText("Active Ver.: None · 2 Guardrails Set")).toBeTruthy();
    expect(within(side).getByRole("button", { name: "← Back to Profile Evaluation" })).toBeTruthy();
    fireEvent.click(within(side).getByRole("button", { name: "Run Evaluation" }));
    let sheet = screen.getByRole("dialog", { name: "Evaluate Profile" });
    expect((within(sheet).getByLabelText("Dataset") as HTMLSelectElement).value).toBe("suite");
    expect(within(sheet).getByText("Target 1.0 · Base None")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Run Evaluation" }));
    await waitFor(() => expect(onRunEvaluation).toHaveBeenCalledTimes(1));
    expect(onRunEvaluation.mock.calls[0]?.[0].id).toBe("profile-one");
    expect(onRunEvaluation.mock.calls[0]?.[1]).toEqual({ dataset: "Profile acceptance suite" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Evaluate Profile" })).toBeNull());

    rerender(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="profile-one" busy={false} onSelect={onSelect} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    // Re-open the side page after the successful run closed the sheet.
    if (!screen.queryByRole("dialog", { name: "Profile Evaluation details" })) {
      // A real shell keeps the selected Profile; the test helper rerenders it directly below.
      rerender(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="" busy={false} onSelect={onSelect} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Open Retail Banking Assistant" }));
      rerender(<ProfileEvaluationWorkbench items={[ready, draft]} state={state} role="IT Admin" selectedId="profile-one" busy={false} onSelect={onSelect} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    }
    fireEvent.click(within(screen.getByRole("dialog", { name: "Profile Evaluation details" })).getByRole("button", { name: "Run Evaluation" }));
    sheet = screen.getByRole("dialog", { name: "Evaluate Profile" });
    const file = new File([JSON.stringify([{ input: "my account is 123", expected: "block", phase: "input" }, { input: "hello", expected: "allow" }])], "cases.json", { type: "application/json" });
    fireEvent.change(within(sheet).getByLabelText("Upload custom dataset"), { target: { files: [file] } });
    await waitFor(() => expect((within(sheet).getByLabelText("Dataset") as HTMLSelectElement).value).toBe("custom"));
    expect(within(sheet).getByText(/2 custom cases loaded/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Run Evaluation" }));
    await waitFor(() => expect(onRunEvaluation).toHaveBeenCalledTimes(2));
    expect(onRunEvaluation.mock.calls[1]?.[1]).toEqual({ dataset: "cases.json", cases: [
      { input: "my account is 123", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" },
    ] });
  });

  it("rejects malformed custom datasets before calling the backend", async () => {
    render(<ProfileEvaluationWorkbench items={[ready]} state={state} role="IT Admin" selectedId="profile-one" busy={false} onSelect={vi.fn()} onRunEvaluation={vi.fn(async () => true)} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Run Evaluation" }));
    const sheet = screen.getByRole("dialog", { name: "Evaluate Profile" });
    const file = new File([JSON.stringify([{ input: "hello", expected: "maybe" }])], "bad.json", { type: "application/json" });
    fireEvent.change(within(sheet).getByLabelText("Upload custom dataset"), { target: { files: [file] } });
    expect(await within(sheet).findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("expected must be allow or block"));
    expect((within(sheet).getByRole("button", { name: "Run Evaluation" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("requires an uploaded dataset for an F5 Profile and submits its parsed cases", async () => {
    const f5 = entity("f5-profile", "Profile", { name: "F5 Banking Assistant", provider: "F5", status: "TEST READY", configurationRevision: 0, refs: ["guard-one"] });
    const f5State = { entities: [f5, entity("guard-one", "Guardrail", { provider: "F5", name: "F5 PII Scanner" })], audit: [] };
    const onRunEvaluation = vi.fn(async (_item: Entity, _input: { dataset: string; cases?: Array<{ input: string; expected: "allow" | "block"; phase: "input" | "output" }> }) => true);
    render(<ProfileEvaluationWorkbench items={[f5]} state={f5State} role="IT Admin" selectedId="f5-profile" busy={false} onSelect={vi.fn()} onRunEvaluation={onRunEvaluation} onReconcile={vi.fn(async () => true)} onOpenGuardrail={vi.fn()} />);
    const side = screen.getByRole("dialog", { name: "Profile Evaluation details" });
    fireEvent.click(within(side).getByRole("button", { name: "Run Evaluation" }));
    const sheet = screen.getByRole("dialog", { name: "Evaluate Profile" });
    expect((within(sheet).getByLabelText("Dataset") as HTMLSelectElement).value).toBe("custom");
    expect(within(sheet).getByText(/F5 Profiles do not expose a native acceptance suite/)).toBeTruthy();
    expect((within(sheet).getByRole("button", { name: "Run Evaluation" }) as HTMLButtonElement).disabled).toBe(true);
    const file = new File([JSON.stringify([{ input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" }])], "f5-cases.json", { type: "application/json" });
    fireEvent.change(within(sheet).getByLabelText("Upload custom dataset"), { target: { files: [file] } });
    await waitFor(() => expect(within(sheet).getByText(/2 custom cases loaded/)).toBeTruthy());
    const run = within(sheet).getByRole("button", { name: "Run Evaluation" }) as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    await waitFor(() => expect(onRunEvaluation).toHaveBeenCalledTimes(1));
    expect(onRunEvaluation.mock.calls[0]?.[1]).toEqual({ dataset: "f5-cases.json", cases: [
      { input: "secret", expected: "block", phase: "input" }, { input: "hello", expected: "allow", phase: "input" },
    ] });
  });
});
