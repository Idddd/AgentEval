import type { Entity } from "./model";

const placeholders = new Set(["", "—", "–", "-", "--", "n/a", "na", "none", "null", "undefined", "unknown"]);

function scopeValue(value?: string | null): string {
  const text = value?.trim() ?? "";
  return placeholders.has(text.toLowerCase()) || text.toUpperCase() === "ALL" ? "ALL" : text;
}

export function normalizeLocation(value: string | null | undefined): string {
  return canonicalLocation(scopeValue(value));
}

export function normalizeAttributes(attributes?: Partial<Entity["attributes"]> | null): Entity["attributes"] {
  return { bu: scopeValue(attributes?.bu), agent: scopeValue(attributes?.agent), data: scopeValue(attributes?.data) };
}

export function attributeFacts(attributes: Entity["attributes"]) {
  const { bu, agent, data } = normalizeAttributes(attributes);
  return [["BU/SU", bu], ["Agent type", agent], ["Data type", data]];
}

export const marketplaceLocations = ["ALL", "SG", "HK", "ID", "IN", "TW", "VN"] as const;

export function canonicalLocation(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return marketplaceLocations.find(location => location === trimmed.toUpperCase()) ?? trimmed;
}

export function locationLabel(value: string | null | undefined): string {
  const canonical = normalizeLocation(value);
  return canonical !== "ALL" && marketplaceLocations.some(location => location === canonical)
    ? canonical.toLowerCase()
    : canonical;
}
