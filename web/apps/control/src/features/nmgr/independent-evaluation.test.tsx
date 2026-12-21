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

it("selects a live configuration and displays its report on the active Guardrail revision", async () => {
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
    if (params.get("target") === "empty") return Response.json({ error: { code: "evaluation_datasets_missing", message: "Publish a dataset." } }, { status: 422 });
    if (params.has("target")) return Response.json({ setup: { ...setup, endpoints: [
      { id: "main", provider: "f5", name: "Primary", isDefault: true },
      { id: "main", provider: "nemo guardrail", name: "Alternative", isDefault: false },
    ] }, history: [] });
    return Response.json({ configurations: [{ id: "empty", name: "Draft" }, option], history: start.mock.calls.length ? [row] : [] });
  }));
  const first = render(<IndependentEvaluation guardrail="banking" version={2} />);
  const select = await screen.findByRole("combobox", { name: "Evaluation configuration" });
  expect((select as HTMLSelectElement).value).toBe("");
  fireEvent.change(select, { target: { value: "empty" } });
  expect((await screen.findByRole("alert")).textContent).toContain("Publish a dataset");
  fireEvent.change(select, { target: { value: option.id } });
  const endpoint = await screen.findByRole("combobox", { name: "Default Guardrail endpoint" });
  expect((endpoint as HTMLSelectElement).selectedOptions[0]?.textContent).toContain("Primary");
  fireEvent.change(endpoint, { target: { value: JSON.stringify(["nemo guardrail", "main"]) } });
  fireEvent.click(screen.getByRole("button", { name: "Run evaluation" }));
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
  expect(start).toHaveBeenCalledWith("smoke", "7:1", "nemo guardrail", "main");
  expect(screen.getByText("Demo evaluation · Release suite · v6")).toBeTruthy();
  first.unmount();
  render(<IndependentEvaluation guardrail="banking" version={2} />);
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
  expect(start).toHaveBeenCalledTimes(1);
  expect(calls.every(u => u.searchParams.get("guardrail") === "banking" && u.searchParams.get("version") === "2")).toBe(true);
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
  expect(screen.queryByText("Completed")).toBeNull();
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
  expect(screen.queryByRole("button", { name: "Run evaluation" })).toBeNull();
  healthy = true;
  fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  const table = await screen.findByRole("table", { name: "Evaluation case results" });
  expect(within(table).getByRole("row", { name: /sample.*Fail.*safe.*unsafe/ })).toBeTruthy();
  expect(screen.getByText("Completed with mismatches")).toBeTruthy();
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
  fireEvent.click(await screen.findByRole("button", { name: "Run evaluation" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  first.unmount();
  render(<IndependentEvaluation guardrail="banking" version={1} demo />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry submission" }));
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toEqual(keys[0]);
});

it.each(["empty", "slow"])("runs without sending overrides when endpoint discovery is %s", async registry => {
  const starts: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost"), params = url.searchParams;
    if (init?.method === "POST") { starts.push(url); return Response.json({ run: completed }, { status: 202 }); }
    if (params.has("report")) return Response.json({ report });
    if (params.has("run")) return Response.json({ run: completed });
    if (params.has("includeEndpoints")) {
      if (registry === "slow") return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return Response.json({ setup: { ...setup, endpoint: null, endpoints: [] }, history: [] });
    }
    if (params.has("target")) return Response.json({ setup: { ...setup, endpoint: null, supportsEndpointSelection: true }, history: [] });
    return Response.json({ configurations: [{ id: "smoke", name: "Suite" }], history: [] });
  }));
  render(<IndependentEvaluation guardrail="banking" version={1} />);
  fireEvent.change(await screen.findByLabelText("Evaluation configuration"), { target: { value: "smoke" } });
  if (registry === "empty") await screen.findByLabelText("Default Guardrail endpoint");
  await screen.findByText("Dataset");
  const button = screen.getByRole("button", { name: "Run evaluation" }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  await screen.findByRole("table", { name: "Evaluation case results" });
  expect(starts).toHaveLength(1);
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
  fireEvent.change(await screen.findByLabelText("Evaluation configuration"), { target: { value: "smoke" } });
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
  expect((screen.getByLabelText("Case 1 input") as HTMLTextAreaElement).value).toBe("my password is 123");
  expect((screen.getByLabelText("Case 1 expected") as HTMLSelectElement).value).toBe("block");
  expect((screen.getByLabelText("Case 2 expected") as HTMLSelectElement).value).toBe("allow");
  fireEvent.change(screen.getByLabelText("Case 2 expected"), { target: { value: "block" } });
  fireEvent.click(screen.getByRole("button", { name: "Run evaluation" }));
  expect(await screen.findByRole("table", { name: "Evaluation case results" })).toBeTruthy();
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
