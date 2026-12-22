import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoteShipment, type QuoteDeps } from "../../src/carrier/quote.js";
import { clearCacheMemo } from "../../src/config/cache.js";
import {
  getBoxes,
  getPricingTiers,
  getServices,
  getSettings,
  setPricingTiers,
} from "../../src/config/repo.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import {
  applyMigration,
  applySchema,
  carrierPayload,
  dropAllTables,
  resetDatabase,
  seedShop,
  upsRateResponse,
} from "./helpers.js";

const BASE = "https://worker.test";

let shopId: number;
let callbackToken: string;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId, callbackToken } = await seedShop());
  await writeTags(env.DB, shopId, [{ id: "222", tags: ["small_tree"] }]);
});

afterEach(() => vi.unstubAllGlobals());

async function deps(overrides: Partial<QuoteDeps> = {}): Promise<QuoteDeps> {
  const [boxes, services, settings, tiers] = await Promise.all([
    getBoxes(env.DB, shopId),
    getServices(env.DB, shopId),
    getSettings(env.DB, shopId),
    getPricingTiers(env.DB, shopId),
  ]);
  return {
    db: env.DB,
    shopId,
    settings,
    boxes,
    services,
    tiers,
    adminClient: null,
    upsClientId: "id",
    upsClientSecret: "secret",
    ...overrides,
  };
}

/** A cart of one small_tree bound for `province`. */
function cartTo(province: string, postalCode = "12211") {
  const payload = carrierPayload([{ productId: 222, quantity: 1, grams: 2268 }]);
  payload.rate.destination.province = province;
  payload.rate.destination.postal_code = postalCode;
  return payload;
}

async function login(): Promise<string> {
  const response = await SELF.fetch(`${BASE}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  return (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

async function waitForLog(): Promise<any> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const row = await env.DB.prepare(
      `SELECT * FROM rate_log ORDER BY id DESC LIMIT 1`,
    ).first<any>();
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

describe("seeded tiers", () => {
  it("gives a fresh install the three bands with their states", async () => {
    const tiers = await getPricingTiers(env.DB, shopId);

    expect(tiers.map((t) => t.name)).toEqual(["Near", "Mid", "Far"]);
    expect(tiers.map((t) => t.percentAdjust)).toEqual([-0.44, -0.49, -0.52]);
    expect(tiers.map((t) => t.states.length)).toEqual([12, 11, 26]);
    expect(tiers.every((t) => t.flatAdjustCents === 0)).toBe(true);
  });

  it("covers every state except Alaska and Hawaii, each exactly once", async () => {
    const tiers = await getPricingTiers(env.DB, shopId);
    const covered = tiers.flatMap((t) => t.states);

    expect(covered).toHaveLength(49);
    expect(new Set(covered).size).toBe(49);
    expect(covered).not.toContain("AK");
    expect(covered).not.toContain("HI");
    expect(covered).toContain("DC");
  });

  it("does not duplicate tiers when defaults are re-seeded", async () => {
    const { seedDefaults } = await import("../../src/config/seed.js");
    await seedDefaults(env.DB, shopId);
    await seedDefaults(env.DB, shopId);

    const tiers = await getPricingTiers(env.DB, shopId);
    expect(tiers).toHaveLength(3);
    expect(tiers.flatMap((t) => t.states)).toHaveLength(49);
  });

  it("keeps each shop's tiers to itself", async () => {
    const other = await seedShop("other.myshopify.com");
    await setPricingTiers(env.DB, other.shopId, [
      { name: "Flat", percentAdjust: -0.1, flatAdjustCents: 0, states: ["NY"] },
    ]);

    expect((await getPricingTiers(env.DB, shopId)).map((t) => t.name))
      .toEqual(["Near", "Mid", "Far"]);
    expect((await getPricingTiers(env.DB, other.shopId)).map((t) => t.name)).toEqual(["Flat"]);
  });
});

describe("setPricingTiers", () => {
  it("replaces the table wholesale, leaving no orphaned state rows", async () => {
    await setPricingTiers(env.DB, shopId, [
      { name: "Close", percentAdjust: -0.4, flatAdjustCents: 100, states: ["NY", "PA"] },
    ]);

    const tiers = await getPricingTiers(env.DB, shopId);
    expect(tiers).toEqual([
      {
        id: expect.any(Number),
        name: "Close",
        percentAdjust: -0.4,
        flatAdjustCents: 100,
        sortOrder: 0,
        states: ["NY", "PA"],
      },
    ]);

    const orphans = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM pricing_tier_states
       WHERE tier_id NOT IN (SELECT id FROM pricing_tiers)`,
    ).first<{ n: number }>();
    expect(orphans?.n).toBe(0);
  });

  it("normalises and dedupes the state list on the way in", async () => {
    await setPricingTiers(env.DB, shopId, [
      { name: "Close", percentAdjust: -0.4, flatAdjustCents: 0, states: [" ny ", "NY", "pa", ""] },
    ]);

    expect((await getPricingTiers(env.DB, shopId))[0]!.states).toEqual(["NY", "PA"]);
  });

  it("keeps a tier that has no states yet", async () => {
    await setPricingTiers(env.DB, shopId, [
      { name: "Empty", percentAdjust: -0.3, flatAdjustCents: 0, states: [] },
    ]);

    const tiers = await getPricingTiers(env.DB, shopId);
    expect(tiers).toHaveLength(1);
    expect(tiers[0]!.states).toEqual([]);
  });

  it("clears the table when given an empty array", async () => {
    await setPricingTiers(env.DB, shopId, []);
    expect(await getPricingTiers(env.DB, shopId)).toEqual([]);
  });

  it("preserves the submitted order as sort_order", async () => {
    await setPricingTiers(env.DB, shopId, [
      { name: "C", percentAdjust: 0, flatAdjustCents: 0, states: ["TX"] },
      { name: "A", percentAdjust: 0, flatAdjustCents: 0, states: ["NY"] },
    ]);
    expect((await getPricingTiers(env.DB, shopId)).map((t) => t.name)).toEqual(["C", "A"]);
  });
});

describe("quoteShipment with tiers", () => {
  it("prices a Near destination with the Near adjustment", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const result = await quoteShipment(await deps(), cartTo("NY"));

    expect(result.appliedTier?.name).toBe("Near");
    expect(result.rates[0]!.total_price).toBe("5600"); // 10000 * 0.56
  });

  it("prices a Mid destination with the Mid adjustment", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const result = await quoteShipment(await deps(), cartTo("NC", "27601"));

    expect(result.appliedTier?.name).toBe("Mid");
    expect(result.rates[0]!.total_price).toBe("5100");
  });

  it("prices a Far destination with the Far adjustment", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const result = await quoteShipment(await deps(), cartTo("TX", "75201"));

    expect(result.appliedTier?.name).toBe("Far");
    expect(result.rates[0]!.total_price).toBe("4800");
  });

  it("falls back to the service adjustment for a state no tier covers", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await env.DB.prepare(
      `UPDATE service_config SET percent_adjust = -0.2 WHERE shop_id = ? AND ups_service_code = '03'`,
    ).bind(shopId).run();

    const result = await quoteShipment(await deps(), cartTo("AK", "99501"));

    expect(result.appliedTier).toBeNull();
    expect(result.rates[0]!.total_price).toBe("8000");
  });

  it("falls back for an international destination", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const result = await quoteShipment(await deps(), cartTo("ON", "M5H 2N2"));

    expect(result.appliedTier).toBeNull();
  });

  it("matches a lowercase province, because the tier decides the price", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const result = await quoteShipment(await deps(), cartTo("tx", "75201"));

    expect(result.appliedTier?.name).toBe("Far");
    expect(result.rates[0]!.total_price).toBe("4800");
  });

  it("reports no tier when UPS fails and the flat fallback is used instead", async () => {
    http.rating.status = 500;

    const result = await quoteShipment(await deps(), cartTo("NY"));

    expect(result.fallbackUsed).toBe(true);
    expect(result.appliedTier).toBeNull();
  });

  it("does not change the box count or the UPS request", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const near = await quoteShipment(await deps(), cartTo("NY"));
    const far = await quoteShipment(await deps(), cartTo("TX", "75201"));

    expect(near.packages).toEqual(far.packages);
    expect(http.ratingCalls).toHaveLength(2);
    expect(http.ratingCalls[0]!.body.RateRequest.Shipment.Package)
      .toEqual(http.ratingCalls[1]!.body.RateRequest.Shipment.Package);
  });
});

describe("carrier callback", () => {
  it("records the tier that priced the quote in rate_log", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const response = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cartTo("TX", "75201")),
    });
    expect(response.status).toBe(200);
    // Far 4800 plus the 550 per-box fee, which the HTTP path picks up from the
    // rules table (the direct-call tests above pass no rules, so see 4800).
    expect((await response.json<any>()).rates[0].total_price).toBe("5350");

    const row = await waitForLog();
    expect(row.tier_name).toBe("Far");
  });

  it("leaves tier_name null for a state no tier covers", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cartTo("HI", "96813")),
    });

    const row = await waitForLog();
    expect(row.tier_name).toBeNull();
  });
});

describe("admin API", () => {
  it("returns the tiers with the rest of the config", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } });
    const body = await response.json<any>();

    expect(body.pricingTiers.map((t: any) => t.name)).toEqual(["Near", "Mid", "Far"]);
  });

  it("saves an edited table", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-tiers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify([
        { name: "Near", percentAdjust: -0.4, flatAdjustCents: 50, states: ["ny", " pa "] },
      ]),
    });

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.pricingTiers).toHaveLength(1);
    expect(body.pricingTiers[0].states).toEqual(["NY", "PA"]);
    expect(body.pricingTiers[0].percentAdjust).toBe(-0.4);
  });

  it("refuses a state claimed by two tiers, and writes nothing", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-tiers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify([
        { name: "Near", percentAdjust: -0.44, flatAdjustCents: 0, states: ["NY", "PA"] },
        { name: "Far", percentAdjust: -0.52, flatAdjustCents: 0, states: ["TX", "pa"] },
      ]),
    });

    expect(response.status).toBe(400);
    expect((await response.json<any>()).error).toContain('PA is in both "Near" and "Far"');
    // The original table is untouched -- a rejected save must not half-apply.
    expect((await getPricingTiers(env.DB, shopId)).map((t) => t.name))
      .toEqual(["Near", "Mid", "Far"]);
  });

  it("refuses a tier with no name", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-tiers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify([{ name: "  ", percentAdjust: -0.4, flatAdjustCents: 0, states: ["NY"] }]),
    });

    expect(response.status).toBe(400);
    expect((await response.json<any>()).error).toContain("needs a name");
  });

  it("rejects a body that is not an array", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-tiers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "Near" }),
    });

    expect(response.status).toBe(400);
  });

  it("requires a session", async () => {
    const response = await SELF.fetch(`${BASE}/api/admin/pricing-tiers`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([]),
    });

    expect(response.status).toBe(401);
  });

  it("names the applied tier on the Test Rate screen", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    const cookie = await login();

    const response = await SELF.fetch(`${BASE}/api/admin/test-rate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        items: [{ tag: "small_tree", quantity: 1, weightLb: 5 }],
        origin: { address1: "1 A St", city: "Buffalo", province: "NY", postal_code: "14212", country: "US" },
        destination: { address1: "2 B St", city: "Dallas", province: "TX", postal_code: "75201", country: "US" },
      }),
    });

    const body = await response.json<any>();
    expect(body.appliedTier.name).toBe("Far");
    expect(body.appliedTier.percentAdjust).toBe(-0.52);
    expect(body.rates[0].total_price).toBe("5350"); // Far 4800 + 550 box fee
  });

  it("exposes the tier on logged quotes", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    const cookie = await login();

    await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cartTo("NY")),
    });
    await waitForLog();

    const response = await SELF.fetch(`${BASE}/api/admin/logs`, { headers: { Cookie: cookie } });
    const body = await response.json<any>();
    expect(body[0].tierName).toBe("Near");
  });
});

/**
 * The upgrade this deploy actually performs, replayed: migrations 0001-0005,
 * a shop with live data, then 0006. `resetDatabase` can never cover this -- it
 * runs every migration against an empty database, where the seed in 0006 finds
 * no shop to seed for and silently does nothing.
 */
describe("migration 0006 against an existing install", () => {
  beforeEach(async () => {
    await dropAllTables();
    await applySchema((name) => name.slice(0, 4) < "0006");

    // The production shop as it stands today: Ground only, 52% off, no tiers.
    await env.DB.prepare(
      `INSERT INTO shops (id, shop_domain, callback_token) VALUES (1, 'zubaplants.myshopify.com', 'tok')`,
    ).run();
    await env.DB.prepare(`INSERT INTO settings (shop_id) VALUES (1)`).run();
    await env.DB.prepare(
      `INSERT INTO service_config
         (shop_id, ups_service_code, display_name, enabled, sort_order, percent_adjust)
       VALUES (1, '03', 'UPS Calculated (Shipping Calc)', 1, 0, -0.52)`,
    ).run();
  });

  it("seeds the three tiers and all 49 states for the existing shop", async () => {
    await applyMigration("0006_pricing_tiers.sql");

    const tiers = await getPricingTiers(env.DB, 1);
    expect(tiers.map((t) => t.name)).toEqual(["Near", "Mid", "Far"]);
    expect(tiers.map((t) => t.percentAdjust)).toEqual([-0.44, -0.49, -0.52]);

    const states = tiers.flatMap((t) => t.states);
    expect(states).toHaveLength(49);
    expect(new Set(states).size).toBe(49);
  });

  it("moves Ground's own adjustment back to the no-tier fallback", async () => {
    await applyMigration("0006_pricing_tiers.sql");

    const row = await env.DB.prepare(
      `SELECT percent_adjust FROM service_config WHERE shop_id = 1 AND ups_service_code = '03'`,
    ).first<{ percent_adjust: number }>();
    expect(row?.percent_adjust).toBe(-0.44);
  });

  it("leaves a hand-tuned Ground adjustment alone", async () => {
    await env.DB.prepare(
      `UPDATE service_config SET percent_adjust = -0.37 WHERE shop_id = 1 AND ups_service_code = '03'`,
    ).run();

    await applyMigration("0006_pricing_tiers.sql");

    const row = await env.DB.prepare(
      `SELECT percent_adjust FROM service_config WHERE shop_id = 1 AND ups_service_code = '03'`,
    ).first<{ percent_adjust: number }>();
    expect(row?.percent_adjust).toBe(-0.37);
  });

  it("keeps existing rate_log rows readable, with a null tier", async () => {
    await env.DB.prepare(
      `INSERT INTO rate_log (shop_id, request_json, duration_ms) VALUES (1, '{}', 42)`,
    ).run();

    await applyMigration("0006_pricing_tiers.sql");

    const row = await env.DB.prepare(`SELECT * FROM rate_log WHERE shop_id = 1`).first<any>();
    expect(row.duration_ms).toBe(42);
    expect(row.tier_name).toBeNull();
  });

  it("prices a Near destination off the new tier straight after the migration", async () => {
    await applyMigration("0006_pricing_tiers.sql");
    // The rest of the migrations too: seedDefaults below writes against the
    // CURRENT schema, and the 0006 replay deliberately stopped short of it.
    await applySchema((name) => name.slice(0, 4) > "0006");
    // Boxes, so there is something to pack. Re-seeding also proves the
    // TypeScript defaults do not duplicate what the migration just inserted.
    const { seedDefaults } = await import("../../src/config/seed.js");
    await seedDefaults(env.DB, 1);
    expect(await getPricingTiers(env.DB, 1)).toHaveLength(3);

    http.rating.body = upsRateResponse({ "03": 109.62 });

    const result = await quoteShipment(
      {
        db: env.DB,
        shopId: 1,
        settings: await getSettings(env.DB, 1),
        boxes: await getBoxes(env.DB, 1),
        services: await getServices(env.DB, 1),
        tiers: await getPricingTiers(env.DB, 1),
        adminClient: null,
        upsClientId: "id",
        upsClientSecret: "secret",
        presetTags: new Map([["222", ["small_tree"]]]),
      },
      cartTo("NY"),
    );

    expect(result.appliedTier?.name).toBe("Near");
    // The Albany reference shipment: $109.62 published -> $61.39 at checkout.
    expect(result.rates[0]!.total_price).toBe("6139");
  });
});
