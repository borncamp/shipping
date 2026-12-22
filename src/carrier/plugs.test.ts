import { describe, expect, it } from "vitest";
import type { Settings } from "../config/repo.js";
import { TEST_SETTINGS } from "./test-settings.js";
import {
  isPlugTag,
  plugCharge,
  plugSubtotalCents,
  precedenceWithPlugTag,
  splitCartByPlug,
} from "./plugs.js";

const SETTINGS: Settings = TEST_SETTINGS;

const line = (priceCents: number, quantity = 1) => ({ price: priceCents, quantity });

describe("plugSubtotalCents", () => {
  it("multiplies unit price by quantity, as Shopify sends it", () => {
    // Shopify's `price` is one unit in cents, so six at $5 is $30.
    expect(plugSubtotalCents([line(500, 6)])).toBe(3000);
  });

  it("sums several lines", () => {
    expect(plugSubtotalCents([line(500, 2), line(1200, 1), line(300, 3)])).toBe(3100);
  });

  it("is zero for an empty cart", () => {
    expect(plugSubtotalCents([])).toBe(0);
  });

  it("treats negative or malformed figures as zero rather than crediting them", () => {
    expect(plugSubtotalCents([line(-500, 2)])).toBe(0);
    expect(plugSubtotalCents([line(500, -2)])).toBe(0);
    expect(plugSubtotalCents([{ price: NaN, quantity: 2 }])).toBe(0);
  });

  it("floors fractional quantities", () => {
    expect(plugSubtotalCents([{ price: 500, quantity: 2.9 }])).toBe(1000);
  });
});

describe("plugCharge", () => {
  it("charges the flat rate below the threshold", () => {
    expect(plugCharge([line(3000)], SETTINGS)).toMatchObject({
      subtotalCents: 3000,
      chargeCents: 1400,
      freeThresholdMet: false,
    });
  });

  it("ships free exactly AT the threshold", () => {
    // The merchant's stated boundary: $49.00 is free, not $49.01.
    expect(plugCharge([line(4900)], SETTINGS)).toMatchObject({
      subtotalCents: 4900,
      chargeCents: 0,
      freeThresholdMet: true,
    });
  });

  it("charges the flat rate one cent below the threshold", () => {
    expect(plugCharge([line(4899)], SETTINGS).chargeCents).toBe(1400);
  });

  it("ships free well above the threshold", () => {
    expect(plugCharge([line(12000)], SETTINGS).chargeCents).toBe(0);
  });

  it("charges the flat rate for an empty plug cart", () => {
    // Guarded by the caller, which only asks when plugs are present; a zero
    // subtotal is still below the threshold and must not read as "free".
    expect(plugCharge([], SETTINGS).chargeCents).toBe(1400);
  });

  it("reports the figures it used, so a price can be explained", () => {
    expect(plugCharge([line(3000)], SETTINGS)).toEqual({
      subtotalCents: 3000,
      chargeCents: 1400,
      freeThresholdMet: false,
      thresholdCents: 4900,
      flatRateCents: 1400,
    });
  });

  it("follows reconfigured rate and threshold", () => {
    const settings = { ...SETTINGS, plugFlatRateCents: 999, plugFreeThresholdCents: 10_000 };
    expect(plugCharge([line(9999)], settings).chargeCents).toBe(999);
    expect(plugCharge([line(10_000)], settings).chargeCents).toBe(0);
  });

  it("makes everything free when the threshold is zero", () => {
    expect(plugCharge([line(0)], { ...SETTINGS, plugFreeThresholdCents: 0 }).chargeCents).toBe(0);
  });
});

describe("isPlugTag", () => {
  it("compares case- and whitespace-insensitively", () => {
    expect(isPlugTag("plug", "plug")).toBe(true);
    expect(isPlugTag(" PLUG ", "plug")).toBe(true);
    expect(isPlugTag("plug", " Plug ")).toBe(true);
  });

  it("rejects a different tag or none at all", () => {
    expect(isPlugTag("small_tree", "plug")).toBe(false);
    expect(isPlugTag(null, "plug")).toBe(false);
    expect(isPlugTag("plugs", "plug")).toBe(false);
  });
});

describe("splitCartByPlug", () => {
  it("separates plug lines from woody lines", () => {
    const { plugItems, woodyItems } = splitCartByPlug(
      [
        { item: "a", tag: "plug" },
        { item: "b", tag: "small_tree" },
        { item: "c", tag: "PLUG" },
      ],
      "plug",
    );
    expect(plugItems).toEqual(["a", "c"]);
    expect(woodyItems).toEqual(["b"]);
  });

  it("keeps untagged lines on the woody side, for the unmatched-tag path", () => {
    const { plugItems, woodyItems } = splitCartByPlug([{ item: "x", tag: null }], "plug");
    expect(plugItems).toEqual([]);
    expect(woodyItems).toEqual(["x"]);
  });
});

describe("precedenceWithPlugTag", () => {
  it("leaves precedence alone when the plug box already supplies the tag", () => {
    expect(precedenceWithPlugTag(["big_tree", "plug"], "plug")).toEqual(["big_tree", "plug"]);
  });

  it("appends the tag when no box uses it, so disabling the plug box is safe", () => {
    // Without this, matchTag returns null for a plug and the item silently
    // takes the unmatched-tag path instead of being priced as a plug.
    expect(precedenceWithPlugTag(["big_tree"], "plug")).toEqual(["big_tree", "plug"]);
  });

  it("appends rather than prepends, so a woody tag still wins a tie", () => {
    const precedence = precedenceWithPlugTag(["small_tree"], "plug");
    expect(precedence.indexOf("small_tree")).toBeLessThan(precedence.indexOf("plug"));
  });
});
