import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { carrierPayload, resetDatabase, seedShop, upsRateResponse } from "./helpers.js";

/**
 * The MCP tools, driven through the real HTTP endpoint.
 *
 * The test that matters here is the equivalence one: the same cart and
 * destination sent through the Shopify carrier callback and through the `quote`
 * tool must produce the same rates. Anything weaker just restates the
 * implementation, and the whole value of the tool is that its answer is not an
 * approximation of what checkout will say.
 */

const BASE = "https://worker.test";
const SECRET = "test-mcp-secret-0123456789abcdef";

let shopId: number;
let callbackToken: string;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId, callbackToken } = await seedShop());
  await writeTags(env.DB, shopId, [
    { id: "222", tags: ["small_tree"] },
    { id: "333", tags: ["plug"] },
  ]);
  // Production has a blank origin override; these tests need a usable one.
  await env.DB.prepare(`UPDATE settings SET origin_json = ? WHERE shop_id = ?`)
    .bind(
      JSON.stringify({ city: "Buffalo", province: "NY", postalCode: "14212", country: "US" }),
      shopId,
    )
    .run();
});

afterEach(() => vi.unstubAllGlobals());

/** Call a tool and return its parsed output. */
async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const response = await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.json<any>();
  return {
    isError: body.result.isError === true,
    text: body.result.content[0].text,
    output: body.result.isError ? null : JSON.parse(body.result.content[0].text),
  };
}

describe("quote matches the carrier callback", () => {
  it("returns the same rates for the same cart and destination", async () => {
    http.rating.body = upsRateResponse({ "03": 109.62 });

    // Through Shopify's callback, exactly as checkout would.
    const payload = carrierPayload([{ productId: 222, quantity: 1, grams: 2268 }]);
    payload.rate.origin = {
      country: "US",
      postal_code: "14212",
      province: "NY",
      city: "Buffalo",
      address1: "",
    };
    payload.rate.destination.province = "NY";
    payload.rate.destination.postal_code = "12211";
    payload.rate.destination.city = "Albany";
    payload.rate.destination.address1 = "";

    const callbackResponse = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const callbackRates = (await callbackResponse.json<any>()).rates;

    // Through the MCP tool.
    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 2268 / 453.59237 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const toolRates = output.quotes[0].rates.map((rate: any) => ({
      service_name: rate.serviceName,
      service_code: rate.serviceCode,
      total_price: String(rate.priceCents),
      currency: "USD",
      description: rate.description ?? undefined,
    }));

    expect(toolRates).toEqual(callbackRates);
  });

  it("writes no rate_log row, so it cannot skew the calibration record", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    // Give any stray waitUntil a chance to land before asserting absence.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_log WHERE shop_id = ?`)
      .bind(shopId)
      .first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

describe("quote", () => {
  it("applies the right tier per destination in one call", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [
        { state: "NY", zip: "12211", city: "Albany" },
        { state: "NC", zip: "27601", city: "Raleigh" },
        { state: "TX", zip: "75201", city: "Dallas" },
        { state: "AK", zip: "99501", city: "Anchorage" },
      ],
    });

    expect(output.quotes.map((q: any) => q.tierApplied)).toEqual(["Near", "Mid", "Far", null]);
    // Near 56%, Mid 51%, Far 48% of the $100 published rate. Alaska is in no
    // tier, so it falls through to the service's own percentAdjust, which a
    // fresh install seeds at 0 — hence the full $100, not a tiered discount.
    expect(output.quotes.map((q: any) => q.rates[0].priceCents)).toEqual([5600, 5100, 4800, 10000]);
  });

  it("preserves destination order under concurrency", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    const zips = ["12211", "27601", "75201", "95210", "84111", "02116"];

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: zips.map((zip) => ({ ...zipPlace(zip), zip })),
    });

    expect(output.quotes.map((q: any) => q.destination.zip)).toEqual(zips);
  });

  it("reports the boxes, weights and raw UPS rate behind the price", async () => {
    http.rating.body = upsRateResponse({ "03": 109.62 });

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const quote = output.quotes[0];
    expect(quote.upsPublishedRate).toBe(109.62);
    expect(quote.tierPercentAdjust).toBe(-0.44);
    expect(quote.boxes[0].name).toBeTruthy();
    expect(quote.boxes[0].contents).toEqual(["small_tree"]);
    expect(quote.boxes[0].billableWeightLb).toBeGreaterThan(0);
    expect(quote.fallbackUsed).toBe(false);
  });

  it("reports the fallback when UPS fails, rather than inventing a rate", async () => {
    http.rating.status = 500;

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].fallbackUsed).toBe(true);
    expect(output.quotes[0].tierApplied).toBeNull();
    expect(output.quotes[0].error).toBeTruthy();
  });

  it("surfaces an incomplete origin verbatim, with the fix named", async () => {
    await env.DB.prepare(`UPDATE settings SET origin_json = '{}' WHERE shop_id = ?`)
      .bind(shopId)
      .run();

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].error).toContain("Origin address is incomplete");
    expect(output.quotes[0].error).toContain("Origin override");
  });

  it("quotes a real product by id, using its cached Shopify tags", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const { output } = await callTool("quote", {
      items: [{ productId: "222", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].boxes[0].contents).toEqual(["small_tree"]);
    expect(output.quotes[0].rates[0].priceCents).toBe(5600);
  });
});

describe("quote input validation", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["no items", { items: [], destinations: [{ state: "NY", zip: "1", city: "Albany" }] }, "non-empty"],
    [
      "an item naming neither tag nor productId",
      { items: [{ quantity: 1, weightLb: 5 }], destinations: [{ state: "NY", zip: "1", city: "Albany" }] },
      "either a tag or a productId",
    ],
    [
      "an item naming both",
      {
        items: [{ tag: "small_tree", productId: "222", quantity: 1, weightLb: 5 }],
        destinations: [{ state: "NY", zip: "1", city: "Albany" }],
      },
      "pick one",
    ],
    [
      "a bad state code",
      {
        items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
        destinations: [{ state: "New York", zip: "12211", city: "Albany" }],
      },
      "two-letter code",
    ],
    [
      "a missing zip",
      {
        items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
        destinations: [{ state: "NY", city: "Albany" }],
      },
      "zip is required",
    ],
    [
      "zero quantity",
      {
        items: [{ tag: "small_tree", quantity: 0, weightLb: 5 }],
        destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
      },
      "positive integer",
    ],
    [
      "a missing weight",
      {
        items: [{ tag: "small_tree", quantity: 1 }],
        destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
      },
      "pounds",
    ],
  ];

  for (const [name, args, expected] of cases) {
    it(`rejects ${name}`, async () => {
      const { isError, text } = await callTool("quote", args);
      expect(isError).toBe(true);
      expect(text).toContain(expected);
    });
  }

  it("rejects a destination with no city, as the pipeline would", async () => {
    const { isError, text } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "TX", zip: "75201" }],
    });

    expect(isError).toBe(true);
    expect(text).toContain("city is required");
  });

  it("rejects more destinations than it will spend UPS calls on", async () => {
    const { isError, text } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: Array.from({ length: 21 }, () => ({ state: "NY", zip: "12211", city: "Albany" })),
    });

    expect(isError).toBe(true);
    expect(text).toContain("at most 20");
    expect(text).toContain("real UPS API call");
  });

  it("makes no UPS call at all when input is rejected", async () => {
    await callTool("quote", { items: [], destinations: [] });
    expect(http.ratingCalls).toHaveLength(0);
  });
});

describe("get_config", () => {
  it("reports tiers, services, boxes and tags", async () => {
    const { output } = await callTool("get_config");

    expect(output.pricingTiers.map((t: any) => t.name)).toEqual(["Near", "Mid", "Far"]);
    expect(output.statesWithNoTier).toEqual(["AK", "HI"]);
    expect(output.services.find((s: any) => s.upsServiceCode === "03").upsServiceName)
      .toBe("UPS Ground");
    expect(output.boxes.length).toBeGreaterThan(0);
    expect(output.shippingTags).toContain("small_tree");
  });

  it("never leaks the carrier callback token or the UPS bearer token", async () => {
    // callback_token authorises the carrier endpoint and kv_cache holds the UPS
    // token. Neither is configuration, and a row dump would have leaked both.
    const { text } = await callTool("get_config");

    expect(text).not.toContain(callbackToken);
    expect(text.toLowerCase()).not.toContain("callback_token");
    expect(text.toLowerCase()).not.toContain("callbacktoken");
    expect(text).not.toContain("test-token");
  });

  it("flags a blank origin override, which breaks synthetic quotes", async () => {
    await env.DB.prepare(`UPDATE settings SET origin_json = '{}' WHERE shop_id = ?`)
      .bind(shopId)
      .run();

    const { output } = await callTool("get_config");
    expect(output.settings.originIsBlank).toBe(true);
  });

  it("says where prices are changed, since this connector cannot", async () => {
    const { output } = await callTool("get_config");
    expect(output.notes.join(" ")).toContain("/admin/");
  });
});

/** Minimal zip-to-place map for the ordering test. */
function zipPlace(zip: string): { state: string; city: string } {
  return (
    {
      "12211": { state: "NY", city: "Albany" },
      "27601": { state: "NC", city: "Raleigh" },
      "75201": { state: "TX", city: "Dallas" },
      "95210": { state: "CA", city: "Stockton" },
      "84111": { state: "UT", city: "Salt Lake City" },
      "02116": { state: "MA", city: "Boston" },
    }[zip] ?? { state: "NY", city: "Albany" }
  );
}

describe("plug reporting", () => {
  it("reports the plug working separately from the UPS and box figures", async () => {
    const { output } = await callTool("quote", {
      items: [{ tag: "plug", quantity: 6, weightLb: 0.2, priceCents: 500 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const quote = output.quotes[0];
    expect(quote.plugs).toEqual({
      subtotalCents: 3000,
      freeThresholdCents: 4900,
      freeThresholdMet: false,
      chargeCents: 1400,
      mixedWithWoody: false,
    });
    // Nothing from the UPS side, because the plug path never goes there.
    expect(quote.upsPublishedRate).toBeNull();
    expect(quote.tierApplied).toBeNull();
    expect(quote.boxes).toEqual([]);
    expect(quote.rates[0].priceCents).toBe(1400);
  });

  it("reports the threshold being met", async () => {
    const { output } = await callTool("quote", {
      items: [{ tag: "plug", quantity: 1, weightLb: 0.2, priceCents: 4900 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].plugs).toMatchObject({ freeThresholdMet: true, chargeCents: 0 });
    expect(output.quotes[0].rates[0].priceCents).toBe(0);
  });

  it("shows both halves of a mixed cart", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const { output } = await callTool("quote", {
      items: [
        { tag: "small_tree", quantity: 1, weightLb: 5, priceCents: 9900 },
        { tag: "plug", quantity: 6, weightLb: 0.2, priceCents: 500 },
      ],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const quote = output.quotes[0];
    expect(quote.plugs).toMatchObject({ subtotalCents: 3000, chargeCents: 1400, mixedWithWoody: true });
    expect(quote.upsPublishedRate).toBe(100);
    expect(quote.tierApplied).toBe("Near");
    // 5600 woody + 1400 plug, and the boxes hold only the tree.
    expect(quote.rates[0].priceCents).toBe(7000);
    expect(quote.boxes.flatMap((b: any) => b.contents)).toEqual(["small_tree"]);
  });

  it("reports null plugs for a woody-only cart", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].plugs).toBeNull();
    expect(output.quotes[0].stateBlocked).toBeNull();
  });

  it("reports a seasonal state block as the reason for no rates", async () => {
    await env.DB.prepare(
      `UPDATE settings SET state_restriction_enabled = 1 WHERE shop_id = ?`,
    ).bind(shopId).run();

    // Trees, not plugs: the restriction is shop-wide.
    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "CA", zip: "95210", city: "Stockton" }],
    });

    const quote = output.quotes[0];
    expect(quote.rates).toEqual([]);
    expect(quote.stateBlocked).toContain("CA");
    expect(quote.stateBlocked).toContain("seasonal shipping restriction");
  });
});

describe("get_config plug settings", () => {
  it("restates the plug rule rather than leaving loose settings keys", async () => {
    const { output } = await callTool("get_config");

    expect(output.plugPricing).toMatchObject({
      tag: "plug",
      flatRateCents: 1400,
      freeThresholdCents: 4900,
      displayName: "First Week of May - UPS",
    });
    expect(output.plugPricing.howItWorks).toContain("skip box packing and UPS");

    // Reported separately, because it is not a plug rule.
    expect(output.shippingRestriction.enabled).toBe(false);
    expect(output.shippingRestriction.allowedStates).toHaveLength(31);
    expect(output.shippingRestriction.howItWorks).toContain("ships anywhere");
  });
});
