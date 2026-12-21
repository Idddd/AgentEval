export const marketplaceLocations = ["ALL", "SG", "HK", "ID", "IN", "TW", "VN"] as const;

export function canonicalLocation(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return marketplaceLocations.find(location => location === trimmed.toUpperCase()) ?? trimmed;
}

export function locationLabel(value: string | null | undefined): string {
  const canonical = canonicalLocation(value);
  return canonical !== "ALL" && marketplaceLocations.some(location => location === canonical)
    ? canonical.toLowerCase()
    : canonical;
}
