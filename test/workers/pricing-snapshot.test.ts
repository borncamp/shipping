import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase, seedShop, upsRateResponse } from "./helpers.js";

/**
 * What the app charged before the rules engine replaced the one-off settings.
 *
 * Written against the OLD code and committed before any of it was touched, so
 * these are a record rather than a restatement. The rules engine has to
 * reproduce every figure here with the box fee disabled; the box fee is the
 * only number allowed to move, and only when it is switched on.
 *
 * Deliberately asserts literal cents rather than deriving them, because a
 * derivation that shares a helper with the implementation would move when the
 * implementation moved, which is exactly what a snapshot must not do.
 */

const BASE = "https://worker.test";
const TREE = 222;
const BIG = 111;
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
    { id: String(BIG), tags: ["big_tree"] },
    { id: String(TREE), tags: ["small_tree"] },
    { id: String(PLUG), tags: ["plug"] },
  ]);
  // A fixed published rate, so the snapshot records OUR arithmetic rather than
  // whatever UPS happened to say.
  http.rating.body = upsRateResponse({ "03": 100 });
});

afterEach(() => vi.unstubAllGlobals());

interface Line {
  productId: number;
  quantity: number;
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
      destination: { country: "US", postal_code: postalCode, province, city, address1: "100 Main St" },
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

async function priceOf(payload: unknown): Promise<{ cents: number; name: string; boxes: number }> {
  const response = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const rates = (await response.json<any>()).rates;
  expect(rates.length).toBeGreaterThan(0);

  const row = await env.DB.prepare(
    `SELECT packing_json FROM rate_log WHERE shop_id = ? ORDER BY id DESC LIMIT 1`,
  ).bind(shopId).first<any>();

  return {
    cents: Number(rates[0].total_price),
    name: rates[0].service_name,
    boxes: row ? (JSON.parse(row.packing_json)?.boxes ?? []).length : 0,
  };
}

describe("SNAPSHOT: woody-only carts", () => {
  it("1 small_tree to NY", async () => {
    // $100 published x Near 56%.
    expect(await priceOf(cart([{ productId: TREE, quantity: 1, priceCents: 9900 }]))).toMatchObject({
      cents: 5600,
      boxes: 1,
    });
  });

  it("4 small_trees to NY", async () => {
    expect(await priceOf(cart([{ productId: TREE, quantity: 4, priceCents: 9900 }]))).toMatchObject({
      cents: 5600,
    });
  });

  it("1 big_tree to CA", async () => {
    // Far tier, 48%.
    expect(await priceOf(cart([{ productId: BIG, quantity: 1, priceCents: 9900 }], "CA", "95210", "Stockton")))
      .toMatchObject({ cents: 4800, boxes: 1 });
  });

  it("2 big_trees to NY fit one box", async () => {
    const result = await priceOf(cart([{ productId: BIG, quantity: 2, priceCents: 9900 }]));
    expect(result.cents).toBe(5600);
    expect(result.boxes).toBe(1);
  });

  it("3 big_trees to NY need two boxes", async () => {
    // The baseline the per-box fee is checked against: the price is the same
    // because UPS is stubbed per request, not per box, but the BOX COUNT is 2.
    const result = await priceOf(cart([{ productId: BIG, quantity: 3, priceCents: 9900 }]));
    expect(result.cents).toBe(5600);
    expect(result.boxes).toBe(2);
  });
});

describe("SNAPSHOT: plug-only carts", () => {
  it("$30 of plugs to NY", async () => {
    expect(await priceOf(cart([{ productId: PLUG, quantity: 6, priceCents: 500 }]))).toMatchObject({
      cents: 1400,
      name: "First Week of May - UPS",
      boxes: 0,
    });
  });

  it("$49 of plugs to NY ships free", async () => {
    expect((await priceOf(cart([{ productId: PLUG, quantity: 1, priceCents: 4900 }]))).cents).toBe(0);
  });

  it("$120 of plugs to NY ships free", async () => {
    expect((await priceOf(cart([{ productId: PLUG, quantity: 4, priceCents: 3000 }]))).cents).toBe(0);
  });
});

describe("SNAPSHOT: mixed carts", () => {
  it("1 small_tree + $30 of plugs to NY", async () => {
    expect(
      await priceOf(
        cart([
          { productId: TREE, quantity: 1, priceCents: 9900 },
          { productId: PLUG, quantity: 6, priceCents: 500 },
        ]),
      ),
    ).toMatchObject({
      cents: 7000,
      name: "Trees & shrubs: first full week of April / Plugs: first week of May - UPS",
      boxes: 1,
    });
  });

  it("$200 of trees + $30 of plugs: tree value does not reach the plug threshold", async () => {
    expect(
      (
        await priceOf(
          cart([
            { productId: TREE, quantity: 2, priceCents: 10_000 },
            { productId: PLUG, quantity: 6, priceCents: 500 },
          ]),
        )
      ).cents,
    ).toBe(7000);
  });

  it("1 small_tree + $60 of plugs to NY: plugs free", async () => {
    expect(
      (
        await priceOf(
          cart([
            { productId: TREE, quantity: 1, priceCents: 9900 },
            { productId: PLUG, quantity: 2, priceCents: 3000 },
          ]),
        )
      ).cents,
    ).toBe(5600);
  });
});
