import { useState } from "react";
import { Button } from "@/components/ui/button";
import { metricCells } from "./benchmark-summary";
import { allowed, transition, type Entity, type Role, type Run, type State } from "./model";

const providers = ["NeMo", "F5"] as const;
type Provider = typeof providers[number];
export type ProviderChoice = { runId: string; provider: Provider } | { runId: string; reason: string };

// V2 only. A V3 provider is part of the validated draft and cannot be swapped at sign-off.
export function decideProvider(state: State, item: Entity, role: Role, choice: ProviderChoice, actorName: string, approver?: string) {
  const target = state.entities.find(x => x.id === item.id);
  const run = target?.runs[0];
  if (!target || target.kind !== "Guardrail" || !run || run.id !== choice.runId ||
    target.updated !== item.updated || target.version !== item.version || !allowed(target, "request", role))
    throw new Error("The evaluation changed. Review the current revision again.");
  const time = new Date().toISOString();
  if ("reason" in choice) {
    const reason = choice.reason.trim();
    if (!reason) throw new Error("Explain why neither provider is suitable.");
    const next: Entity = { ...target, status: "DRAFT", updated: time, sourcePending: true,
      runs: [{ ...run, selectionFailure: reason }, ...target.runs.slice(1)] };
    delete next.provider;
    return { ...state, entities: state.entities.map(x => x === target ? next : x),
      audit: [{ id: crypto.randomUUID(), time, entity: target.id, actor: actorName,
        action: `No suitable provider · ${run.id} · ${reason}` }, ...state.audit].slice(0, 500) };
  }
  const { provider } = choice;
  if (!providers.includes(provider)) throw new Error("Select a provider.");
  const next = transition(state, item.id, "request", role, { actorName, ...(approver && { approver }) });
  const updated = next.entities.find(x => x.id === item.id)!;
  updated.provider = provider;
  updated.sourcePending = false;
  updated.runs = [{ ...run, selectedProvider: provider }, ...target.runs.slice(1)];
  next.audit[0]!.action = `Requested sign-off · ${provider} · ${run.id}`;
  return next;
}

export function ProviderReview({ run, decide }: { run: Run; decide: (choice: ProviderChoice) => void }) {
  const [choice, select] = useState<Provider | "none">();
  const [reason, setReason] = useState("");
  return <section className="nm-provider-review space-y-4">
    <h3>Select a provider</h3>
    <div className="overflow-x-auto">
      <table aria-label="Provider comparison">
        <thead><tr>{["Provider", "Accuracy", "Precision", "Recall", "F1 score"].map(name => <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{providers.map(provider => <tr key={provider} data-selected={choice === provider}>
          <td><label><input type="radio" name="provider" checked={choice === provider}
            onChange={() => select(provider)} /> {provider}</label></td>
          {metricCells(run.providerScores?.[provider]).map((value, i) => <td key={i}>{value}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <label><input type="radio" name="provider" checked={choice === "none"} onChange={() => select("none")} /> No suitable provider</label>
    {choice === "none" && <textarea className="block w-full rounded-md border p-3" aria-label="Reason" maxLength={500}
      placeholder="Explain what Tech should change" value={reason} onChange={event => setReason(event.target.value)} />}
    <div className="flex justify-end">
      <Button disabled={!choice || (choice === "none" && !reason.trim())}
        onClick={() => choice && decide(choice === "none" ? { runId: run.id, reason } : { runId: run.id, provider: choice })}>
        {choice === "none" ? "Return to Tech" : "Request Signoff"}
      </Button>
    </div>
  </section>;
}
