import { useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { configError, emptyConfig, type UnifiedConfig } from "../business-demo/evaluation";
import { UnifiedConfigForm } from "../business-demo/unified-config-form";
import { locationLabel } from "./locations";
import type { Entity } from "./model";
import { nemoPolicyError, NEMO_POLICY_SAMPLE, scannerDirection } from "./nemo-policy";
import { ResizableSheetContent } from "./resizable-sheet";
import { lifecycleStatusLabel } from "./status-label";
import "./live-configuration-sheet.css";

type Provider = "NeMo" | "F5";

export function LiveConfigurationSheet({ item, sources, rejection, stale, busy, onClose, onSave }: {
  item: Entity;
  sources: Provider[];
  rejection: string | undefined;
  stale: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (config: UnifiedConfig, onError: (message: string) => void) => Promise<void>;
}) {
  const initialConfig = { ...(item.config ?? emptyConfig()), versionName: "v" + item.version };
  const formats = item.sourcePending || item.evaluationProviders ? sources : [item.provider ?? "NeMo"];
  const bothFormats = formats.includes("NeMo") && formats.includes("F5");
  const [policy, setPolicy] = useState(!formats.includes("F5") || (bothFormats && initialConfig.content.trimStart().startsWith("{")));
  const [config, setConfig] = useState(initialConfig);
  const [expanded, setExpanded] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState("");
  const dirty = (Object.keys(initialConfig) as (keyof UnifiedConfig)[]).some(key => config[key] !== initialConfig[key]);
  const json = policy && config.scannerType === "custom";
  const direction = json ? scannerDirection(config, "NeMo") : config.direction;
  const evaluationFor = config.scannerType === "custom" ? (json ? "NeMo" : "F5") : formats.join(" and ");
  const contentError = json ? nemoPolicyError(config.content) ?? (!direction ? "Specify input or output in the Policy rule stages." : null) :
    bothFormats && config.scannerType === "custom" && config.content.trimStart().startsWith("{")
      ? "Choose Custom Policy (JSON) to enter a policy."
      : configError(config, "python");
  const [summary, ...details] = (error || rejection || "").split("\n");
  function close() {
    if (busy) return;
    if (dirty) setConfirmClose(true);
    else onClose();
  }
  function edit() {
    setError("");
    setConfirmClose(false);
  }
  return <Sheet open onOpenChange={open => { if (!open) close(); }}>
    <ResizableSheetContent
      className="nm-app nm-drawer nm-configuration nm-live-config gap-0 overflow-hidden bg-white"
      storageKey="nmgr-configuration-width" defaultWidth={620} fullScreen={expanded}
      showCloseButton={!busy}
      onEscapeKeyDown={event => {
        if (busy || expanded || confirmClose) event.preventDefault();
        if (confirmClose) setConfirmClose(false);
        else if (expanded) setExpanded(false);
      }}
      onInteractOutside={event => { if (busy) event.preventDefault(); }}
    >
      <header className="shrink-0 border-b px-6 py-4 pr-12">
        <SheetTitle className="font-sans text-lg font-semibold">Tech Configuration</SheetTitle>
        <SheetDescription className="mt-1">
          {expanded ? item.name : "Review the current revision before confirming this action."}
        </SheetDescription>
      </header>
      <div className="nm-config-editor" data-expanded={expanded} data-scanner={config.scannerType} spellCheck={false}>
        {!expanded && <>
          <section className="nm-callout" aria-label="Guardrail revision">
            <div className="flex items-start justify-between gap-3">
              <strong className="text-sm">{item.name}</strong>
              <span className="nm-badge shrink-0">{lifecycleStatusLabel(item.status, item.kind)}</span>
            </div>
            <p>Target v{item.version}.0 · Base {item.deployed == null ? "None" : "v" + item.deployed + ".0"}</p>
            <dl className="nm-config-scope">
              <div><dt>Control Unit</dt><dd>{item.unit || "ALL"}</dd></div>
              <div><dt>Location</dt><dd>{locationLabel(item.location)}</dd></div>
              <div><dt>Approver</dt><dd>{item.approver || "-"}</dd></div>
            </dl>
          </section>
          {item.description && <section aria-label="Control Intent">
            <h3 className="font-semibold">Control Intent</h3>
            <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap">{item.description}</p>
          </section>}
        </>}
        <UnifiedConfigForm autoVersion hideVersionDescription config={config} sources={[]} onSources={() => {}} disabled={busy}
          onChange={value => { edit(); setConfig(value); }}
          onPolicyMode={bothFormats ? setPolicy : undefined}
          customFormat={policy ? "nemo-policy" : "prompt"} customSample={NEMO_POLICY_SAMPLE}
          contentError={config.content.trim() ? contentError : null}
          policyEditor={{ expanded, tools: <Button variant="outline" size="sm" onClick={() => setExpanded(!expanded)}>
            {expanded ? <><Minimize2 />Exit full screen</> : <><Maximize2 />Full screen</>}
          </Button> }} />
        {config.scannerType === "regex" && <p className="nm-muted text-xs">
          Enter a pattern such as <code>{String.raw`\bSECRET\b`}</code>. Each provider checks its own regex syntax.
        </p>}
      </div>
      <footer className="max-h-[45dvh] shrink-0 space-y-3 overflow-y-auto border-t bg-white px-6 py-4">
        {stale ? <p role="alert">This record changed. Copy your edits and reopen Configure to review the latest version.</p>
          : summary && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm break-words text-amber-950">
            <strong>{error ? "Save could not be confirmed." : "Saved locally. NeMo rejected the draft. Correct it and sync again."}</strong>
            <p>{summary}</p>
            {details.length > 0 && <details><summary className="cursor-pointer">Technical details</summary>
              <pre className="max-h-28 overflow-auto whitespace-pre-wrap">{details.join("\n")}</pre></details>}
          </div>}
        {confirmClose ? <div role="alert" className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto">Discard unsaved changes?</span>
          <Button variant="outline" onClick={() => setConfirmClose(false)}>Keep editing</Button>
          <Button variant="destructive" onClick={onClose}>Discard</Button>
        </div> : <>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {!stale && !summary && <p className="nm-muted mr-auto text-xs" aria-live="polite">After saving, <strong>Evaluate</strong> with {evaluationFor}.
              {json && direction && !contentError && <> Direction from rules · {{ request: "Input", response: "Output", both: "Input and output" }[direction]}</>}
            </p>}
            <Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button disabled={busy || stale || !config.content.trim() || !!contentError}
              onClick={() => { if (direction) { setError(""); void onSave({ ...config, direction }, setError); } }}>
              {busy ? "Saving…" : "Save configuration"}
            </Button>
          </div>
        </>}
      </footer>
    </ResizableSheetContent>
  </Sheet>;
}
