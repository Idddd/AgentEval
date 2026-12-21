import { describe, expect, it } from "vitest";
import { normalizeLocation } from "./entity-location";

describe("normalizeLocation", () => {
  it.each([
    [undefined, "ALL"],
    [null, "ALL"],
    ["", "ALL"],
    ["   ", "ALL"],
    ["—", "ALL"],
    ["–", "ALL"],
    ["-", "ALL"],
    ["N/A", "ALL"],
    ["unknown", "ALL"],
  ])("reports the unrestricted scope for %j", (input, expected) => {
    expect(normalizeLocation(input as string | null | undefined)).toBe(expected);
  });

  it.each(["ALL", "SG", "CN", "IN", "ID", "HK", "TW", "APAC", "EU"])(
    "keeps a real location scope: %s",
    (input) => {
      expect(normalizeLocation(input)).toBe(input);
    },
  );

  it("trims surrounding whitespace on a real scope", () => {
    expect(normalizeLocation("  SG  ")).toBe("SG");
  });

  it.each(["all", "sg", "hk", "id", "in", "tw", "vn"])("accepts the displayed code %s", input => {
    expect(normalizeLocation(input)).toBe(input.toUpperCase());
  });
});
