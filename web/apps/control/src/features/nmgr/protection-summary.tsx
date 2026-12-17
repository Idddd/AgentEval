import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";
import type { Scan } from "./monitoring";

export type ProtectionMetrics = {
  traffic: number | null;
  passed: number | null;
  blocked: number | null;
  modified: number | null;
  errors: number | null;
};

export function percentage(count: number | null | undefined, total: number | null | undefined) {
  return count == null || total == null ? "—" : `${total ? ((count / total) * 100).toFixed(2) : "0.00"} %`;
}

export function ProtectionSummary({ scans = [], metrics, profiles, guardrails, onNewGuardrail }: {
  scans?: Scan[];
  metrics?: ProtectionMetrics;
  profiles: number | null;
  guardrails: number | null;
  onNewGuardrail?: (() => void) | undefined;
}) {
  const now = Date.now();
  const recent = scans.filter((scan) => {
    const age = now - Date.parse(scan.time);
    return age >= 0 && age <= 10 * 60 * 1000;
  });
  const total = metrics ? metrics.traffic : recent.length;
  const results = [
    ["Passed", metrics ? metrics.passed : recent.filter(scan => scan.result === "Passed").length],
    ["Blocked", metrics ? metrics.blocked : recent.filter(scan => scan.result === "Blocked").length],
    ["Modified", metrics ? metrics.modified : recent.filter(scan => scan.result === "Transferred").length],
  ] as const;
  return (
    <div className="nm-protection-summary">
      <section className="nm-protection-panel" aria-label="In Last 10 Minutes">
        <h2>In Last 10 Minutes</h2>
        <div className="nm-protection-scan-grid">
          <div className="nm-protection-total"><span>Total Scans</span><strong>{total ?? "—"}</strong></div>
          <div className="nm-protection-results">
            {results.map(([label, count]) => <div className="nm-protection-result" key={label}>
              <span>{label}: {count ?? "—"}</span><span>{percentage(count, total)}</span>
            </div>)}
            {metrics && <div className="nm-protection-result"><span>Errors: {metrics.errors ?? "—"}</span><span>{percentage(metrics.errors, total)}</span></div>}
          </div>
        </div>
      </section>
      <section className="nm-protection-panel" aria-label="Deployed Protection">
        <h2>Deployed Protection</h2>
        <dl className="nm-protection-deployed">
          <div><dt>Profiles</dt><dd>{profiles ?? "—"}</dd></div>
          <div><dt>Guardrails</dt><dd>{guardrails ?? "—"}</dd></div>
        </dl>
      </section>
      {onNewGuardrail && (
        <div className="nm-protection-actions">
          <Button onClick={onNewGuardrail}><Plus size={16} /> New Guardrail</Button>
        </div>
      )}
    </div>
  );
}
