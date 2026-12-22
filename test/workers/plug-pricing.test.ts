import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoteShipment } from "../../src/carrier/quote.js";
import { loadQuoteDeps } from "../../src/carrier/deps.js";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase, seedShop, upsRateResponse } from "./helpers.js";

/**
 * Plugs priced by the flat rule, driven through the real carrier callback.
 *
 * The rule's arithmetic is covered in src/carrier/plugs.test.ts. What these
 * assert is the wiring: that plugs leave the packing input, never reach UPS,
 * are added on top of a woody price without passing through the tier, and that
 * the seasonal state restriction withholds rates entirely.
 */

const BASE = "https://worker.test";

/** Product ids, by what they are tagged. */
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
  await writeTags(env.DB, shopId, [
    { id: String(TREE), tags: ["small_tree"] },
    { id: String(PLUG), tags: ["plug"] },
  ]);
});

afterEach(() => vi.unstubAllGlobals());

interface Line {
  productId: number;
  quantity: number;
  /** Unit price in cents, as Shopify sends it. */
  priceCents: number;
  grams?: number;
}

function cart(lines: Line[], province = "NY", postalCode = "12211", city = "Albany") {
  return {
    rate: {
      origin: {
        country: "US",
        postal_code: "14212",
        province: "NY",
        city: "Buffalo",
        address1: "1 Buffalo Ave",
      },
      destination: {
        country: "US",
        postal_code: postalCode,
        province,
        city,
        address1: "100 Main St",
      },
      items: lines.map((line, index) => ({
        name: `Item ${index}`,
        sku: `SKU${index}`,
        quantity: line.quantity,
        grams: line.grams ?? 2268,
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

/** Through the HTTP callback, which is what Shopify actually calls. */
async function quote(payload: unknown): Promise<any> {
  const response = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  return (await response.json<any>()).rates;
}

/** Direct, for asserting on the internal plug breakdown. */
async function quoteDirect(payload: any) {
  const shop = { id: shopId, shopDomain: "test-shop.myshopify.com", apiVersion: "2026-10" };
  return quoteShipment(await loadQuoteDeps(env, shop, { liveTagLookup: false }), payload);
}

async function setSettings(fields: Record<string, unknown>) {
  const columns = Object.keys(fields).map((key) => `${key} = ?`).join(", ");
  await env.DB.prepare(`UPDATE settings SET ${columns} WHERE shop_id = ?`)
    .bind(...Object.values(fields), shopId)
    .run();
}

describe("plug-only carts", () => {
  it("charges the flat rate for $30 of plugs", async () => {
    const rates = await quote(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]));

    expect(rates).toHaveLength(1);
    expect(rates[0].total_price).toBe("1400");
    expect(rates[0].service_name).toBe("First Week of May - UPS");
    expect(rates[0].description).toBe("Tracking number provided");
  });

  it("ships free at exactly $49.00", async () => {
    const rates = await quote(cart([{ productId: PLUG, quantity: 1, priceCents: 4900 }]));
    expect(rates[0].total_price).toBe("0");
  });

  it("ships free at $120", async () => {
    const rates = await quote(cart([{ productId: PLUG, quantity: 4, priceCents: 3000 }]));
    expect(rates[0].total_price).toBe("0");
  });

  it("never calls UPS at all", async () => {
    // Not merely "does not use the UPS answer" -- it must not spend the call.
    await quote(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]));

    expect(http.ratingCalls).toHaveLength(0);
    // Not even a UPS token: /security/v1/oauth/token is UPS, as distinct from
    // Shopify's /admin/oauth/access_token, which the tag lookup legitimately uses.
    expect(http.calls.filter((c) => c.url.includes("/security/v1/oauth/token"))).toHaveLength(0);
  });

  it("never falls back, even with UPS returning errors", async () => {
    http.rating.status = 500;
    const result = await quoteDirect(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]));

    expect(result.fallbackUsed).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.rates[0]!.total_price).toBe("1400");
  });

  it("packs nothing, because plugs left the packing input", async () => {
    const result = await quoteDirect(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]));

    expect(result.packing.boxes).toEqual([]);
    expect(result.packages).toEqual([]);
    expect(result.plug).toMatchObject({ hasPlugs: true, hasWoody: false, chargeCents: 1400 });
  });

  it("is untouched by tiers, minimum price and the handling fee", async () => {
    await setSettings({ handling_fee_cents: 500 });
    await env.DB.prepare(
      `UPDATE service_config SET min_price_cents = 9999, percent_adjust = -0.9
       WHERE shop_id = ? AND ups_service_code = '03'`,
    ).bind(shopId).run();

    const rates = await quote(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]));
    expect(rates[0].total_price).toBe("1400");
  });
});

describe("mixed carts", () => {
  beforeEach(() => {
    http.rating.body = upsRateResponse({ "03": 100 });
  });

  it("adds the plug charge to the woody UPS price and renames the rate", async () => {
    const rates = await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );

    // Woody: $100 published x Near 56% = 5600. Plus the 1400 flat plug charge.
    expect(rates[0].total_price).toBe("7000");
    expect(rates[0].service_name).toBe(
      "Trees & shrubs: first full week of April / Plugs: first week of May - UPS",
    );
    expect(rates[0].description).toBe("Tracking number provided");
  });

  it("adds nothing when the plug side is over the threshold", async () => {
    const rates = await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 2, priceCents: 3000 },
      ]),
    );
    expect(rates[0].total_price).toBe("5600");
  });

  it("does not count tree value toward the plug threshold", async () => {
    // $200 of trees next to $30 of plugs: the plug subtotal is still $30, so
    // the flat rate still applies. The threshold is about plug volume, not
    // order value.
    const result = await quoteDirect(
      cart([
        { productId: TREE, quantity: 2, priceCents: 10_000 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );

    expect(result.plug.subtotalCents).toBe(3000);
    expect(result.plug.chargeCents).toBe(1400);
  });

  it("packs only the woody items", async () => {
    const result = await quoteDirect(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );

    const packed = result.packing.boxes.flatMap((box) => box.contents.map((u) => u.tag));
    expect(packed).toEqual(["small_tree"]);
    expect(packed).not.toContain("plug");
  });

  it("sends only the woody boxes to UPS", async () => {
    await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 20, priceCents: 100 },
      ]),
    );

    expect(http.ratingCalls).toHaveLength(1);
    const packages = http.ratingCalls[0]!.body.RateRequest.Shipment.Package;
    expect(Array.isArray(packages) ? packages.length : 1).toBe(1);
  });

  it("still adds the plug charge when UPS fails and the fallback is used", async () => {
    http.rating.status = 500;
    const rates = await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );

    // One fallback box at the seeded $25/box, plus the 1400 plug charge. (The
    // live shop runs $50/box; the figure here is whatever the schema default is.)
    // A UPS outage must not quietly drop a charge that never depended on UPS.
    expect(rates[0].total_price).toBe("3900");
    expect(rates[0].service_name).toBe(
      "Trees & shrubs: first full week of April / Plugs: first week of May - UPS",
    );
  });

  it("adds the plug charge after the tier, not through it", async () => {
    // Far is 48%: 4800 woody + 1400 plug. If the charge went through the tier
    // it would be (10000 + 1400) x 0.48 = 5472.
    const rates = await quote(
      cart(
        [
          { productId: TREE, quantity: 1, priceCents: 9900 },
          { productId: PLUG, quantity: 6, priceCents: 500 },
        ],
        "TX",
        "75201",
        "Dallas",
      ),
    );
    expect(rates[0].total_price).toBe("6200");
  });

  it("adds the plug charge after the minimum price floor and handling fee", async () => {
    await setSettings({ handling_fee_cents: 300 });
    await env.DB.prepare(
      `UPDATE service_config SET min_price_cents = 8000 WHERE shop_id = ? AND ups_service_code = '03'`,
    ).bind(shopId).run();

    const rates = await quote(
      cart([
        { productId: TREE, quantity: 1, priceCents: 9900 },
        { productId: PLUG, quantity: 6, priceCents: 500 },
      ]),
    );
    // max(5600, 8000) + 300 handling = 8300, then + 1400 plug.
    expect(rates[0].total_price).toBe("9700");
  });
});

describe("woody-only carts are untouched", () => {
  it("prices and names exactly as before the plug rule existed", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await env.DB.prepare(
      `UPDATE service_config SET display_name = 'First Full Week Of April - UPS'
       WHERE shop_id = ? AND ups_service_code = '03'`,
    ).bind(shopId).run();

    const rates = await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }]));

    expect(rates[0].total_price).toBe("5600");
    expect(rates[0].service_name).toBe("First Full Week Of April - UPS");
    expect(rates[0].service_code).toBe("UPS_03");
  });

  it("reports no plug side at all", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    const result = await quoteDirect(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }]));

    expect(result.plug.hasPlugs).toBe(false);
    expect(result.plug.chargeCents).toBe(1400); // computed but never applied
    expect(result.rates[0]!.total_price).toBe("5600");
  });
});

describe("seasonal shipping restriction (shop-wide)", () => {
  beforeEach(async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
  });

  describe("when on", () => {
    beforeEach(() => setSettings({ state_restriction_enabled: 1 }));

    it("returns no rates for plugs to a closed state", async () => {
      const rates = await quote(
        cart([{ productId: PLUG, quantity: 6, priceCents: 500 }], "CA", "95210", "Stockton"),
      );
      expect(rates).toEqual([]);
    });

    it("returns no rates for TREES ONLY to a closed state", async () => {
      // The correction that distinguishes this from a plug rule: past the
      // cutoff the store ships nothing to these states, not just plugs.
      const rates = await quote(
        cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"),
      );
      expect(rates).toEqual([]);
    });

    it("returns no rates for a mixed cart to a closed state", async () => {
      const rates = await quote(
        cart(
          [
            { productId: TREE, quantity: 1, priceCents: 9900 },
            { productId: PLUG, quantity: 6, priceCents: 500 },
          ],
          "CA",
          "95210",
          "Stockton",
        ),
      );
      expect(rates).toEqual([]);
    });

    it("explains why, so an empty checkout is diagnosable", async () => {
      const result = await quoteDirect(
        cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"),
      );
      expect(result.stateBlocked).toContain("CA");
      expect(result.stateBlocked).toContain("outside the current shipping area");
      expect(result.error).toBe(result.stateBlocked);
    });

    it("prices normally to an open state", async () => {
      await setSettings({ allowed_shipping_states_json: JSON.stringify(["NY", "PA"]) });

      expect((await quote(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }])))[0].total_price)
        .toBe("1400");
      expect((await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }])))[0].total_price)
        .toBe("5600");
    });

    it("spends no UPS call and no Shopify tag lookup on a closed destination", async () => {
      // The check runs before everything, so a closed destination costs nothing.
      await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"));

      expect(http.ratingCalls).toHaveLength(0);
      expect(http.calls.filter((c) => c.url.includes("/security/v1/oauth/token"))).toHaveLength(0);
      expect(http.graphqlCalls).toHaveLength(0);
    });

    it("closes a state that has a pricing tier but is not in the shipping list", async () => {
      // Far covers TX; the seasonal list does not. The restriction wins.
      const rates = await quote(
        cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "TX", "75201", "Dallas"),
      );
      expect(rates).toEqual([]);
    });

    it("follows an edited allow-list", async () => {
      await setSettings({ allowed_shipping_states_json: JSON.stringify(["CA"]) });

      expect(
        (await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton")))[0]
          .total_price,
      ).toBe("4800");
      expect(await quote(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }]))).toEqual([]);
    });
  });

  describe("when off", () => {
    it("prices plugs to any state", async () => {
      const rates = await quote(
        cart([{ productId: PLUG, quantity: 6, priceCents: 500 }], "CA", "95210", "Stockton"),
      );
      expect(rates[0].total_price).toBe("1400");
    });

    it("prices trees to any state that has a tier", async () => {
      const rates = await quote(
        cart([{ productId: TREE, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton"),
      );
      expect(rates[0].total_price).toBe("4800");
    });

    it("is the default on a fresh install", async () => {
      const { getSettings } = await import("../../src/config/repo.js");
      expect((await getSettings(env.DB, shopId)).stateRestrictionEnabled).toBe(false);
    });
  });
});

describe("settings", () => {
  it("defaults to the agreed figures and the restriction off", async () => {
    const { getSettings } = await import("../../src/config/repo.js");
    const settings = await getSettings(env.DB, shopId);

    expect(settings.plugFlatRateCents).toBe(1400);
    expect(settings.plugFreeThresholdCents).toBe(4900);
    expect(settings.plugTag).toBe("plug");
    expect(settings.plugDisplayName).toBe("First Week of May - UPS");
    expect(settings.stateRestrictionEnabled).toBe(false);
    expect(settings.allowedShippingStates).toHaveLength(31);
    expect(settings.allowedShippingStates).toContain("NY");
    expect(settings.allowedShippingStates).not.toContain("CA");
  });

  it("round-trips through the admin API", async () => {
    const login = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    const cookie = (login.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";

    const { getSettings } = await import("../../src/config/repo.js");
    const current = await getSettings(env.DB, shopId);

    const response = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        ...current,
        plugFlatRateCents: 1600,
        plugFreeThresholdCents: 6000,
        stateRestrictionEnabled: true,
        allowedShippingStates: [" ny ", "pa", "NY", "bogus"],
      }),
    });
    expect(response.status).toBe(200);

    const saved = (await response.json<any>()).settings;
    expect(saved.plugFlatRateCents).toBe(1600);
    expect(saved.plugFreeThresholdCents).toBe(6000);
    expect(saved.stateRestrictionEnabled).toBe(true);
    // Normalised, deduped, and the unparseable entry dropped.
    expect(saved.allowedShippingStates).toEqual(["NY", "PA"]);
  });

  it("refuses to store an empty allow-list, which would close the store entirely", async () => {
    const login = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    const cookie = (login.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    const { getSettings } = await import("../../src/config/repo.js");

    const response = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...(await getSettings(env.DB, shopId)), allowedShippingStates: [] }),
    });

    expect((await response.json<any>()).settings.allowedShippingStates).toHaveLength(31);
  });
});
