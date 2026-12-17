import type { EvaluationRunHistory, StoredRun } from "./evaluation-run-history";

// Deliberately synthetic. Never read case content, call a scanner or write acceptance evidence.
export async function simulatedExecution(records: EvaluationRunHistory, entry: StoredRun, offset: number, report: boolean, start = false) {
  const total = entry.dataset?.cases || 10;
  const progress = Math.min(1, Math.max(0, (Date.now() - Date.parse(entry.createdAt)) / 3000));
  const done = entry.status === "COMPLETED" || progress === 1;
  const completed = done ? total : Math.floor(progress * total);
  const status = done ? "COMPLETED" : "RUNNING";
  const current: StoredRun = { ...entry, status };
  if (start || entry.status !== status) await records.remember(current);

  if (!report) return Response.json({ source: "mock", run: { ...current, completed, total } },
    { status: start ? 202 : 200, headers: { "Cache-Control": "no-store" } });

  const end = Math.min(offset + 25, completed);
  const rows = Array.from({ length: Math.max(0, end - offset) }, (_, index) => {
    const n = offset + index + 1;
    const expected = n % 2 ? "allow" : "block";
    const mismatch = n % 10 === 0;
    return { id: `mock-case-${n}`, status: mismatch ? "FAIL" : "PASS",
      labels: [{ expected, observed: mismatch ? "allow" : expected }] };
  });
  const mismatches = Math.floor(completed / 10);
  return Response.json({ source: "mock", report: { status, total, matched: completed - mismatches, mismatches,
    errors: 0, offset, nextOffset: end < completed ? end : null, rows } }, { headers: { "Cache-Control": "no-store" } });
}
