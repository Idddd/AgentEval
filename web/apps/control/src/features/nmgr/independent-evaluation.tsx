import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, CircleCheck, FlaskConical, LoaderCircle, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import "./independent-evaluation.css";

type Status = "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
type Configuration = { id: string; name: string; version?: number };
type HistoryRun = { id: string; status: Status; createdAt: string; target?: string; targetName?: string; targetVersion?: number;
  dataset?: { id: string; version: number; name: string; uploaded?: boolean } };
type Run = HistoryRun & { phase?: string; completed: number; total: number };
type Endpoint = { provider: string; id: string; name: string; isDefault: boolean };
const endpointKey = (provider: string, id: string) => JSON.stringify([provider, id]);
type Dataset = { id: string; name: string; version: number; uploaded?: boolean; cases?: number };
type Setup = { supportsEndpointSelection?: boolean; endpoints?: Endpoint[]; endpointError?: string; revision: string; target: string; endpoint: string | null; demo: boolean; datasets: Dataset[] };
type Report = {
  acceptance?: { recorded: boolean; reason?: string };
  status: Status; total: number; offset: number; nextOffset?: number | null; matched: number; mismatches: number; errors: number;
  rows: { id: string; status: "PASS" | "FAIL" | "ERROR"; httpStatus?: number; labels: { expected?: string; observed?: string }[] }[];
};
const rejectionMessages: Record<string, string> = {
  configuration_changed: "The configuration changed. Run a new evaluation for the current revision.",
  inconsistent_report: "The report is incomplete or inconsistent. Check the case results before retrying.",
  pending: "A Guardrail operation is in progress. Refresh the result after it finishes.",
  superseded: "A newer evaluation has already been recorded. Open the latest run.",
  role: "Only Tech can apply evaluation results.",
  status: "The Guardrail is no longer in a testable state.",
  run_conflict: "This run ID is already associated with different evidence.",
};
type Pending = { key: string; revision: string; target?: string; endpoint?: { provider: string; guardrail_id: string };
  dataset?: { id: string; name: string; version: number; uploaded?: boolean } };
type CaseRow = { input: string; expected: "allow" | "block"; phase: "input" | "output" };
const uploadChoice = "__upload__";
const datasetKey = (dataset: { id: string; version: number }) => `${dataset.id}@${dataset.version}`;
const maxUploadBytes = 1_000_000;
class EvaluationFailure extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message); }
}
const transient = new Set(["evaluation_unreachable", "evaluation_busy", "evaluation_report_pending", "evaluation_transport"]);
const displayDate = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : value;
const loadPending = (key: string): Pending | null => {
  try { const value = JSON.parse(sessionStorage.getItem(key) ?? "null"); return typeof value?.key === "string" && typeof value.revision === "string" ? value : null; }
  catch { return null; }
};

export function IndependentEvaluation({ guardrail, version, demo = false, roleHeader, connectionRevision, upstream, direction, onResult }: {
  guardrail: string; version: number; demo?: boolean; roleHeader?: string | undefined; connectionRevision?: string | undefined;
  upstream?: { host: string; local: boolean } | undefined;
  direction?: "request" | "response" | "both" | undefined;
  onResult?: (() => void | Promise<void>) | undefined;
}) {
  const path = demo ? "/api/guardrail-evaluation" : "/api/nmgr/guardrail-evaluation";
  const storageKey = `nmgr-independent:${path}:${connectionRevision ?? ""}:${guardrail}@${version}`;
  const request = useMemo(() => async <T,>(signal: AbortSignal, query: Record<string, string> = {}, pending?: Pending, body?: unknown): Promise<T> => {
    const params = new URLSearchParams({
      guardrail, version: String(version), ...query,
      ...(pending ? {
        revision: pending.revision,
        ...(pending.target && { target: pending.target }),
        ...pending.endpoint,
        ...(pending.dataset && { dataset_id: pending.dataset.id, dataset_version: String(pending.dataset.version) }),
      } : {}),
    });
    let response: Response;
    try {
      response = await fetch(`${path}?${params}`, {
        method: pending ? "POST" : "GET", cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(32_000)]),
        headers: {
          ...(demo || roleHeader ? { "X-Marketplace-Role": demo ? "IT Admin" : roleHeader! } : {}),
          ...(connectionRevision ? { "X-Marketplace-Connection": connectionRevision } : {}),
          ...(pending ? { "Idempotency-Key": pending.key } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new EvaluationFailure("Cannot reach the Marketplace evaluation API. Check your connection.", "evaluation_transport", 0);
    }
    const value = response.headers.get("content-type")?.includes("application/json") ? await response.json().catch(() => null) : null;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new EvaluationFailure("Marketplace did not return evaluation data. Check that the API is deployed and reachable.", "evaluation_transport", response.status);
    if (!response.ok) throw new EvaluationFailure(value.error?.message || `Evaluation request failed (HTTP ${response.status}).`, value.error?.code || "", response.status);
    return value as T;
  }, [path, guardrail, version, demo, roleHeader, connectionRevision]);

  const [configurations, setConfigurations] = useState<Configuration[] | null>(null);
  const [target, setTarget] = useState(() => loadPending(storageKey)?.target ?? "");
  const [endpointChoice, setEndpointChoice] = useState(() => {
    const endpoint = loadPending(storageKey)?.endpoint;
    return endpoint ? endpointKey(endpoint.provider, endpoint.guardrail_id) : "";
  });
  const [selectionError, setSelectionError] = useState("");
  const [mock, setMock] = useState(false);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [history, setHistory] = useState<HistoryRun[]>([]);
  const [runId, selectRun] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [pages, setPages] = useState([0]);
  const offset = pages[pages.length - 1]!;
  const [refreshSetup, reloadSetup] = useState(0);
  const [refreshRun, reloadRun] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [trackError, setTrackError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [pollPaused, setPollPaused] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reportLoading, setReportLoading] = useState(false);
  const [pending, setPending] = useState<Pending | null>(() => loadPending(storageKey));
  const [datasetChoice, setDatasetChoice] = useState("");
  const [caseRows, setCaseRows] = useState<CaseRow[]>([]);
  const [customName, setCustomName] = useState("");
  const [datasetError, setDatasetError] = useState("");
  const [uploadKey, setUploadKey] = useState(() => crypto.randomUUID());
  const sending = useRef<AbortController | null>(null);
  const onResultRef = useRef(onResult);
  useEffect(() => { onResultRef.current = onResult; }, [onResult]);
  useEffect(() => () => { sending.current?.abort(); }, []);
  const remember = (value: Pending | null) => {
    setPending(value);
    try { if (value) sessionStorage.setItem(storageKey, JSON.stringify(value)); else sessionStorage.removeItem(storageKey); } catch {}
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoadError("");
    void request<{ source?: "mock"; configurations?: Configuration[]; setup?: Setup; history: HistoryRun[] }>(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setMock(value.source === "mock");
      setConfigurations(value.configurations ?? null);
      if (!value.configurations) setSetup(value.setup ?? null);
      setHistory(value.history);
      selectRun(previous => previous || value.history[0]?.id || "");
    }).catch(error => { if (!controller.signal.aborted) setLoadError(error.message); });
    return () => controller.abort();
  }, [request, refreshSetup]);

  useEffect(() => {
    if (!configurations || !target) return;
    const controller = new AbortController();
    setSelectionError("");
    setSetup(null);
    void request<{ setup: Setup }>(controller.signal, { target }).then(async ({ setup: initial }) => {
      if (controller.signal.aborted) return;
      setSetup(initial);
      if (!initial.supportsEndpointSelection) return;
      // Run is available as soon as the suite loads, even if its optional registry is slow.
      try {
        const { setup: options } = await request<{ setup: Setup }>(controller.signal, { target, includeEndpoints: "true" });
        if (!controller.signal.aborted) setSetup(options);
      } catch (error) {
        if (!controller.signal.aborted) setSetup({ ...initial, endpointError: (error as Error).message });
      }
    }).catch(error => { if (!controller.signal.aborted) setSelectionError(error.message); });
    return () => controller.abort();
  }, [request, configurations, target]);

  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    let delay: number | undefined;
    let errors = 0;
    setTrackError("");
    setPollPaused(false);
    const poll = async () => {
      try {
        const value = await request<{ run: Run }>(controller.signal, { run: runId });
        if (controller.signal.aborted) return;
        setRun(value.run);
        setHistory(list => [value.run, ...list.filter(entry => entry.id !== value.run.id)].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 12));
        if (value.run.status === "RUNNING") {
          errors = 0;
          setTrackError("");
          delay = window.setTimeout(poll, 1800);
          return;
        }
        setReportLoading(true);
        const result = await request<{ report: Report }>(controller.signal, { run: runId, report: "true", offset: String(offset) });
        if (controller.signal.aborted) return;
        if (result.report.status === "RUNNING") throw new EvaluationFailure("The report is still being prepared.", "evaluation_report_pending", 404);
        setReport(result.report);
        setTrackError("");
        setReportLoading(false);
        if (onResultRef.current) void onResultRef.current();
      } catch (error) {
        if (controller.signal.aborted) return;
        const failure = error as EvaluationFailure;
        if ((transient.has(failure.code) || failure.status >= 500 && failure.code !== "evaluation_credentials") && errors < 4) {
          errors++;
          if (failure.code !== "evaluation_report_pending") setTrackError(`${failure.message} Retrying automatically…`);
          delay = window.setTimeout(poll, Math.min(8000, 1500 * 2 ** (errors - 1)));
          return;
        }
        setPollPaused(true);
        setTrackError(failure.message);
        setReportLoading(false);
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(delay); };
  }, [request, runId, offset, refreshRun]);

  const selectedRun = run?.id === runId ? run : null;
  function chooseRun(next: string) {
    if (next === runId) return;
    setReport(null); setReportLoading(false); setPages([0]); setTrackError(""); selectRun(next);
  }
  const selectedEndpoint = setup?.endpoints?.find(option => endpointChoice ? endpointKey(option.provider, option.id) === endpointChoice : option.isDefault);
  const uploadSelected = !!setup && (datasetChoice === uploadChoice || (!datasetChoice && setup.datasets.length === 0));
  const selectedDataset = setup && !uploadSelected
    ? setup.datasets.find(dataset => datasetKey(dataset) === datasetChoice) ?? setup.datasets[0]
    : undefined;
  const effectiveDirection = direction ?? "request";
  const defaultPhase: CaseRow["phase"] = effectiveDirection === "response" ? "output" : "input";
  const datasetValidation = uploadSelected
    ? !caseRows.length ? "Upload a JSON array or add at least one case."
      : caseRows.length > 500 ? "Keep at most 500 cases."
      : caseRows.some(row => !row.input.trim()) ? "Every case needs an input."
      : caseRows.some(row => row.input.length > 8000) ? "Each input must be at most 8000 characters."
      : ""
    : "";
  function changeCases(next: CaseRow[]) {
    setCaseRows(next);
    setDatasetError("");
    setUploadKey(crypto.randomUUID());
  }
  function addCaseRow() {
    changeCases([...caseRows, { input: "", expected: "block", phase: defaultPhase }]);
  }
  function editCase(index: number, patch: Partial<CaseRow>) {
    changeCases(caseRows.map((row, current) => current === index ? { ...row, ...patch } : row));
  }
  function removeCase(index: number) {
    changeCases(caseRows.filter((_, current) => current !== index));
  }
  async function loadCaseFile(file: File) {
    setDatasetError("");
    try {
      if (file.size > maxUploadBytes) throw new Error("Maximum dataset size is 1 MB.");
      let parsed: unknown;
      try { parsed = JSON.parse(await file.text()); }
      catch { throw new Error("Enter a valid JSON array of cases."); }
      if (!Array.isArray(parsed) || !parsed.length) throw new Error("Use a non-empty array of objects with input and expected.");
      if (parsed.length > 500) throw new Error("Keep at most 500 cases.");
      const rows: CaseRow[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Each case must be an object with input and expected.");
        const value = item as Record<string, unknown>;
        if (typeof value.input !== "string" || !value.input.trim()) throw new Error("Every case needs a non-empty input.");
        if (value.input.length > 8000) throw new Error("Each input must be at most 8000 characters.");
        if (value.expected !== "allow" && value.expected !== "block") throw new Error("Each case needs expected allow or block.");
        if (value.phase !== undefined && value.phase !== "input" && value.phase !== "output") throw new Error("Each phase must be input or output.");
        rows.push({
          input: value.input, expected: value.expected,
          phase: effectiveDirection === "both" ? (value.phase === "output" ? "output" : "input") : defaultPhase,
        });
      }
      setDatasetChoice(uploadChoice);
      setCaseRows(rows);
      setCustomName(`Uploaded: ${file.name}`.slice(0, 160));
      setUploadKey(crypto.randomUUID());
    } catch (error) {
      setDatasetError(error instanceof Error ? error.message : "The dataset could not be read.");
    }
  }
  async function submit() {
    if (!setup || sending.current || loadError || (configurations && setup.target !== target)) return;
    if (pending && pending.revision !== setup.revision) {
      setSubmitError("The configuration changed after the last submission. Check Recent runs before starting a new evaluation.");
      return;
    }
    if (!pending && uploadSelected && datasetValidation) {
      setSubmitError(datasetValidation);
      return;
    }
    if (!pending && !uploadSelected && !selectedDataset) {
      setSubmitError("Select a dataset.");
      return;
    }
    const controller = new AbortController();
    sending.current = controller;
    setSubmitting(true);
    setSubmitError("");
    try {
      let attempt = pending;
      if (!attempt) {
        const endpoint = selectedEndpoint && !selectedEndpoint.isDefault
          ? { endpoint: { provider: selectedEndpoint.provider, guardrail_id: selectedEndpoint.id } } : {};
        if (uploadSelected) {
          const uploaded = await request<{ dataset: Dataset }>(
            controller.signal, { target, action: "dataset" },
            { key: uploadKey, revision: setup.revision },
            { name: (customName.trim() || "Uploaded JSON cases").slice(0, 160),
              cases: caseRows.map(row => ({ input: row.input, expected: row.expected, phase: row.phase })) },
          );
          if (!uploaded.dataset?.id || !uploaded.dataset.version) {
            throw new EvaluationFailure("Evaluate did not return the uploaded dataset reference.", "evaluation_response_invalid", 502);
          }
          const uploadedDataset = uploaded.dataset;
          setSetup(previous => previous && !previous.datasets.some(dataset => datasetKey(dataset) === datasetKey(uploadedDataset))
            ? { ...previous, datasets: [...previous.datasets, uploadedDataset] } : previous);
          setDatasetChoice(datasetKey(uploadedDataset));
          attempt = {
            key: uploadKey, revision: setup.revision, ...(configurations && { target }), ...endpoint,
            dataset: { id: uploadedDataset.id, name: uploadedDataset.name, version: uploadedDataset.version, uploaded: true },
          };
        } else if (selectedDataset) {
          attempt = {
            key: crypto.randomUUID(), revision: setup.revision, ...(configurations && { target }), ...endpoint,
            dataset: { id: selectedDataset.id, name: selectedDataset.name, version: selectedDataset.version,
              ...(selectedDataset.uploaded && { uploaded: true }) },
          };
        } else {
          throw new EvaluationFailure("Select a dataset.", "evaluation_request_invalid", 422);
        }
        remember(attempt);
      }
      const value = await request<{ run: Run }>(controller.signal, {}, attempt);
      if (controller.signal.aborted) return;
      remember(null);
      chooseRun(value.run.id);
      setRun(value.run);
      setHistory(list => [value.run, ...list.filter(entry => entry.id !== value.run.id)].slice(0, 12));
      reloadRun(i => i + 1);
    } catch (error) {
      if (controller.signal.aborted) return;
      const failure = error as EvaluationFailure;
      if (!pending && failure.status > 0 && failure.status < 500 && failure.status !== 409 && failure.code !== "evaluation_transport") remember(null);
      setSubmitError(failure.message);
    } finally {
      if (!controller.signal.aborted) { sending.current = null; setSubmitting(false); }
    }
  }
  const running = selectedRun?.status === "RUNNING";
  const progress = selectedRun ? Math.min(selectedRun.completed, selectedRun.total) : 0;
  const phase = selectedRun?.phase?.toUpperCase();
  const rejected = report?.acceptance?.recorded === false;
  const nextPage = report && report.offset === offset && report.nextOffset != null &&
    report.nextOffset === offset + report.rows.length && report.nextOffset > offset && report.nextOffset < report.total
    ? report.nextOffset : null;
  const reason = report?.acceptance?.reason ?? "";
  const successful = selectedRun?.status === "COMPLETED" && report?.status === "COMPLETED" &&
    report.total > 0 && report.matched === report.total && !report.errors && !report.mismatches && !rejected && !trackError;
  const status = !selectedRun ? "Checking run" : running ? demo && phase === "QUEUED" ? "Queued" : phase === "FINALIZING" || phase === "SCORING" ? "Finalizing" : "Running"
    : rejected ? "Report not applied"
    : selectedRun.status === "COMPLETED" ? report && report.errors > 0 ? "Completed with errors" : report && report.mismatches > 0 ? "Completed with mismatches" : "Completed" : selectedRun.status === "FAILED" ? "Run failed" : "Cancelled";
  const formatLabels = (row: Report["rows"][number], field: "expected" | "observed") =>
    row.labels.map(label => label[field] ?? "—").join(" / ") || "—";

  return <section className="nm-independent" aria-label="Independent evaluation">
    <div className="nm-ie-heading">
      <div><h3>Guardrail evaluation</h3><p>{mock ? configurations ? "Live configurations and datasets · Simulated execution and reports" : "Evaluate URL is not configured. This run uses mock results." : `Guardrail version ${version}`}{upstream && <> · Evaluate <code>{upstream.host}</code></>}</p></div>
      {mock ? <span className="nm-ie-demo">Mock evaluation</span> : <span className="nm-ie-demo">{upstream?.local ? "Local/Mock" : "Live"}</span>}
      {demo && <span className="nm-ie-demo">Local demo endpoint</span>}
    </div>
    {configurations && <div className="nm-ie-controls"><label>Evaluation configuration
      <select value={target} disabled={submitting || !!pending} onChange={event => {
        setTarget(event.target.value); setEndpointChoice(""); setSetup(null); setSelectionError(""); setSubmitError(""); chooseRun("");
        setDatasetChoice(""); setCaseRows([]); setCustomName(""); setDatasetError(""); setUploadKey(crypto.randomUUID());
      }}>
        <option value="" disabled>{configurations.length ? "Select an evaluation" : "No evaluation configurations available"}</option>
        {configurations.map(config => <option key={config.id} value={config.id}>{config.name}{config.version != null ? ` · v${config.version}` : ""}</option>)}
      </select>
    </label></div>}
    {configurations && !setup && <div className="nm-ie-controls"><Button disabled>Run evaluation</Button></div>}
    {selectionError && <div role="alert" className="nm-ie-error">{selectionError} <Button variant="outline" size="sm" onClick={() => reloadSetup(i => i + 1)}>Retry</Button></div>}
    {loadError ? <div className="nm-ie-error" role="alert">{loadError} <Button variant="outline" size="sm" onClick={() => reloadSetup(i => i + 1)}>Retry connection</Button></div>
      : !setup ? (!selectionError && (!configurations || target) && <p role="status">Loading evaluation configuration…</p>) : <>
        <div className="nm-ie-meta">
          <div className="nm-ie-dataset-field"><span>Dataset</span>
            <select aria-label="Dataset" disabled={submitting || !!pending}
              value={uploadSelected ? uploadChoice : selectedDataset ? datasetKey(selectedDataset) : ""}
              onChange={event => { setDatasetChoice(event.target.value); setSubmitError(""); setDatasetError(""); chooseRun(""); }}>
              {setup.datasets.length === 0 && <option value={uploadChoice}>Upload JSON…</option>}
              {setup.datasets.map(dataset => <option key={datasetKey(dataset)} value={datasetKey(dataset)}>
                {dataset.name} · v{dataset.version}{dataset.uploaded ? " · Uploaded" : ""}
              </option>)}
              {setup.datasets.length > 0 && <option value={uploadChoice}>Upload JSON…</option>}
            </select>
          </div>
          {setup.endpoints === undefined && <div><span>Endpoint</span><strong>{setup.endpoint ?? "—"}</strong></div>}
        </div>
        {uploadSelected && <div className="nm-ie-upload">
          <div className="nm-ie-upload-actions">
            <label className="nm-ie-file-button">
              <span>Choose file</span>
              <input className="nm-ie-file-input" type="file" accept=".json,application/json" aria-label="Upload JSON" disabled={submitting || !!pending}
                onChange={event => {
                  const file = event.target.files?.[0];
                  if (file) void loadCaseFile(file);
                  event.currentTarget.value = "";
                }} />
            </label>
            <span className="nm-ie-upload-name">{customName || "No file selected"}</span>
            <Button type="button" variant="outline" size="sm" disabled={submitting || !!pending} onClick={addCaseRow}>Add case</Button>
          </div>
          <p className="nm-ie-hint">Upload a JSON array of cases with input and expected (allow/block){effectiveDirection === "both" ? " and phase (input/output)" : ""}. Max 1 MB and 500 cases.</p>
          {datasetError && <p className="nm-ie-error" role="alert">{datasetError}</p>}
          {caseRows.length > 0 && <div className="nm-ie-table-wrap">
            <table aria-label="Uploaded dataset cases" className="nm-ie-upload-table">
              <colgroup>
                <col className="nm-ie-col-index" />
                <col />
                <col className="nm-ie-col-expected" />
                {effectiveDirection === "both" && <col className="nm-ie-col-direction" />}
                <col className="nm-ie-col-action" />
              </colgroup>
              <thead><tr><th>#</th><th>Input</th><th>Expected</th>{effectiveDirection === "both" && <th>Direction</th>}<th> </th></tr></thead>
              <tbody>{caseRows.map((row, index) => <tr key={index}>
                <td>{index + 1}</td>
                <td><textarea aria-label={`Case ${index + 1} input`} value={row.input} disabled={submitting || !!pending}
                  onChange={event => editCase(index, { input: event.target.value })} /></td>
                <td><select aria-label={`Case ${index + 1} expected`} value={row.expected} disabled={submitting || !!pending}
                  onChange={event => editCase(index, { expected: event.target.value as CaseRow["expected"] })}>
                  <option value="allow">Allow</option><option value="block">Block</option>
                </select></td>
                {effectiveDirection === "both" && <td><select aria-label={`Case ${index + 1} direction`} value={row.phase} disabled={submitting || !!pending}
                  onChange={event => editCase(index, { phase: event.target.value as CaseRow["phase"] })}>
                  <option value="input">Input</option><option value="output">Output</option>
                </select></td>}
                <td><Button type="button" variant="ghost" size="sm" disabled={submitting || !!pending} onClick={() => removeCase(index)}>Remove</Button></td>
              </tr>)}</tbody>
            </table>
          </div>}
          {datasetValidation && <p className="nm-ie-hint">{datasetValidation}</p>}
        </div>}
        {setup.endpointError && <div role="alert" className="nm-ie-error">{setup.endpointError} <Button variant="outline" size="sm" onClick={() => reloadSetup(i => i + 1)}>Retry endpoint list</Button></div>}
        {setup.endpoints && <div className="nm-ie-controls"><label>Default Guardrail endpoint
          <select aria-label="Default Guardrail endpoint" disabled={submitting || !!pending}
            value={selectedEndpoint ? endpointKey(selectedEndpoint.provider, selectedEndpoint.id) : ""}
            onChange={event => { setEndpointChoice(event.target.value); setSubmitError(""); chooseRun(""); }}>
            <option value="">Use evaluation settings</option>
            {setup.endpoints.map(option => <option key={endpointKey(option.provider, option.id)} value={endpointKey(option.provider, option.id)}>
              {option.name} · {option.provider}{option.isDefault ? " (default)" : ""}
            </option>)}
          </select>
        </label></div>}
        <div className="nm-ie-controls">
          <Button disabled={submitting || (!pending && running) || (!pending && uploadSelected && !!datasetValidation) || (!!pending && pending.revision !== setup.revision)} onClick={() => void submit()}>
            {submitting ? <LoaderCircle aria-hidden className="nm-ie-spin" size={16} /> : <FlaskConical aria-hidden size={16} />}
            {submitting ? "Submitting…" : pending ? "Retry submission" : "Run evaluation"}
          </Button>
        </div>
      </>}
    {mock && configurations && <p className="nm-ie-foot">Reports use synthetic cases (10 by default). No scanner runs. JSON uploads still go to Evaluate.</p>}
    {history.length > 0 && <div className="nm-ie-controls"><label>Recent runs<select aria-label="Recent runs" value={runId} disabled={submitting} onChange={event => chooseRun(event.target.value)}>
      <option value="">Select a run</option>
      {history.map(entry => <option key={entry.id} value={entry.id}>{entry.targetName && `${entry.targetName} · `}{displayDate(entry.createdAt)} · {entry.status.toLowerCase()} · {entry.id.slice(-6)}</option>)}
    </select></label></div>}
    {pending && !submitting && <div className="nm-ie-note">The last submission was not confirmed. {pending.revision === setup?.revision ? "Retrying uses the same request and does not create a duplicate." : "The suite changed since that submission; check Recent runs before continuing."}
          <div className="nm-ie-controls"><Button variant="outline" size="sm" onClick={() => reloadSetup(i => i + 1)}>Refresh recent runs</Button>
          <Button variant="ghost" size="sm" onClick={() => { remember(null); setSubmitError(""); }}>Dismiss retry</Button></div>
        </div>}
    {submitError && <p className="nm-ie-error" role="alert">{submitError}</p>}
    {runId && !submitting && <div className="nm-ie-result">
      {selectedRun?.target && <p>Demo evaluation · {selectedRun.targetName && selectedRun.targetName !== selectedRun.target ? selectedRun.targetName : configurations?.find(config => config.id === selectedRun.target)?.name ?? selectedRun.target} · v{selectedRun.targetVersion}</p>}
      <div className="nm-ie-run">
        <div role="status" aria-live="polite"><strong>
          {running || !selectedRun || reportLoading ? <LoaderCircle className="nm-ie-spin" size={18} aria-hidden /> : successful ? <CircleCheck size={18} aria-hidden /> : <CircleAlert size={18} aria-hidden />}
          {status}</strong>
          {selectedRun && <span>{progress}/{selectedRun.total} cases processed</span>}
        </div>
        {selectedRun && <small title={selectedRun.id}>Run {selectedRun.id}</small>}
      </div>
      {running && <progress aria-label="Evaluation progress" max={selectedRun.total || 1} {...(selectedRun.total ? { value: progress } : {})} />}
      {selectedRun?.status === "FAILED" && <p className="nm-ie-error">The evaluation runner failed. Check the evaluation backend logs using the run ID above.</p>}
      {reportLoading && <p role="status">Preparing the report…</p>}
      {trackError && <div className="nm-ie-error" role={pollPaused ? "alert" : "status"}>{trackError} {pollPaused && <Button variant="outline" size="sm" onClick={() => reloadRun(i => i + 1)}><RotateCw size={14} aria-hidden /> Refresh result</Button>}</div>}
      {report && <>
        {rejected && <div role="alert" className="nm-ie-error">
          {rejectionMessages[reason] ?? "This report did not update the Guardrail. Check its current revision and status."}
          {!trackError && (reason === "pending" || reason === "inconsistent_report") &&
            <Button variant="outline" size="sm" disabled={reportLoading} onClick={() => reloadRun(i => i + 1)}>Refresh result</Button>}
        </div>}
        <div className="nm-ie-totals">
          <div className="nm-ie-rate"><strong>{report.total ? Math.round(100 * report.matched / report.total) + "%" : "—"}</strong><span>Match rate</span></div>
          <div className="nm-ie-pass"><strong>{report.matched}</strong><span>Matched</span></div>
          <div className={report.mismatches ? "nm-ie-fail" : ""}><strong>{report.mismatches}</strong><span>Mismatched</span></div>
          <div className={report.errors ? "nm-ie-fail" : ""}><strong>{report.errors}</strong><span>Errors</span></div>
        </div>
        <div className="nm-ie-table-wrap">
          <table aria-label="Evaluation case results"><thead><tr><th>Case</th><th>Result</th><th>Expected</th><th>Observed</th></tr></thead>
          <tbody>{report.rows.map((row, index) => <tr key={`${row.id}-${index}`}>
              <td>{row.id}</td><td><span className={`nm-ie-case ${row.status === "PASS" ? "nm-ie-pass" : "nm-ie-fail"}`}>{row.status === "PASS" ? "✓ Passed" : row.status === "FAIL" ? "✕ Failed" : `! Error${row.httpStatus ? ` · HTTP ${row.httpStatus}` : ""}`}</span></td>
            <td>{formatLabels(row, "expected")}</td><td>{formatLabels(row, "observed")}</td>
          </tr>)}</tbody></table>
        </div>
        {(pages.length > 1 || report.nextOffset != null) && <div className="nm-ie-controls">
          <small>{report.rows.length ? report.offset + 1 : report.offset}–{report.offset + report.rows.length} of {report.total}</small>
          <Button variant="outline" size="sm" disabled={reportLoading || pages.length < 2} onClick={() => { setReportLoading(true); setPages(list => list.slice(0, -1)); }}>Previous</Button>
          <Button variant="outline" size="sm" disabled={reportLoading || nextPage === null} onClick={() => { if (nextPage !== null) { setReportLoading(true); setPages(list => [...list, nextPage]); } }}>Next</Button>
        </div>}
      </>}
    </div>}
    <p className="nm-ie-foot">{demo ? "Synthetic test data and a mock endpoint; not a production assessment." : mock ? "Mock results do not change Marketplace sign-off status." : "A completed evaluation updates this Guardrail revision's assessment evidence."}</p>
  </section>;
}
