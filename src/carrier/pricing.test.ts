import { describe, expect, it } from "vitest";
import { applyPricing } from "./quote.js";
import type { ServiceConfig, Settings } from "../config/repo.js";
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

  it("passes delivery estimates through in Shopify's date format", () => {
    const rates = applyPricing(UPS_RATES, [service()], SETTINGS, "USD");

    expect(rates[0]!.min_delivery_date).toBe("2026-02-12 00:00:00 -0000");
    expect(rates[0]!.max_delivery_date).toBe("2026-02-12 00:00:00 -0000");
    expect(rates[0]!.description).toBe("4 business days in transit");
  });

  it("omits delivery dates when UPS gave none", () => {
    const rates = applyPricing(
      UPS_RATES,
      [service({ upsServiceCode: "02" })],
      SETTINGS,
      "USD",
    );
    expect(rates[0]!.min_delivery_date).toBeUndefined();
    expect(rates[0]!.description).toBeUndefined();
  });
});
