import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadQuoteDeps } from "../../src/carrier/deps.js";
import { quoteShipment } from "../../src/carrier/quote.js";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase, seedPlugBox, seedShop, upsRateResponse } from "./helpers.js";

/**
 * The seeded rules, end to end through the carrier callback.
 *
 * The arithmetic lives in src/carrier/rules.test.ts and the "do the rules
 * reproduce the old prices" question is answered by pricing-snapshot.test.ts.
 * What is here is the wiring: that a rule row reaches a real quote, that the
 * box fee lands per box and after the tier, and that the season gate opens and
 * closes on the right dates.
 */

const BASE = "https://worker.test";
const BIG = 111;
const TREE = 222;
const PLUG = 333;

let shopId: number;
let callbackToken: string;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId, callbackToken } = await seedShop());
  await seedPlugBox(shopId);
  await writeTags(env.DB, shopId, [
    { id: String(BIG), tags: ["big_tree"] },
    { id: String(TREE), tags: ["small_tree"] },
    { id: String(PLUG), tags: ["plug"] },
  ]);
  http.rating.body = upsRateResponse({ "03": 100 });
});

afterEach(() => vi.unstubAllGlobals());

interface Line {
  productId: number;
  quantity: number;
  priceCents: number;
}

function cart(lines: Line[], province = "NY", postalCode = "12211", city = "Albany") {
  return {
    rate: {
      origin: { country: "US", postal_code: "14212", province: "NY", city: "Buffalo", address1: "1 Buffalo Ave" },
      destination: { country: "US", postal_code: postalCode, province, city, address1: "100 Main St" },
      items: lines.map((line, index) => ({
        name: `Item ${index}`,
        sku: `SKU${index}`,
        quantity: line.quantity,
        grams: 2268,
        price: line.priceCents,
        vendor: "Nursery",
        requires_shipping: true,
        taxable: true,
        fulfillment_service: "manual",
        properties: null,
        product_id: line.productId,
        variant_id: 1000 + index,
      })),
      currency: "USD",
      locale: "en",
    },
  };
}

async function quote(payload: unknown): Promise<any[]> {
  const response = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  return (await response.json<any>()).rates;
}

/** Direct, with a fixed clock, for the season tests. */
async function quoteAt(payload: any, now: Date) {
  return quoteShipment(
    await loadQuoteDeps(
      env,
      { id: shopId, shopDomain: "test-shop.myshopify.com", apiVersion: "2026-10" },
      { liveTagLookup: false },
    ).then((deps) => ({ ...deps, now })),
    payload,
  );
}

const enableRule = (name: string, on = true) =>
  env.DB.prepare(`UPDATE pricing_rules SET enabled = ? WHERE shop_id = ? AND name = ?`)
    .bind(on ? 1 : 0, shopId, name)
    .run();

describe("box packing fee", () => {
  it("is on by default and adds exactly 550 for one box", async () => {
    expect((await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }])))[0].total_price)
      .toBe("6150");
  });

  it("adds nothing once switched off", async () => {
    await enableRule("Box packing fee", false);
    expect((await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }])))[0].total_price)
      .toBe("5600");
  });

  it("adds exactly 1100 for two boxes", async () => {
    // Three big_trees need two boxes: the Big Box loadout permits two.
    const result = await quoteAt(cart([{ productId: BIG, quantity: 3, priceCents: 9900 }]), new Date("2026-12-21T16:00:00Z"));
    expect(result.packing.boxes).toHaveLength(2);
    expect(result.rates[0]!.total_price).toBe("6700");
  });

  it("is never multiplied by the destination tier", async () => {
    // Far is 48%. The fee is added AFTER, so 4800 + 550, not (10000+550) x 0.48.
    const rates = await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"));
    expect(rates[0].total_price).toBe("5350");
  });

  it("leaves a plug-only cart alone, having no UPS-priced box to charge for", async () => {
    expect((await quote(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }])))[0].total_price)
      .toBe("1400");
  });

  it("charges a mixed cart once, for the woody box only", async () => {
    const rates = await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );
    // 5600 woody + 550 for its one box + 1400 plug box. The plug box is not
    // UPS-priced, so the wildcard fee skips it.
    expect(rates[0].total_price).toBe("7550");
  });
});

describe("plug rules", () => {
  it("charge once per order, however many boxes the plugs take", async () => {
    // 21 cheap plugs: two boxes at 20 per box, still under the $49 threshold.
    // set_price replaces the amount, so the second box adds nothing.
    const result = await quoteAt(
      cart([{ productId: PLUG, quantity: 21, priceCents: 200 }]),
      new Date("2026-12-21T16:00:00Z"),
    );
    expect(result.packing.boxes).toHaveLength(2);
    expect(result.rates[0]!.total_price).toBe("1400");
  });

  it("charge the same for one box as for five", async () => {
    const one = await quoteAt(
      cart([{ productId: PLUG, quantity: 5, priceCents: 200 }]),
      new Date("2026-12-21T16:00:00Z"),
    );
    const many = await quoteAt(
      cart([{ productId: PLUG, quantity: 100, priceCents: 40 }]),
      new Date("2026-12-21T16:00:00Z"),
    );
    expect(many.packing.boxes.length).toBeGreaterThan(one.packing.boxes.length);
    expect(many.rates[0]!.total_price).toBe(one.rates[0]!.total_price);
    expect(one.rates[0]!.total_price).toBe("1400");
  });

  it("go free once the plug subtotal reaches the threshold", async () => {
    expect((await quote(cart([{ productId: PLUG, quantity: 10, priceCents: 500 }])))[0].total_price)
      .toBe("0");
  });

  it("count only plug lines toward the threshold", async () => {
    const rates = await quote(
      cart([
        { productId: TREE, quantity: 2, priceCents: 10_000 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );
    // $200 of trees does not make the plugs free: 5600 woody + 550 box fee
    // + 1400 plugs.
    expect(rates[0].total_price).toBe("7550");
  });
});

describe("Japanese beetle season restriction", () => {
  const JUL_1 = new Date("2026-07-01T16:00:00Z");
  const DEC_21 = new Date("2026-12-21T16:00:00Z");

  it("blocks a quarantine state on July 1", async () => {
    const result = await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), JUL_1);
    expect(result.rates).toEqual([]);
    expect(result.rules.blockedBy?.name).toBe("Japanese beetle season restriction");
  });

  it("blocks plugs there too, and a mixed cart", async () => {
    for (const lines of [
      [{ productId: PLUG, quantity: 6, priceCents: 500 }],
      [
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ],
    ]) {
      const result = await quoteAt(cart(lines, "CA", "95210", "Stockton"), JUL_1);
      expect(result.rates).toEqual([]);
    }
  });

  it("allows an in-season state on July 1", async () => {
    const result = await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }]), JUL_1);
    expect(result.rates[0]!.total_price).toBe("6150"); // 5600 + 550 box fee
  });

  it("allows a quarantine state on December 21, outside the window", async () => {
    const result = await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), DEC_21);
    expect(result.rates[0]!.total_price).toBe("5350"); // Far 4800 + 550 box fee
  });

  it("spends no UPS call on a blocked cart", async () => {
    await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), JUL_1);
    expect(http.ratingCalls).toHaveLength(0);
  });

  it("works with a wrap-around window", async () => {
    await env.DB.prepare(
      `UPDATE pricing_rules SET active_from = '11-01', active_to = '05-31'
       WHERE shop_id = ? AND name = 'Japanese beetle season restriction'`,
    ).bind(shopId).run();

    // Now December is inside the window and July is outside: the reverse.
    expect((await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), DEC_21)).rates)
      .toEqual([]);
    expect((await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), JUL_1)).rates[0]!.total_price)
      .toBe("5350");
  });

  it("does nothing while disabled", async () => {
    await enableRule("Japanese beetle season restriction", false);
    const result = await quoteAt(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"), JUL_1);
    expect(result.rates[0]!.total_price).toBe("5350"); // Far 4800 + 550 box fee
  });
});

describe("rule bookkeeping", () => {
  it("lists every rule that fired, in order", async () => {
    const result = await quoteAt(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
      new Date("2026-12-21T16:00:00Z"),
    );

    expect(result.rules.applied.map((r) => [r.name, r.deltaCents])).toEqual([
      ["Plug box flat rate", 1400],
      ["Box packing fee", 550],
      ["Handling", 0],
    ]);
  });

  it("reorders when priorities change", async () => {
    await env.DB.prepare(
      `UPDATE pricing_rules SET priority = 5 WHERE shop_id = ? AND name = 'Plug free shipping'`,
    ).bind(shopId).run();

    // Free now runs BEFORE the flat rate, so the flat rate wins.
    const result = await quoteAt(
      cart([{ productId: PLUG, quantity: 10, priceCents: 500 }]),
      new Date("2026-12-21T16:00:00Z"),
    );
    expect(result.rates[0]!.total_price).toBe("1400");
  });
});

describe("admin API", () => {
  async function login(): Promise<string> {
    const response = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    return (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  }

  const baseRule = {
    id: 0,
    name: "Test",
    enabled: true,
    priority: 50,
    notes: null,
    scope: "order" as const,
    scopeValue: null,
    statesIn: null,
    statesNotIn: null,
    tiersIn: null,
    activeFrom: null,
    activeTo: null,
    subtotalMinCents: null,
    subtotalMaxCents: null,
    action: "flat_per_order" as const,
    actionValue: 100,
    displayNameOverride: null,
  };

  async function put(rules: unknown[]): Promise<Response> {
    return SELF.fetch(`${BASE}/api/admin/pricing-rules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: await login() },
      body: JSON.stringify(rules),
    });
  }

  it("returns the rules with the rest of the config", async () => {
    const response = await SELF.fetch(`${BASE}/api/admin/config`, {
      headers: { Cookie: await login() },
    });
    const body = await response.json<any>();
    expect(body.pricingRules.map((r: any) => r.name)).toContain("Plug box flat rate");
    expect(body.ruleActions).toContain("flat_per_box");
  });

  it("saves an edited table", async () => {
    const response = await put([{ ...baseRule, name: "Surcharge", actionValue: 250 }]);
    expect(response.status).toBe(200);

    const saved = (await response.json<any>()).pricingRules;
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe("Surcharge");
    expect(saved[0].actionValue).toBe(250);
  });

  const rejected: Array<[string, Record<string, unknown>, string]> = [
    ["an unknown scope", { scope: "galaxy" }, "unknown scope"],
    ["an unknown action", { action: "teleport" }, "unknown action"],
    ["a box rule with no box", { scope: "box", scopeValue: "" }, "needs a box to act on"],
    ["a tag rule with no tag", { scope: "tag", scopeValue: null }, "needs a tag to act on"],
    ["a percent given as a whole number", { action: "percent", actionValue: 10 }, "takes a fraction"],
    ["a malformed date", { activeFrom: "June", activeTo: "10-31" }, "must be MM-DD"],
    ["half a date window", { activeFrom: "06-01" }, "both ends, or neither"],
    ["a bad state code", { statesIn: ["New York"] }, "not a two-letter state code"],
    ["both state conditions at once", { statesIn: ["NY"], statesNotIn: ["CA"] }, "not both"],
    ["an impossible subtotal range", { subtotalMinCents: 900, subtotalMaxCents: 100 }, "above its maximum"],
    ["no name", { name: "  " }, "needs a name"],
  ];

  for (const [label, override, expected] of rejected) {
    it(`refuses ${label}`, async () => {
      const response = await put([{ ...baseRule, ...override }]);
      expect(response.status).toBe(400);
      expect((await response.json<any>()).error).toContain(expected);
    });
  }

  it("writes nothing when a rule is rejected", async () => {
    const before = await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: await login() } });
    const beforeCount = (await before.json<any>()).pricingRules.length;

    await put([{ ...baseRule, action: "teleport" }]);

    const after = await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: await login() } });
    expect((await after.json<any>()).pricingRules).toHaveLength(beforeCount);
  });

  it("requires a session", async () => {
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-rules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([]),
    });
    expect(response.status).toBe(401);
  });

  it("reports each rule's effect on the preview endpoint", async () => {
    const response = await SELF.fetch(`${BASE}/api/admin/test-rate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: await login() },
      body: JSON.stringify({
        items: [{ tag: "small_tree", quantity: 1, weightLb: 5, priceCents: 9900 }],
        origin: { city: "Buffalo", province: "NY", postal_code: "14212", country: "US" },
        destination: { city: "Albany", province: "NY", postal_code: "12211", country: "US" },
      }),
    });

    const body = await response.json<any>();
    expect(body.rules.applied.map((r: any) => [r.name, r.deltaCents])).toEqual([
      ["Box packing fee", 550],
      ["Handling", 0],
    ]);
    expect(Number(body.rates[0].total_price)).toBe(6150);
  });
});
