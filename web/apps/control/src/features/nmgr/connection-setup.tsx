import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ConnectionField } from "./connection-field";
import { ConnectionValueStatus } from "./connection-value-status";
import { BrowserOriginsSettings } from "./browser-origins-settings";
import type { ConnectionValues } from "./connection-values";
import { runtimeRequest } from "@/lib/runtime-request";
import { downloadJson } from "@/lib/file-download";
import "./connection-setup.css";

type Field =
  | "nemoUrl"
  | "nemoToken"
  | "databaseUrl"
  | "workspaceId"
  | "caPem"
  | "f5Url"
  | "f5Token"
  | "f5AdminIds"
  | "evaluationUrl";
type Option = "databaseTls" | "caMode" | "f5Mode" | "nemoTls" | "f5Tls" | "evaluationTls";
type Probe = "nemoUrl" | "nemoToken" | "databaseUrl" | "f5Url" | "f5Token" | "evaluationUrl";
const probeFields: Record<Probe, Array<Field | Option>> = {
  nemoUrl: ["nemoUrl", "nemoTls", "caMode", "caPem"],
  nemoToken: ["nemoUrl", "nemoToken", "nemoTls", "caMode", "caPem"],
  databaseUrl: ["databaseUrl", "databaseTls", "caMode", "caPem"],
  f5Url: ["f5Url", "f5Tls", "f5Mode", "caMode", "caPem"],
  f5Token: ["f5Url", "f5Token", "f5Tls", "f5Mode", "caMode", "caPem"],
  evaluationUrl: ["evaluationUrl", "evaluationTls", "caMode", "caPem"],
};
type EvaluationLog = {
  time: string; action: "test" | "save" | "restore" | "start"; status: number; durationMs: number; requestId: string; code?: string;
  stage?: keyof typeof evaluationStages; message?: string; upstreamStatus?: number; contentType?: string; networkCode?: string;
};
const evaluationActions = { test: "Test connection", save: "Save connection", restore: "Use deployment URL", start: "Start evaluation" };
const evaluationStages = {
  configuration: "Configuration", destination: "Blocked before request", network: "Network or TLS",
  upstream: "Upstream HTTP", response: "Response validation", completed: "Completed",
};
type Status = {
  values?: ConnectionValues;
  saved?: boolean;
  configured?: Partial<Record<Field, boolean>>;
  connectionRevision?: string;
  manualConfiguration?: boolean;
  persistence?: string;
  advanced?: Partial<Record<Option, string>> & { evaluationExecutionMode?: "real" | "mock" };
  evaluationLogs?: EvaluationLog[];
  evaluationPolicy?: { manualSetup?: boolean; deploymentUrl: "missing" | "invalid" | "configured"; approvedAlternates: number; invalidAlternates: number; tokenPinned: boolean };
};
const fields: Array<{ key: Field; label: string; hint: string }> = [
  {
    key: "nemoUrl",
    label: "NeMo URL",
    hint: "End with /api/v1. Re-enter token if changed.",
  },
  {
    key: "nemoToken",
    label: "NeMo Token",
    hint: "Business API token without Bearer.",
  },
  {
    key: "databaseUrl",
    label: "Database URL",
    hint: "PostgreSQL or MariaDB URL with credentials.",
  },
  {
    key: "workspaceId",
    label: "Workspace ID",
    hint: "Default: uat. Use 1–24 lowercase letters, numbers or hyphens.",
  },
  {
    key: "caPem",
    label: "Trusted CA certificate",
    hint: "PEM bundle for TLS verification.",
  },
  {
    key: "f5Url",
    label: "F5 URL",
    hint: "HTTPS F5 URL (origin is enough; /backend/v1 is added automatically). Re-enter token if changed.",
  },
  {
    key: "f5Token",
    label: "F5 Token",
    hint: "API token without Bearer.",
  },
  {
    key: "f5AdminIds",
    label: "F5 project admin IDs",
    hint: "Comma-separated IDs if required to create projects.",
  },
  {
    key: "evaluationUrl",
    label: "Evaluate URL",
    hint: "Approved service URL or /api/v1/evaluations.",
  },
];
const emptyValues: Record<Field, string> = {
  nemoUrl: "",
  nemoToken: "",
  databaseUrl: "",
  workspaceId: "",
  caPem: "",
  f5Url: "",
  f5Token: "",
  f5AdminIds: "",
  evaluationUrl: "",
};
const emptyOptions: Record<Option, string> = {
  nemoTls: "",
  evaluationTls: "",
  f5Tls: "",
  databaseTls: "",
  caMode: "",
  f5Mode: "",
};

export function ConnectionSetup({
  initialError = "",
  onConnected,
  onRetry,
  onCancel,
  retryLabel = "Retry",
}: {
  initialError?: string;
  onConnected: () => void;
  onRetry: () => void;
  onCancel?: () => void;
  retryLabel?: string;
}) {
  const [status, setStatus] = useState<Status | null>(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const [testing, setTesting] = useState<Probe | null>(null);
  const [savingEvaluation, setSavingEvaluation] = useState<"save" | "restore" | "mode" | null>(null);
  const [modeChoice, setModeChoice] = useState<"real" | "mock" | null>(null);
  const activeMode = status?.advanced?.evaluationExecutionMode ?? "real";
  const [backupAction, setBackupAction] = useState<"export" | "import" | null>(null);
  const [backupNotice, setBackupNotice] = useState("");
  const backupInput = useRef<HTMLInputElement>(null);
  const [results, setResults] = useState<Partial<Record<Probe, { ok: boolean; message: string }>>>({});
  const [values, setValues] = useState(emptyValues),
    [options, setOptions] = useState(emptyOptions);
  const working = busy || !!testing || !!savingEvaluation || !!backupAction;
  useEffect(() => {
    let active = true;
    runtimeRequest<Status>("/api/nmgr/connection", { cache: "no-store" })
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((e) => {
        if (active && !initialError) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  async function apply(remove = false) {
    if (working) return;
    setBusy(true);
    setError("");
    try {
      await runtimeRequest<Status>("/api/nmgr/connection", {
        method: remove ? "DELETE" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(status?.connectionRevision
            ? { "X-Marketplace-Connection": status.connectionRevision }
            : {}),
        },
        ...(!remove
          ? {
              body: JSON.stringify(
                Object.fromEntries(
                  Object.entries({ ...values, ...options }).filter(
                    ([key, value]) => key !== "evaluationUrl" && !!value.trim(),
                  ),
                ),
              ),
            }
          : {}),
      });
      setValues(emptyValues);
      setOptions(emptyOptions);
      onConnected();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Connection could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function refreshStatus() {
    setLoading(true);
    setResults({});
    try {
      setStatus(await runtimeRequest<Status>("/api/nmgr/connection", { cache: "no-store" }));
      setError("");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not read configuration status."); }
    finally { setLoading(false); }
  }
  async function test(target: Probe) {
    if (working) return;
    setTesting(target);
    setResults(current => ({ ...current, [target]: undefined }));
    try {
      const entered = { ...values, ...options };
      const result = await runtimeRequest<{ message: string; durationMs: number }>("/api/nmgr/connection/test", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(status?.connectionRevision ? { "X-Marketplace-Connection": status.connectionRevision } : {}) },
        body: JSON.stringify({ target, settings: Object.fromEntries(probeFields[target].filter(key => entered[key].trim()).map(key => [key, entered[key]])) }),
      });
      setResults(current => ({ ...current, [target]: { ok: true, message: `${result.message} (${result.durationMs} ms)` } }));
    } catch (error) {
      setResults(current => ({ ...current, [target]: { ok: false, message: error instanceof Error ? error.message : "Connection test failed." } }));
    } finally {
      if (target === "evaluationUrl") {
        // Keep the test result even if refreshing the optional log fails.
        try {
          const next = await runtimeRequest<Status>("/api/nmgr/connection", { cache: "no-store" });
          setStatus(next);
        } catch { /* The preceding result is still valid. */ }
      }
      setTesting(null);
    }
  }
  async function updateEvaluation(action: "save" | "restore" | "mode" = "save") {
    const restore = action === "restore";
    if (working || (action === "save" && !values.evaluationUrl.trim())) return;
    setSavingEvaluation(action);
    setResults(current => {
      const next = { ...current };
      delete next.evaluationUrl;
      return next;
    });
    try {
      const updated = await runtimeRequest<Status>("/api/nmgr/connection/evaluation", {
        method: restore ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json", ...(status?.connectionRevision ? { "X-Marketplace-Connection": status.connectionRevision } : {}) },
        ...(!restore ? { body: JSON.stringify(action === "mode" ? { evaluationExecutionMode: modeChoice } :
          { evaluationUrl: values.evaluationUrl.trim(), ...(options.evaluationTls && { evaluationTls: options.evaluationTls }) }) } : {}),
      });
      setStatus(previous => ({ ...previous, ...updated }));
      if (action === "mode") {
        setModeChoice(null);
        setResults(current => ({ ...current, evaluationUrl: { ok: true, message: modeChoice === "mock" ? "Mock execution enabled. Configurations and datasets stay live." : "Live execution enabled." } }));
        return;
      }
      setValues(current => ({ ...current, evaluationUrl: "" }));
      setOptions(current => ({ ...current, evaluationTls: "" }));
      setResults(current => ({ ...current, evaluationUrl: { ok: true, message: restore ? (status?.evaluationPolicy?.manualSetup ? "Saved Evaluate URL cleared." : "Saved fallback cleared. See the deployment URL below.") : "Evaluate URL verified and saved. It is now active for this workspace." } }));
    } catch (error) {
      setResults(current => ({ ...current, evaluationUrl: { ok: false, message: error instanceof Error ? error.message : "Evaluate settings could not be updated." } }));
    } finally {
      try { setStatus(await runtimeRequest<Status>("/api/nmgr/connection", { cache: "no-store" })); }
      catch { /* Retain the response from the update. */ }
      setSavingEvaluation(null);
    }
  }
  async function transferBackup(action: "export" | "import", file?: File) {
    if (working || (action === "import" && !file)) return;
    setBackupAction(action);
    setBackupNotice("");
    setError("");
    try {
      if (file && file.size > 165_000) throw new Error("The connection backup JSON exceeds the size limit.");
      const body = file ? await file.text() : undefined;
      const result = await runtimeRequest("/api/nmgr/connection/backup", {
        method: file ? "POST" : "GET",
        cache: "no-store",
        headers: {
          ...(file ? { "Content-Type": "application/json" } : {}),
          ...(status?.connectionRevision ? { "X-Marketplace-Connection": status.connectionRevision } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      if (file) {
        setValues(emptyValues);
        setOptions(emptyOptions);
        onConnected();
      } else {
        downloadJson(result, "marketplace-connection-backup.json");
        setBackupNotice("Saved connection settings exported.");
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not import or export the connection backup.");
    } finally {
      setBackupAction(null);
    }
  }
  const disabled = working || loading || status?.manualConfiguration === false;
  const evaluationOverride = status?.values?.evaluationUrl;
  const field = (key: Field) => {
    const definition = fields.find((item) => item.key === key)!;
    const probe = key in probeFields ? key as Probe : undefined;
    const result = probe && results[probe];
    return (
      <ConnectionField
        key={key}
        field={key}
        label={definition.label}
        hint={key === "evaluationUrl" && status?.evaluationPolicy?.manualSetup
          ? "HTTPS host or API base on port 443."
          : definition.hint}
        value={values[key]}
        configured={status?.configured?.[key]}
        disabled={disabled}
        loading={loading}
        multiline={key === "caPem"}
        action={probe && (
          <Button type="button" variant="outline" size="sm" aria-label={`Test ${definition.label}`} disabled={disabled} onClick={() => void test(probe)}>
            {testing === probe ? "Testing…" : "Test"}
          </Button>
        )}
        onChange={(value) => {
          setValues((current) => ({ ...current, [key]: value }));
          setResults({});
        }}
      >
        <ConnectionValueStatus value={status?.values?.[key]} />
        {key === "databaseUrl" && <ConnectionValueStatus value={status?.values?.databasePassword} />}
        {result && <pre role={result.ok ? "status" : "alert"} className={`nm-connection-result ${result.ok ? "is-success" : "is-error"}`}>
          {result.message}
        </pre>}
      </ConnectionField>
    );
  };
  const choice = (
    key: Option,
    label: string,
    choices: Array<[string, string]>,
  ) => (
    <details className="nm-connection-option">
      <summary>{label}</summary>
      <select
        aria-label={label}
        value={options[key]}
        disabled={disabled}
        onChange={(event) => {
          setOptions((current) => ({ ...current, [key]: event.target.value }));
          setResults({});
        }}
      >
        <option value="">
          Keep current ({status?.advanced?.[key] ?? "deployment default"})
        </option>
        {choices.map(([value, name]) => (
          <option key={value} value={value}>
            {name}
          </option>
        ))}
      </select>
    </details>
  );
  const tlsChoices: Array<[string, string]> = [
    ["skip", "Skip verification (demo default)"],
    ["verify", "Verify certificate"],
  ];
  const caMode = options.caMode || status?.advanced?.caMode;
  const f5Mode = options.f5Mode || status?.advanced?.f5Mode;
  return (
    <main aria-label="Connection settings" className="nm-app nm-live-login nm-connection-login">
      <section className="nm-card nm-padding nm-live-panel">
        {error && (
          <p role="alert" className="nm-callout nm-connection-error">
            {error}
          </p>
        )}
        <form
          className="nm-connection-form"
          onSubmit={(event) => {
            event.preventDefault();
            void apply();
          }}
          autoComplete="off"
        >
          <fieldset className="nm-connection-group" aria-label="NeMo connection">
            {field("nemoUrl")}
            {choice("nemoTls", "NeMo certificate verification", tlsChoices)}
            {field("nemoToken")}
          </fieldset>
          <fieldset className="nm-connection-group" aria-label="F5 connection">
            {choice("f5Mode", "F5 integration", [
              ["disabled", "Disabled — NeMo only"],
              ["enabled", "Enabled"],
            ])}
            {f5Mode === "enabled" ? <>
              {field("f5Url")}
              {choice("f5Tls", "F5 certificate verification", tlsChoices)}
              {field("f5Token")}
              {field("f5AdminIds")}
            </> : <>
              <ConnectionValueStatus value={status?.values?.f5Url} />
              <ConnectionValueStatus value={status?.values?.f5Token} />
            </>}
          </fieldset>
          <fieldset className="nm-connection-group" aria-label="Independent Evaluate">
            {field("evaluationUrl")}
            {choice("evaluationTls", "Evaluate certificate verification", tlsChoices)}
            {status?.manualConfiguration !== false && <>
              {status?.evaluationPolicy && !status.evaluationPolicy.manualSetup && <p className="nm-muted">
                Deployment Evaluate URL {status.evaluationPolicy.deploymentUrl} · {status.evaluationPolicy.approvedAlternates} approved fallback addresses
                {status.evaluationPolicy.invalidAlternates ? ` · ${status.evaluationPolicy.invalidAlternates} invalid entries` : ""}
                {status.evaluationPolicy.tokenPinned ? " · Token restricted to the deployment URL" : ""}
              </p>}
              {evaluationOverride?.overridden && evaluationOverride.effective.status === "invalid" && (
                <p className="nm-connection-value-error">Saved fallback is no longer allowed. Restore the deployment URL or save another approved address.</p>
              )}
              <div className="nm-actions">
                <Button type="button" variant="outline" size="sm" disabled={disabled || !values.evaluationUrl.trim()} onClick={() => void updateEvaluation()}>
                  {savingEvaluation === "save" ? "Saving Evaluate…" : status?.evaluationPolicy?.manualSetup ? "Save Evaluate URL" : "Save Evaluate fallback"}
                </Button>
                {evaluationOverride?.overridden && <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => void updateEvaluation("restore")}>
                  {savingEvaluation === "restore" ? "Restoring…" : "Use deployment Evaluate URL"}
                </Button>}
              </div>
            </>}
            {status?.manualConfiguration !== false && <>
              <label className="nm-connection-option">Evaluation execution mode
                <select aria-label="Evaluation execution mode" value={modeChoice ?? activeMode} disabled={disabled}
                  onChange={event => { setModeChoice(event.target.value as "real" | "mock"); setResults({}); }}>
                  <option value="real">Live · Run on Evaluate</option>
                  <option value="mock">Mock · Simulate runs and reports</option>
                </select>
              </label>
              <p className="nm-muted">Configurations, datasets and uploads use the live Evaluate service in both modes. Mock results cannot approve a Guardrail. This setting applies to everyone using this connection.</p>
              <div className="nm-actions">
                <Button type="button" variant="outline" size="sm" disabled={disabled || !modeChoice || modeChoice === activeMode}
                  onClick={() => void updateEvaluation("mode")}>{savingEvaluation === "mode" ? "Saving mode…" : "Save execution mode"}</Button>
                <span className="nm-muted">Active mode · {activeMode === "mock" ? "Mock" : "Live"}</span>
              </div>
            </>}
            {status?.manualConfiguration !== false && <details className="nm-evaluation-log">
              <summary>Evaluate activity log{status?.evaluationLogs?.length ? ` · ${status.evaluationLogs.length}` : ""}</summary>
              {!status?.evaluationLogs?.length ? <p className="nm-muted">No events on this server yet.</p> : <ul aria-label="Evaluate activity">
                {status.evaluationLogs.map((entry, index) => <li key={`${entry.requestId}:${index}`}>
                  <strong>{evaluationActions[entry.action]}</strong>
                  <span className={entry.status < 400 ? "nm-connection-configured" : "nm-connection-value-error"}>{entry.status < 400 ? "Success" : "Failed"} · Marketplace HTTP {entry.status} · {entry.durationMs} ms</span>
                  {entry.stage && <small>{evaluationStages[entry.stage]}{entry.upstreamStatus ? ` · Upstream HTTP ${entry.upstreamStatus}` : ""}{entry.contentType ? ` · ${entry.contentType}` : ""}{entry.networkCode ? ` · ${entry.networkCode}` : ""}</small>}
                  {entry.message && <small>{entry.message}</small>}
                  <small>{new Date(entry.time).toLocaleString()} · <code>{entry.requestId}</code>{entry.code ? ` · ${entry.code}` : ""}</small>
                </li>)}
              </ul>}
            </details>}
          </fieldset>
          <fieldset className="nm-connection-group" aria-label="Database connection">
            {field("databaseUrl")}
          </fieldset>
          <details className="nm-connection-advanced">
            <summary>Advanced settings</summary>
            <div className="nm-connection-form">
              {field("workspaceId")}
              {choice("databaseTls", "Database TLS", [
                ["url", "Use database URL settings"],
                ["true", "Require verified TLS"],
              ])}
              {choice("caMode", "Trusted CA", [
                ["system", "Use built-in trusted certificates"],
                ["custom", "Add a trusted CA certificate"],
              ])}
              {caMode === "custom" && field("caPem")}
              {status?.manualConfiguration === false && <BrowserOriginsSettings />}
            </div>
          </details>
          {status?.manualConfiguration === true && <fieldset className="nm-connection-group" aria-label="Connection backup">
            <p className="nm-muted">Import replaces saved settings. Use the same encryption key.</p>
            <input ref={backupInput} hidden type="file" accept=".json,application/json" aria-label="Choose connection backup JSON"
              onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                void transferBackup("import", file);
              }} />
            <div className="nm-actions">
              <Button type="button" size="sm" variant="outline" disabled={disabled || !status.saved} onClick={() => void transferBackup("export")}>
                {backupAction === "export" ? "Exporting…" : "Export saved JSON"}
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => backupInput.current?.click()}>
                {backupAction === "import" ? "Checking backup…" : "Import connection JSON"}
              </Button>
            </div>
            {backupNotice && <p role="status">{backupNotice}</p>}
          </fieldset>}
          {status?.manualConfiguration === true && (
            <p className="nm-connection-note nm-muted">
              {status.persistence === "persistent"
                ? "Saved settings apply to everyone on this instance."
                : "Saved settings apply to everyone and may be lost when the Pod is replaced."}
            </p>
          )}
          <div className="nm-actions">
            <Button type="submit" disabled={disabled}>
              {busy ? "Checking connection…" : "Save & connect"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={working}
              onClick={onRetry}
            >
              {retryLabel}
            </Button>
            {onCancel && (
              <Button
                type="button"
                variant="ghost"
                disabled={working}
                onClick={onCancel}
              >
                Cancel
              </Button>
            )}
          </div>
        </form>
        <div className="nm-connection-footer">
          <Button type="button" variant="ghost" size="sm" aria-label="Refresh configuration status" disabled={loading || working} onClick={() => void refreshStatus()}>Refresh</Button>
          {status?.saved && (
            <Button
              variant="ghost"
              disabled={disabled}
              onClick={() => void apply(true)}
            >
              Use deployment settings
            </Button>
          )}
          <a href="/v2/guardrails" className="underline">
            Open Mock workspace
          </a>
          <a href="/api/docs" className="underline">API documentation</a>
        </div>
      </section>
    </main>
  );
}
