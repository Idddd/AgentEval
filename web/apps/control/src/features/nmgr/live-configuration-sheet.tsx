import { useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { configError, emptyConfig, type UnifiedConfig } from "../business-demo/evaluation";
import { UnifiedConfigForm } from "../business-demo/unified-config-form";
import type { Entity } from "./model";
import { nemoPolicyError, NEMO_POLICY_SAMPLE } from "./nemo-policy";
import { ResizableSheetContent } from "./resizable-sheet";
import { statusLabel } from "./status-label";

type Provider = "NeMo" | "F5";

export function LiveConfigurationSheet({ item, sources, rejection, stale, busy, onClose, onSave }: {
  item: Entity;
  sources: Provider[];
  rejection: string | undefined;
  stale: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (provider: Provider, config: UnifiedConfig, onError: (message: string) => void) => Promise<void>;
}) {
  const initialSource = item.sourcePending ? sources.includes("NeMo") ? "NeMo" : sources[0] ?? "NeMo" : item.provider ?? "NeMo";
  const initialConfig = item.config ?? emptyConfig();
  const [provider, setProvider] = useState<Provider>(initialSource);
  const [config, setConfig] = useState(initialConfig);
  const [expanded, setExpanded] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState("");
  const dirty = provider !== initialSource || (Object.keys(initialConfig) as (keyof UnifiedConfig)[]).some(key => config[key] !== initialConfig[key]);
  const json = provider === "NeMo" && config.scannerType === "custom";
  const versionError = !config.versionName.trim() ? "Enter a version name." :
    provider === "F5" && !/^[a-zA-Z0-9_-]{1,100}$/.test(config.versionName) ? "F5 version names allow 1–100 letters, numbers, underscores or hyphens." : "";
  const contentError = json ? nemoPolicyError(config.content) :
    versionError ? null : configError(config, provider === "F5" ? "python" : "javascript");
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
      className="nm-app nm-drawer nm-configuration gap-0 bg-white"
      storageKey="nmgr-configuration-width" defaultWidth={620} fullScreen={expanded}
      showCloseButton={!busy}
      onEscapeKeyDown={event => {
        if (busy || expanded || confirmClose) event.preventDefault();
        if (confirmClose) setConfirmClose(false);
        else if (expanded) setExpanded(false);
      }}
      onInteractOutside={event => { if (busy) event.preventDefault(); }}
    >
      <header className="shrink-0 border-b px-5 py-4 pr-12">
        <SheetTitle>Tech Configuration</SheetTitle>
        <SheetDescription className="mt-1 flex items-center gap-2">
          <span className="truncate font-medium text-foreground" title={item.name}>{item.name}</span>
          <span className="shrink-0">v{item.version}</span>
          <span className="nm-badge shrink-0">{statusLabel(item.status)}</span>
        </SheetDescription>
      </header>
      <div className={expanded ? "flex min-h-0 flex-1 flex-col overflow-y-auto p-4" : "min-h-0 flex-1 space-y-5 overflow-y-auto p-5"}>
        {!expanded && <>
          {item.description && <div className="rounded-lg bg-muted/60 px-4 py-3">
            <h3 className="text-xs font-semibold">Control intent</h3>
            <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words text-sm">{item.description}</p>
          </div>}
          <div>
            <label className="font-medium">Source
              <select className="h-10 rounded-md border bg-background px-3 text-sm disabled:bg-muted" aria-label="Source"
                value={provider} disabled={busy || !item.sourcePending}
                onChange={event => { edit(); setProvider(event.target.value as Provider); }}>
                {[...new Set([...sources, provider])].map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            <p className="mt-1 text-xs text-muted-foreground">{item.sourcePending ? "The source will be fixed after saving." : "The assigned source is fixed for this request and its revisions."}</p>
          </div>
        </>}
        <UnifiedConfigForm config={config} sources={[]} onSources={() => {}} disabled={busy}
          onChange={value => { edit(); setConfig(value); }}
          customFormat={provider === "NeMo" ? "nemo-policy" : "prompt"} customSample={NEMO_POLICY_SAMPLE}
          contentError={config.content.trim() ? contentError : null}
          policyEditor={{ expanded, tools: <Button variant="outline" size="sm" onClick={() => setExpanded(!expanded)}>
            {expanded ? <><Minimize2 />Exit full screen</> : <><Maximize2 />Full screen</>}
          </Button> }} />
        {versionError && <p role="alert" className="text-sm text-destructive">{expanded && "Exit full screen to edit the version. "}{versionError}</p>}
      </div>
      <footer className="max-h-[45dvh] shrink-0 space-y-3 overflow-y-auto border-t bg-white px-5 py-4">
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
          <p className="text-xs text-muted-foreground">{provider === "NeMo" ? "Sync saves an unpublished NeMo draft." : "Saves the F5 configuration in Marketplace. Release is a separate step."}</p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button disabled={busy || stale || !config.content.trim() || !!contentError || !!versionError}
              onClick={() => { setError(""); void onSave(provider, config, setError); }}>
              {busy ? provider === "NeMo" ? "Saving & syncing…" : "Saving…" : provider === "NeMo" ? "Save & Sync" : "Save configuration"}
            </Button>
          </div>
        </>}
      </footer>
    </ResizableSheetContent>
  </Sheet>;
}
