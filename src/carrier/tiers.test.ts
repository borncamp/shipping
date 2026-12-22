import { describe, expect, it } from "vitest";
import type { PricingTier } from "../config/repo.js";
import {
  findTierForState,
  normalizeStateCode,
  toAppliedTier,
  validatePricingTiers,
} from "./tiers.js";

function tier(overrides: Partial<PricingTier> = {}): PricingTier {
  return {
    id: 1,
    name: "Near",
    percentAdjust: -0.44,
    flatAdjustCents: 0,
    sortOrder: 0,
    states: ["NY", "PA", "OH"],
    ...overrides,
  };
}

const TIERS: PricingTier[] = [
  tier(),
  tier({ id: 2, name: "Mid", percentAdjust: -0.49, sortOrder: 1, states: ["NC", "TN"] }),
  tier({ id: 3, name: "Far", percentAdjust: -0.52, sortOrder: 2, states: ["TX", "CA"] }),
];

describe("normalizeStateCode", () => {
  it("trims and uppercases", () => {
    expect(normalizeStateCode(" ny ")).toBe("NY");
    expect(normalizeStateCode("Tx")).toBe("TX");
    expect(normalizeStateCode("CA")).toBe("CA");
  });

  it("returns an empty string for anything that is not a string", () => {
    expect(normalizeStateCode(null)).toBe("");
    expect(normalizeStateCode(undefined)).toBe("");
    expect(normalizeStateCode(42)).toBe("");
    expect(normalizeStateCode("   ")).toBe("");
  });
});

describe("findTierForState", () => {
  it("finds the tier a state belongs to", () => {
    expect(findTierForState(TIERS, "NY")?.name).toBe("Near");
    expect(findTierForState(TIERS, "TN")?.name).toBe("Mid");
    expect(findTierForState(TIERS, "CA")?.name).toBe("Far");
  });

  it("matches case-insensitively and ignores surrounding whitespace", () => {
    expect(findTierForState(TIERS, "tx")?.name).toBe("Far");
    expect(findTierForState(TIERS, " Tx ")?.name).toBe("Far");
    expect(findTierForState(TIERS, "\tnc\n")?.name).toBe("Mid");
  });

  it("normalises the stored side too, so a hand-typed row still matches", () => {
    const sloppy = [tier({ states: [" ny ", "pa"] })];
    expect(findTierForState(sloppy, "NY")?.name).toBe("Near");
    expect(findTierForState(sloppy, "PA")?.name).toBe("Near");
  });

  it("returns null for a state no tier claims", () => {
    // AK and HI are deliberately uncovered: they fall back to the service's
    // own adjustment rather than a contiguous-US band.
    expect(findTierForState(TIERS, "AK")).toBeNull();
    expect(findTierForState(TIERS, "HI")).toBeNull();
    expect(findTierForState(TIERS, "ON")).toBeNull();
  });

  it("returns null for a missing or blank province", () => {
    expect(findTierForState(TIERS, "")).toBeNull();
    expect(findTierForState(TIERS, "  ")).toBeNull();
    expect(findTierForState(TIERS, null)).toBeNull();
    expect(findTierForState(TIERS, undefined)).toBeNull();
  });

  it("returns null when no tiers are configured at all", () => {
    expect(findTierForState([], "NY")).toBeNull();
  });

  it("takes the first tier in order when two claim a state", () => {
    // The schema forbids this, but a stale in-memory edit should still resolve
    // to something deterministic rather than varying with iteration order.
    const overlapping = [tier(), tier({ id: 2, name: "Mid", states: ["NY"] })];
    expect(findTierForState(overlapping, "NY")?.name).toBe("Near");
  });
});

describe("toAppliedTier", () => {
  it("keeps only what the rate log and test screen need", () => {
    expect(toAppliedTier(tier())).toEqual({
      id: 1,
      name: "Near",
      percentAdjust: -0.44,
      flatAdjustCents: 0,
    });
  });

  it("passes null through", () => {
    expect(toAppliedTier(null)).toBeNull();
  });
});

describe("validatePricingTiers", () => {
  const input = (name: string, states: string[], percentAdjust = -0.5) => ({
    name,
    percentAdjust,
    flatAdjustCents: 0,
    states,
  });

  it("accepts a sound table", () => {
    expect(
      validatePricingTiers([input("Near", ["NY", "PA"]), input("Far", ["TX", "CA"])]),
    ).toEqual([]);
  });

  it("accepts an empty table", () => {
    expect(validatePricingTiers([])).toEqual([]);
  });

  it("names both tiers when a state is claimed twice", () => {
    const problems = validatePricingTiers([
      input("Near", ["NY", "PA"]),
      input("Far", ["TX", "PA"]),
    ]);
    expect(problems).toEqual(['PA is in both "Near" and "Far".']);
  });

  it("catches an overlap written in different cases", () => {
    const problems = validatePricingTiers([input("Near", ["ny"]), input("Far", [" NY "])]);
    expect(problems).toEqual(['NY is in both "Near" and "Far".']);
  });

  it("allows a state listed twice inside one tier, because the save dedupes it", () => {
    expect(validatePricingTiers([input("Near", ["NY", "NY", "ny"])])).toEqual([]);
  });

  it("rejects a tier with no name", () => {
    expect(validatePricingTiers([input("  ", ["NY"])])).toEqual(["Every tier needs a name."]);
  });

  it("rejects two tiers with the same name", () => {
    expect(validatePricingTiers([input("Near", ["NY"]), input("near", ["TX"])])).toEqual([
      'Two tiers are both called "near".',
    ]);
  });

  it("rejects something that is not a two-letter state code", () => {
    expect(validatePricingTiers([input("Near", ["New York"])])).toEqual([
      '"Near": "New York" is not a two-letter state code.',
    ]);
  });

  it("rejects a non-numeric adjustment", () => {
    expect(
      validatePricingTiers([input("Near", ["NY"], Number.NaN)]),
    ).toEqual(['"Near" has a non-numeric adjustment.']);
  });

  it("ignores blank entries in the state list", () => {
    expect(validatePricingTiers([input("Near", ["NY", "", "  ", "PA"])])).toEqual([]);
  });
});
