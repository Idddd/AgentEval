import { canonicalLocation } from "../src/features/nmgr/locations";

const placeholders = new Set(["", "—", "–", "-", "--", "n/a", "na", "none", "null", "undefined", "unknown"]);

/**
 * Guardrails imported from NeMo or F5 carry no real location scope: the source
 * contract has no such field, so the importers used to store an em dash.
 * Callers expect the unrestricted scope marker instead, so any missing or
 * placeholder value is reported as "ALL".
 */
export function normalizeLocation(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  return placeholders.has(text.toLowerCase()) ? "ALL" : canonicalLocation(text);
}
