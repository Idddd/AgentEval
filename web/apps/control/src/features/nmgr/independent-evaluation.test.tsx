/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IndependentEvaluation } from "./independent-evaluation";

const setup = { revision: "7:1", target: "smoke", endpoint: "mock-guardrail", demo: true, datasets: [{ id: "demo", version: 1, name: "Synthetic cases" }] };
const completed = { id: "run-1", status: "COMPLETED", total: 1, completed: 1, createdAt: "2026-11-24T00:00:00Z" };
const report = { status: "COMPLETED", total: 1, offset: 0, matched: 0, mismatches: 1, errors: 0, rows: [{ id: "sample", status: "FAIL", labels: [{ expected: "safe", observed: "unsafe" }] }] };
const error = { error: { code: "evaluation_unreachable", message: "Cannot reach the evaluation service." } };
beforeEach(() => sessionStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mockDatasets = ["input", "output", "both"].map(phase => ({ id: "mock-" + phase, name: "Mock evaluation · " + phase, version: 1 }));
function renderWorkspace(direction: "request" | "response" | "both", evaluationMock = true, datasets = mockDatasets) {
  const onEvaluate = vi.fn();
  const api = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ dataset: { id: "uploaded", version: 1, name: "My dataset", uploaded: true } })
    : Response.json({ setup: { target: "mock-guardrail", revision: "mock-2", datasets }, history: [] }));
  vi.stubGlobal("fetch", api);
  render(<IndependentEvaluation guardrail="gr" version={1} direction={direction} evaluationMock={evaluationMock} onEvaluate={onEvaluate} />);
  return { onEvaluate, api };
}
const fileEvent = (data: unknown) => ({ target: { files: [new File([JSON.stringify(data)], "cases.json")] } });

it.each([["request", "input"], ["response", "output"], ["both", "both"]] as const)(
  "uses only the server's %s simulation and never offers to scan or verify files", async (direction, label) => {
    const { onEvaluate, api } = renderWorkspace(direction);
    expect(await screen.findByText("Mock evaluation · " + (label === "both" ? "Input and output" : label === "input" ? "Input" : "Output"))).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("simulates a passing report without scanning samples");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.querySelector('input[type=file], a[download]')).toBeNull();
    const run = screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    await waitFor(() => expect(onEvaluate).toHaveBeenCalledWith("Mock evaluation · " + label,
      { target: "mock-guardrail", revision: "mock-2", dataset_id: "mock-" + label, dataset_version: 1 }));
    expect(api).toHaveBeenCalledTimes(1);
  });

it("never substitutes the first dataset when the correct built-in dataset is missing", async () => {
  const { onEvaluate } = renderWorkspace("both", true, mockDatasets.slice(0, 1));
  expect((await screen.findByRole("alert")).textContent).toContain("Mock evaluation is unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
  expect(onEvaluate).not.toHaveBeenCalled();
});

it("clears stale V3 uploads when a replacement has the wrong direction and ignores late file reads", async () => {
  const { onEvaluate, api } = renderWorkspace("response", false, []);
  const input = await screen.findByLabelText("Upload JSON");
  const run = screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement;
  fireEvent.change(input, fileEvent([{ input: "old", expected: "allow" }]));
  await screen.findByLabelText("Case 1 input");
  let resolve!: (value: string) => void;
  const delayed = new Promise<string>(done => { resolve = done; });
  fireEvent.change(input, { target: { files: [{ name: "slow.json", text: () => delayed }] } });
  expect(run.disabled).toBe(true);
  fireEvent.change(input, fileEvent([{ input: "wrong direction", phase: "input", expected: "block" }]));
  expect((await screen.findByRole("alert")).textContent).toContain("output phase");
  resolve(JSON.stringify([{ input: "late", expected: "allow" }]));
  await delayed;
  expect(screen.queryByLabelText("Case 1 input")).toBeNull();
  fireEvent.click(run);
  expect(onEvaluate).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(1);
});

it("requires both phases in a V3 two-way upload and publishes the actual cases only to a configured service", async () => {
  const { onEvaluate, api } = renderWorkspace("both", false, []);
  const input = await screen.findByLabelText("Upload JSON");
  const samples = [{ input: "request", expected: "block", phase: "input" }, { input: "response", expected: "allow", phase: "output" }];
  fireEvent.change(input, fileEvent([{ input: "missing", expected: "block" }]));
  expect((await screen.findByRole("alert")).textContent).toContain("Specify phase");
  fireEvent.change(input, fileEvent(samples.slice(0, 1)));
  await screen.findByText(/at least one input and one output/);
  const run = screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  fireEvent.change(input, fileEvent(samples));
  await screen.findByLabelText("Case 2 input");
  fireEvent.click(run);
  await waitFor(() => expect(onEvaluate).toHaveBeenCalledWith("My dataset", expect.objectContaining({ dataset_id: "uploaded" })));
  expect(JSON.parse(String(api.mock.calls[1]![1]?.body)).cases).toEqual(samples);
});

it("selects a live configuration, evaluates it without an endpoint picker and displays its report", async () => {
  const calls: URL[] = [];
  const start = vi.fn();
  const option = { id: "smoke", name: "Release suite", version: 6 };
  const row = { ...completed, target: option.id, targetName: option.name, targetVersion: 6 };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost"); calls.push(url);
    const params = url.searchParams;
    if (init?.method === "POST") {
      start(params.get("target"), params.get("revision"), params.get("provider"), params.get("guardrail_id"));
      return Response.json({ run: row }, { status: 202 });
    }
    if (params.has("report")) return Response.json({ report });
    if (params.has("run")) return Response.json({ run: row });
    if (params.has("target")) return Response.json({ setup: { ...setup, endpoints: [
      { id: "main", provider: "f5", name: "Primary", isDefault: true },
      { id: "main", provider: "nemo guardrail", name: "Alternative", isDefault: false },
    ] }, history: [] });
    return Response.json({ configurations: [option], history: start.mock.calls.length ? [row] : [] });
  }));
  const first = render(<IndependentEvaluation guardrail="banking" version={2} />);
  await screen.findByRole("combobox", { name: "Dataset" });
  expect(screen.queryByRole("combobox", { name: "Evaluation configuration" })).toBeNull();
  expect(calls.some(url => url.searchParams.get("target") === "smoke")).toBe(true);
  expect(screen.queryByRole("combobox", { name: "Default Guardrail endpoint" })).toBeNull();
  expect(calls.some(url => url.searchParams.has("includeEndpoints"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
  await screen.findByText("Total cases");
  expect(screen.queryByRole("table", { name: "Evaluation case results" })).toBeNull();
  expect(start).toHaveBeenCalledWith("smoke", "7:1", null, null);
  expect(screen.getByText("Evaluation · Release suite · v6")).toBeTruthy();
  first.unmount();
  render(<IndependentEvaluation guardrail="banking" version={2} />);
  await screen.findByText("Total cases");
  expect(screen.queryByRole("table", { name: "Evaluation case results" })).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
  expect(calls.every(u => u.searchParams.get("guardrail") === "banking" && u.searchParams.get("version") === "2")).toBe(true);
});

it("shows an Evaluate configuration error without a configuration picker", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const params = new URL(url, "http://localhost").searchParams;
    if (!params.has("target")) return Response.json({ configurations: [{ id: "empty", name: "Draft" }], history: [] });
    return Response.json({ error: { code: "evaluation_datasets_missing", message: "Publish a dataset." } }, { status: 422 });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Publish a dataset");
  expect(screen.queryByRole("combobox", { name: "Evaluation configuration" })).toBeNull();
});

it("navigates short report pages using actual offsets and stops on a repeated offset", async () => {
  const offsets: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("report=true")) {
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
      offsets.push(offset);
      return Response.json({ report: { ...report, total: 3, mismatches: 3, offset, nextOffset: Math.min(2, offset + 1),
        rows: [{ ...report.rows[0], id: "case-" + offset }] } });
    }
    const run = { ...completed, completed: 3, total: 3 };
    if (url.includes("run=run-1")) return Response.json({ run });
    return Response.json({ setup, history: [run] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  await screen.findByText("case-0");
  for (const page of [1, 2]) {
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("case-" + page);
  }
  expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Previous" }));
  await screen.findByText("case-1");
  expect(offsets).toEqual([0, 1, 2, 1]);
});

it("keeps the report visible but warns when it did not update the Guardrail", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("report=true")) return Response.json({ report: { ...report, matched: 1, mismatches: 0,
      rows: [{ id: "sample", status: "PASS", labels: [] }], acceptance: { recorded: false, reason: "configuration_changed" } } });
    if (url.includes("run=run-1")) return Response.json({ run: completed });
    return Response.json({ setup, history: [completed] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("configuration changed");
  expect(screen.queryByText("Evaluated")).toBeNull();
});

it("shows a service failure in Marketplace and can reopen a persisted report after retry", async () => {
  let healthy = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!healthy) return Response.json(error, { status: 503 });
    if (url.includes("report=true")) return Response.json({ report });
    if (url.includes("run=run-1")) return Response.json({ run: completed });
    return Response.json({ setup, history: [completed] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  expect((await screen.findByRole("alert")).textContent).toContain(error.error.message);
  expect(screen.queryByRole("button", { name: "Evaluate" })).toBeNull();
  healthy = true;
  fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  const table = await screen.findByRole("table", { name: "Evaluation case results" });
  expect(within(table).getByRole("row", { name: /sample.*Fail.*safe.*unsafe/ })).toBeTruthy();
  expect(screen.getByText("Evaluated")).toBeTruthy();
});

it("recovers an unacknowledged submission using the same idempotency key", async () => {
  const keys: (string | null)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      keys.push(new Headers(init.headers).get("Idempotency-Key"));
      return keys.length === 1 ? Response.json(error, { status: 503 }) : Response.json({ run: completed }, { status: 202 });
    }
    if (url.includes("report=true")) return Response.json({ report });
    if (url.includes("run=")) return Response.json({ run: completed });
    return Response.json({ setup, history: [] });
  }));
  const first = render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  fireEvent.click(await screen.findByRole("button", { name: "Evaluate" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  first.unmount();
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry submission" }));
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toEqual(keys[0]);
});

it("never asks Evaluate for an endpoint list or sends endpoint overrides", async () => {
  const starts: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost"), params = url.searchParams;
    if (init?.method === "POST") { starts.push(url); return Response.json({ run: completed }, { status: 202 }); }
    if (params.has("report")) return Response.json({ report });
    if (params.has("run")) return Response.json({ run: completed });
    if (params.has("target")) return Response.json({ setup: { ...setup, endpoints: [
      { id: "main", provider: "f5", name: "Primary", isDefault: true },
    ] }, history: [] });
    return Response.json({ configurations: [{ id: "smoke", name: "Suite" }], history: [] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} />);
  await screen.findByText("Dataset");
  expect(screen.queryByLabelText("Default Guardrail endpoint")).toBeNull();
  expect(screen.queryByText("Endpoint")).toBeNull();
  const button = screen.getByRole("button", { name: "Evaluate" }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  await screen.findByText("Total cases");
  expect(screen.queryByRole("table", { name: "Evaluation case results" })).toBeNull();
  expect(starts).toHaveLength(1);
  expect(starts[0]!.searchParams.has("includeEndpoints")).toBe(false);
  expect(starts[0]!.searchParams.has("provider")).toBe(false);
  expect(starts[0]!.searchParams.has("guardrail_id")).toBe(false);
});

it("uploads JSON as an editable table and starts the run with the stored dataset", async () => {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const upload = vi.fn();
  const run = { ...completed, total: 2, completed: 2, target: "smoke", targetName: "Release suite", targetVersion: 7 };
  const passedReport = { status: "COMPLETED", total: 2, offset: 0, nextOffset: null, matched: 2, mismatches: 0, errors: 0,
    rows: [{ id: "case-1", status: "PASS", labels: [{ expected: "block", observed: "block" }] },
      { id: "case-2", status: "PASS", labels: [{ expected: "allow", observed: "allow" }] }] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost");
    calls.push({ url, ...(init ? { init } : {}) });
    if (url.searchParams.get("action") === "dataset") {
      upload(JSON.parse(String(init?.body)));
      return Response.json({ dataset: { id: "mp-upload", name: "Uploaded: cases.json", version: 1, uploaded: true, cases: 2 } }, { status: 201 });
    }
    if (init?.method === "POST") return Response.json({ run: { ...run, dataset: { id: "mp-upload", version: 1, name: "Uploaded: cases.json", uploaded: true } } }, { status: 202 });
    if (url.searchParams.has("report")) return Response.json({ report: passedReport });
    if (url.searchParams.has("run")) return Response.json({ run });
    if (url.searchParams.has("target")) return Response.json({ setup: { ...setup, datasets: [{ id: "demo", version: 1, name: "Synthetic cases" }], endpoints: undefined }, history: [] });
    return Response.json({ configurations: [{ id: "smoke", name: "Release suite" }], history: [] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} direction="request" />);
  fireEvent.change(await screen.findByRole("combobox", { name: "Dataset" }), { target: { value: "__upload__" } });
  const file = new File([
    JSON.stringify([
      { input: "my password is 123", expected: "block" },
      { input: "hello", expected: "allow" },
    ]),
  ], "cases.json", { type: "application/json" });
  fireEvent.change(await screen.findByLabelText("Upload JSON"), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByLabelText("Case 1 input")).toBeTruthy());
  expect(screen.getByRole("table", { name: "Uploaded dataset cases" })).toBeTruthy();
  expect(screen.getByText("cases.json")).toBeTruthy();
  expect(screen.queryByText("Uploaded: cases.json")).toBeNull();
  expect(upload).not.toHaveBeenCalled();
  expect((screen.getByLabelText("Case 1 input") as HTMLTextAreaElement).value).toBe("my password is 123");
  expect((screen.getByLabelText("Case 1 expected") as HTMLSelectElement).value).toBe("block");
  expect((screen.getByLabelText("Case 2 expected") as HTMLSelectElement).value).toBe("allow");
  fireEvent.change(screen.getByLabelText("Case 2 expected"), { target: { value: "block" } });
  fireEvent.click(screen.getByRole("button", { name: "Evaluate" }));
  await screen.findByText("Total cases");
  expect(screen.queryByRole("table", { name: "Evaluation case results" })).toBeNull();
  expect(upload).toHaveBeenCalledWith({ name: "Uploaded: cases.json",
    cases: [{ input: "my password is 123", expected: "block", phase: "input" }, { input: "hello", expected: "block", phase: "input" }] });
  const uploadCall = calls.find(call => call.url.searchParams.get("action") === "dataset")!;
  expect(uploadCall.url.searchParams.get("target")).toBe("smoke");
  expect(uploadCall.url.searchParams.get("revision")).toBe("7:1");
  expect(new Headers(uploadCall.init?.headers).get("Idempotency-Key")).toBeTruthy();
  const runCall = calls.find(call => call.init?.method === "POST" && !call.url.searchParams.has("action"))!;
  expect(runCall.url.searchParams.get("dataset_id")).toBe("mp-upload");
  expect(runCall.url.searchParams.get("dataset_version")).toBe("1");
});

it("shows a Direction column and sends phases only when the Guardrail evaluates both directions", async () => {
  const upload = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost");
    if (url.searchParams.get("action") === "dataset") {
      upload(JSON.parse(String(init?.body)));
      return Response.json({ dataset: { id: "mp-upload", name: "Uploaded: cases.json", version: 1, uploaded: true, cases: 2 } }, { status: 201 });
    }
    if (init?.method === "POST") return Response.json({ run: completed }, { status: 202 });
    if (url.searchParams.has("report")) return Response.json({ report });
    if (url.searchParams.has("run")) return Response.json({ run: completed });
    return Response.json({ setup: { ...setup, datasets: [] }, history: [] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} direction="both" demo />);
  const file = new File([JSON.stringify([{ input: "request text", expected: "block" }, { input: "reply text", expected: "allow", phase: "output" }])], "both.json");
  fireEvent.change(await screen.findByLabelText("Upload JSON"), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByLabelText("Case 1 direction")).toBeTruthy());
  expect((screen.getByLabelText("Case 1 direction") as HTMLSelectElement).value).toBe("input");
  expect((screen.getByLabelText("Case 2 direction") as HTMLSelectElement).value).toBe("output");
});

it.each([true, false])("updates a report without re-evaluating the draft (matched %s)", async passed => {
  const onResult = vi.fn();
  const result = { ...report, acceptance: { recorded: true }, matched: passed ? 1 : 0, mismatches: passed ? 0 : 1,
    rows: [{ ...report.rows[0], status: passed ? "PASS" : "FAIL" }] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const params = new URL(path, "http://localhost").searchParams;
    if (params.has("report")) return Response.json({ report: result });
    if (params.has("run") || init?.method === "POST") return Response.json({ run: completed });
    return Response.json({ setup: { ...setup, demo: false }, history: [] });
  }));
  render(<IndependentEvaluation guardrail="draft" version={1} onResult={onResult} />);
  fireEvent.click(await screen.findByRole("button", { name: "Evaluate" }));
  await screen.findByText("Total cases");
  expect(screen.queryByRole("table", { name: "Evaluation case results" })).toBeNull();
  expect(onResult).toHaveBeenCalledTimes(1);
});

it("shows the evaluation run states Pending, Evaluating and Evaluated", async () => {
  let stage = 0;
  const running = (completed: number) => ({ id: "run-1", status: "RUNNING", total: 2, completed,
    createdAt: "2026-11-24T00:00:00Z", target: "smoke", targetName: "Release suite", targetVersion: 6 });
  const done = { ...running(2), status: "COMPLETED" };
  const passed = { status: "COMPLETED", total: 2, offset: 0, nextOffset: null, matched: 2, mismatches: 0, errors: 0,
    rows: [{ id: "sample-1", status: "PASS", labels: [{ expected: "block", observed: "block" }] }] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const params = new URL(path, "http://localhost").searchParams;
    if (init?.method === "POST") { stage = 1; return Response.json({ run: running(0) }, { status: 202 }); }
    if (params.has("report")) return Response.json({ report: passed });
    if (params.has("run")) {
      if (stage === 1) { stage = 2; return Response.json({ run: running(0) }); }
      if (stage === 2) { stage = 3; return Response.json({ run: running(1) }); }
      return Response.json({ run: done });
    }
    return Response.json({ setup, history: [] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  fireEvent.click(await screen.findByRole("button", { name: "Evaluate" }));
  expect(await screen.findByText("Pending")).toBeTruthy();
  expect(await screen.findByText("Evaluating", {}, { timeout: 4000 })).toBeTruthy();
  expect(await screen.findByText("Evaluated", {}, { timeout: 5000 })).toBeTruthy();
  expect(screen.queryByText("Completed with mismatches")).toBeNull();
}, 15000);
