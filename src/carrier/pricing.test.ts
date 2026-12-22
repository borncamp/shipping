import { describe, expect, it } from "vitest";
import { applyPricing } from "./quote.js";
import type { PricingTier, ServiceConfig, Settings } from "../config/repo.js";
import type { UpsRate } from "../ups/rating.js";

const SETTINGS: Settings = {
  origin: {},
  residentialDefault: true,
  customerClassification: "01",
  upsEnv: "cie",
  handlingFeeCents: 0,
  fallbackMode: "flat_per_box",
  fallbackCentsPerBox: 2500,
  unmatchedTagBehavior: "own_box",
  rateMode: "live" as const,
  testModeKeyword: "Biggles McGoo",
  rateDescription: "Tracking number provided",
};

const UPS_RATES: UpsRate[] = [
  {
    serviceCode: "03",
    serviceName: "UPS Ground",
    totalCharges: 100,
    currency: "USD",
    businessDaysInTransit: 4,
    estimatedArrival: "2026-02-12",
  },
  {
    serviceCode: "02",
    serviceName: "UPS 2nd Day Air",
    totalCharges: 200,
    currency: "USD",
  },
];

function service(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    upsServiceCode: "03",
    displayName: "Ground",
    enabled: true,
    sortOrder: 0,
    percentAdjust: 0,
    flatAdjustCents: 0,
    minPriceCents: 0,
    ...overrides,
  };
}

function tier(overrides: Partial<PricingTier> = {}): PricingTier {
  return {
    id: 1,
    name: "Near",
    percentAdjust: -0.44,
    flatAdjustCents: 0,
    sortOrder: 0,
    states: ["NY"],
    ...overrides,
  };
}

describe("applyPricing", () => {
  it("applies the percentage reduction that approximates the real label cost", () => {
    // The ASR-style formula: charge 65% of the UPS published rate.
    const rates = applyPricing(UPS_RATES, [service({ percentAdjust: -0.35 })], SETTINGS, "USD");

    expect(rates).toHaveLength(1);
    expect(rates[0]!.total_price).toBe("6500");
    expect(rates[0]!.service_code).toBe("UPS_03");
    expect(rates[0]!.service_name).toBe("Ground");
  });

  it("adds the flat adjustment after the percentage", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.5, flatAdjustCents: 250 })],
      SETTINGS,
      "USD",
    );
    expect(rates[0]!.total_price).toBe("5250"); // 10000 * 0.5 + 250
  });

  it("floors at the minimum price, then adds handling on top", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.99 })],
      { ...SETTINGS, handlingFeeCents: 500 },
      "USD",
    );
    // 10000 * 0.01 = 100, no floor configured, + 500 handling
    expect(rates[0]!.total_price).toBe("600");

    const floored = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.99, minPriceCents: 2000 })],
      { ...SETTINGS, handlingFeeCents: 500 },
      "USD",
    );
    expect(floored[0]!.total_price).toBe("2500"); // max(100, 2000) + 500
  });

  it("never emits a negative price", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -2 })],
      SETTINGS,
      "USD",
    );
    expect(rates[0]!.total_price).toBe("0");
  });

  it("drops services that are absent or disabled", () => {
    expect(applyPricing(UPS_RATES, [service({ enabled: false })], SETTINGS, "USD")).toEqual([]);
    expect(
      applyPricing(UPS_RATES, [service({ upsServiceCode: "12" })], SETTINGS, "USD"),
    ).toEqual([]);
  });

  it("passes every UPS rate through when nothing is configured yet", () => {
    const rates = applyPricing(UPS_RATES, [], SETTINGS, "USD");

    expect(rates.map((r) => r.service_code)).toEqual(["UPS_03", "UPS_02"]);
    expect(rates[0]!.total_price).toBe("10000");
    expect(rates[0]!.service_name).toBe("UPS Ground");
  });

  it("orders by configured sort order, not price", () => {
    const rates = applyPricing(
      UPS_RATES,
      [
        service({ upsServiceCode: "02", displayName: "Fast", sortOrder: 0 }),
        service({ upsServiceCode: "03", displayName: "Cheap", sortOrder: 1 }),
      ],
      SETTINGS,
      "USD",
    );
    expect(rates.map((r) => r.service_name)).toEqual(["Fast", "Cheap"]);
  });

  it("sends no delivery dates, even though UPS gave an estimated arrival", () => {
    // Shopify renders its own "N business days" line from these two fields.
    // Orders ship in a window months out, so any estimate drawn from UPS transit
    // time contradicts it. UPS_RATES[0] deliberately carries an arrival date.
    const rates = applyPricing(UPS_RATES, [service()], SETTINGS, "USD");

    expect(rates[0]!.min_delivery_date).toBeUndefined();
    expect(rates[0]!.max_delivery_date).toBeUndefined();
  });

  it("describes the rate with the configured line, not UPS transit time", () => {
    const rates = applyPricing(UPS_RATES, [service()], SETTINGS, "USD");

    expect(rates[0]!.description).toBe("Tracking number provided");
    expect(rates[0]!.description).not.toMatch(/transit|business day/i);
  });

  it("takes the description from settings so it changes without a deploy", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service()],
      { ...SETTINGS, rateDescription: "Ships first full week of April" },
      "USD",
    );
    expect(rates[0]!.description).toBe("Ships first full week of April");
  });

  it("omits the description rather than emitting a blank line", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service()],
      { ...SETTINGS, rateDescription: "" },
      "USD",
    );
    expect(rates[0]!.description).toBeUndefined();
  });

  it("names the rate from service_config, which carries the ship window", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ displayName: "First Full Week Of April - UPS" })],
      SETTINGS,
      "USD",
    );
    expect(rates[0]!.service_name).toBe("First Full Week Of April - UPS");
  });

  it("leaves no transit wording anywhere in a rate", () => {
    // A blanket check: the shopper must not be shown a delivery estimate by any
    // route, whichever field a future change might put one in.
    for (const rate of applyPricing(UPS_RATES, [], SETTINGS, "USD")) {
      expect(JSON.stringify(rate)).not.toMatch(/transit|business day|delivery_date/i);
    }
  });
});

describe("applyPricing: destination tiers", () => {
  it("uses the tier's percentage in place of the service's", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.44 })],
      SETTINGS,
      "USD",
      tier({ name: "Far", percentAdjust: -0.52 }),
    );
    // 10000 * 0.48, not * 0.56.
    expect(rates[0]!.total_price).toBe("4800");
  });

  it("uses the tier's flat add-on in place of the service's", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.5, flatAdjustCents: 999 })],
      SETTINGS,
      "USD",
      tier({ percentAdjust: -0.5, flatAdjustCents: 250 }),
    );
    expect(rates[0]!.total_price).toBe("5250");
  });

  it("replaces a service flat add-on with the tier's zero rather than keeping it", () => {
    // The tier is the whole adjustment or none of it. Falling back to the
    // service's flat for a tier that sets none would silently stack the two.
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.5, flatAdjustCents: 1000 })],
      SETTINGS,
      "USD",
      tier({ percentAdjust: -0.5, flatAdjustCents: 0 }),
    );
    expect(rates[0]!.total_price).toBe("5000");
  });

  it("still floors at the service minimum and still adds handling", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.1, minPriceCents: 9000 })],
      { ...SETTINGS, handlingFeeCents: 500 },
      "USD",
      tier({ percentAdjust: -0.52 }),
    );
    // max(10000 * 0.48, 9000) + 500
    expect(rates[0]!.total_price).toBe("9500");
  });

  it("falls back to the service adjustment when no tier covers the state", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ percentAdjust: -0.44, flatAdjustCents: 150 })],
      SETTINGS,
      "USD",
      null,
    );
    expect(rates[0]!.total_price).toBe("5750");
  });

  it("prices identically whether the tier argument is null or omitted", () => {
    const configured = [service({ percentAdjust: -0.44 })];
    expect(applyPricing(UPS_RATES, configured, SETTINGS, "USD")).toEqual(
      applyPricing(UPS_RATES, configured, SETTINGS, "USD", null),
    );
  });

  it("applies the tier to every priced service, not just Ground", () => {
    const rates = applyPricing(
      UPS_RATES,
      [
        service({ upsServiceCode: "03", displayName: "Ground", sortOrder: 0 }),
        service({ upsServiceCode: "02", displayName: "2nd Day", sortOrder: 1 }),
      ],
      SETTINGS,
      "USD",
      tier({ percentAdjust: -0.5 }),
    );
    expect(rates.map((r) => r.total_price)).toEqual(["5000", "10000"]);
  });

  it("does not touch the service name or description shown at checkout", () => {
    const [withTier] = applyPricing(
      UPS_RATES,
      [service({ displayName: "UPS Calculated (Shipping Calc)" })],
      SETTINGS,
      "USD",
      tier({ name: "Far", percentAdjust: -0.52 }),
    );
    expect(withTier!.service_name).toBe("UPS Calculated (Shipping Calc)");
    expect(withTier!.service_code).toBe("UPS_03");
    expect(withTier!.description).toBe("Tracking number provided");
    expect(withTier!.min_delivery_date).toBeUndefined();
  });

  it("never emits a negative price under a tier either", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service()],
      SETTINGS,
      "USD",
      tier({ percentAdjust: -2 }),
    );
    expect(rates[0]!.total_price).toBe("0");
  });
});

/**
 * Checkout prices for the shipments used to sign this off, against real UPS
 * published rates quoted in December 2026. `upsTotal` is the published rate the
 * app saw; `expected` is what the customer should be charged.
 *
 * These pin the arithmetic to the shipments it was agreed on, so a later change
 * to the formula cannot quietly move a real price.
 */
describe("applyPricing: December 2026 reference shipments", () => {
  const TIERS = {
    Near: tier({ id: 1, name: "Near", percentAdjust: -0.44 }),
    Mid: tier({ id: 2, name: "Mid", percentAdjust: -0.49 }),
    Far: tier({ id: 3, name: "Far", percentAdjust: -0.52 }),
  };

  const CASES: Array<{
    cart: string;
    to: string;
    tier: keyof typeof TIERS;
    upsTotal: number;
    expected: string;
  }> = [
    { cart: "1x Amur Cherry", to: "Albany NY 12211", tier: "Near", upsTotal: 109.62, expected: "6139" },
    { cart: "1x Amur Cherry", to: "Raleigh NC 27601", tier: "Mid", upsTotal: 124.29, expected: "6339" },
    { cart: "1x Amur Cherry", to: "Dallas TX 75201", tier: "Far", upsTotal: 173.90, expected: "8347" },
    { cart: "1x Amur Cherry", to: "Stockton CA 95210", tier: "Far", upsTotal: 219.88, expected: "10554" },
    { cart: "4x Eastern Redbud", to: "Albany NY 12211", tier: "Near", upsTotal: 26.86, expected: "1504" },
    { cart: "4x Eastern Redbud", to: "Salt Lake City UT 84111", tier: "Far", upsTotal: 65.71, expected: "3154" },
  ];

  for (const testCase of CASES) {
    it(`${testCase.cart} to ${testCase.to} (${testCase.tier})`, () => {
      const rates = applyPricing(
        [{ serviceCode: "03", serviceName: "UPS Ground", totalCharges: testCase.upsTotal, currency: "USD" }],
        // Production has Ground enabled with the no-tier fallback adjustment,
        // and no floor or handling fee.
        [service({ percentAdjust: -0.44 })],
        SETTINGS,
        "USD",
        TIERS[testCase.tier],
      );
      expect(rates[0]!.total_price).toBe(testCase.expected);
    });
  }
});
