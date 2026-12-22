import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import {
  carrierPayload,
  resetDatabase,
  seedPlugBox,
  seedShop,
  upsRateResponse,
} from "./helpers.js";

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
    // Each plus the 550 per-box fee, which is a rule and so applies to all.
    expect(output.quotes.map((q: any) => q.rates[0].priceCents)).toEqual([6150, 5650, 5350, 10550]);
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
    expect(output.quotes[0].rates[0].priceCents).toBe(6150); // 5600 + 550 box fee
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

describe("rule reporting", () => {
  it("lists the rules that fired, with what each one moved", async () => {
    await seedPlugBox(shopId);

    const { output } = await callTool("quote", {
      items: [{ tag: "plug", quantity: 6, weightLb: 0.2, priceCents: 500 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const quote = output.quotes[0];
    expect(quote.rulesApplied.map((r: any) => [r.name, r.changedBy])).toEqual([
      ["Plug box flat rate", 1400],
      ["Handling", 0],
    ]);
    expect(quote.rates[0].priceCents).toBe(1400);
    // The plug box is priced by rule, so UPS never saw it.
    expect(quote.upsPublishedRate).toBeNull();
    expect(quote.boxes[0].upsPriced).toBe(false);
  });

  it("shows the free-shipping rule overriding the flat rate", async () => {
    await seedPlugBox(shopId);

    const { output } = await callTool("quote", {
      items: [{ tag: "plug", quantity: 10, weightLb: 0.2, priceCents: 500 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const names = output.quotes[0].rulesApplied.map((r: any) => r.name);
    expect(names).toContain("Plug box flat rate");
    expect(names).toContain("Plug free shipping");
    expect(output.quotes[0].rates[0].priceCents).toBe(0);
  });

  it("shows both halves of a mixed cart", async () => {
    await seedPlugBox(shopId);
    http.rating.body = upsRateResponse({ "03": 100 });

    const { output } = await callTool("quote", {
      items: [
        { tag: "small_tree", quantity: 1, weightLb: 5, priceCents: 9900 },
        { tag: "plug", quantity: 6, weightLb: 0.2, priceCents: 500 },
      ],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    const quote = output.quotes[0];
    expect(quote.upsPublishedRate).toBe(100);
    expect(quote.tierApplied).toBe("Near");
    // 5600 after the Near tier, + 550 for its box, + 1400 for the plug box.
    expect(quote.rates[0].priceCents).toBe(7550);
    expect(quote.boxes.map((b: any) => b.upsPriced)).toEqual([true, false]);
  });

  it("reports an empty rule list for a cart nothing matches", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await env.DB.prepare(`DELETE FROM pricing_rules WHERE shop_id = ?`).bind(shopId).run();

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "NY", zip: "12211", city: "Albany" }],
    });

    expect(output.quotes[0].rulesApplied).toEqual([]);
    expect(output.quotes[0].blockedBy).toBeNull();
    expect(output.quotes[0].rates[0].priceCents).toBe(5600);
  });

  it("names the blocking rule when one refuses the destination", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    // The seeded beetle rule only fires June to October; force the window open.
    await env.DB.prepare(
      `UPDATE pricing_rules SET active_from = NULL, active_to = NULL
       WHERE shop_id = ? AND name = 'Japanese beetle season restriction'`,
    ).bind(shopId).run();

    const { output } = await callTool("quote", {
      items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
      destinations: [{ state: "CA", zip: "95210", city: "Stockton" }],
    });

    const quote = output.quotes[0];
    expect(quote.rates).toEqual([]);
    expect(quote.blockedBy).toBe("Japanese beetle season restriction");
    expect(quote.blockReason).toContain("quarantine");
  });
});

describe("get_config pricing rules", () => {
  it("returns the rules table in full, with a readable summary per rule", async () => {
    const { output } = await callTool("get_config");

    const byName = Object.fromEntries(output.pricingRules.map((r: any) => [r.name, r]));
    expect(Object.keys(byName).sort()).toEqual([
      "Box packing fee",
      "Handling",
      "Japanese beetle season restriction",
      "Plug box flat rate",
      "Plug free shipping",
    ]);
    expect(byName["Plug box flat rate"].action).toBe("flat_per_box");
    expect(byName["Plug box flat rate"].actionValue).toBe(1400);
    expect(byName["Box packing fee"].enabled).toBe(true);
    expect(byName["Japanese beetle season restriction"].summary).toContain("06-01 to 10-31");
    expect(output.rulesHowItWorks.join(" ")).toContain("after packing, UPS and the destination tier");
  });

  it("says which boxes UPS prices", async () => {
    await seedPlugBox(shopId);
    const { output } = await callTool("get_config");

    const plugBox = output.boxes.find((b: any) => b.name === "Plug box 10x10x6");
    expect(plugBox.upsPriced).toBe(false);
    expect(output.boxes.filter((b: any) => b.upsPriced).length).toBeGreaterThan(0);
  });
});
