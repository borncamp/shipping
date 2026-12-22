import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { getSettings } from "../../src/config/repo.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { carrierPayload, resetDatabase, seedShop, upsRateResponse } from "./helpers.js";

/**
 * What the shopper is shown next to the price.
 *
 * Orders are taken now and ship in a fixed window, so a transit estimate is not
 * just unhelpful, it reads as a delivery promise. These tests assert on the
 * response body Shopify actually receives, because that -- not the internal
 * QuoteResult -- is what decides what appears at checkout.
 */

const BASE = "https://worker.test";
const SHIP_NAME = "First Full Week Of April - UPS";

let shopId: number;
let callbackToken: string;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId, callbackToken } = await seedShop());
  await writeTags(env.DB, shopId, [{ id: "222", tags: ["small_tree"] }]);
  await env.DB.prepare(
    `UPDATE service_config SET display_name = ? WHERE shop_id = ? AND ups_service_code = '03'`,
  ).bind(SHIP_NAME, shopId).run();
});

afterEach(() => vi.unstubAllGlobals());

/** Quote through the real carrier callback and return the rates Shopify gets. */
async function quote(province = "NY", postalCode = "12211"): Promise<any[]> {
  const payload = carrierPayload([{ productId: 222, quantity: 1, grams: 2268 }]);
  payload.rate.destination.province = province;
  payload.rate.destination.postal_code = postalCode;

  const response = await SELF.fetch(`${BASE}/carrier/rate/${callbackToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  return (await response.json<any>()).rates;
}

describe("no delivery estimate reaches checkout", () => {
  it("sends neither min_delivery_date nor max_delivery_date", async () => {
    // The stubbed UPS response carries an estimated arrival and transit days,
    // so this fails if either is passed through.
    http.rating.body = upsRateResponse({ "03": 100 });

    const [rate] = await quote();

    expect(rate).not.toHaveProperty("min_delivery_date");
    expect(rate).not.toHaveProperty("max_delivery_date");
  });

  it("carries no transit wording in any field", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    for (const rate of await quote()) {
      expect(JSON.stringify(rate)).not.toMatch(/transit|business day|delivery_date/i);
    }
  });

  it("still records UPS's own transit estimate in the rate log", async () => {
    // Suppressing the estimate at checkout must not lose it internally: the log
    // is the calibration record and the Test Rate screen reads the same data.
    http.rating.body = upsRateResponse({ "03": 100 });
    await quote();

    let row: any = null;
    for (let attempt = 0; attempt < 20 && !row; attempt++) {
      row = await env.DB.prepare(
        `SELECT ups_summary_json FROM rate_log WHERE shop_id = ? ORDER BY id DESC LIMIT 1`,
      ).bind(shopId).first<any>();
      if (!row) await new Promise((r) => setTimeout(r, 25));
    }
    expect(JSON.parse(row.ups_summary_json)[0].businessDaysInTransit).toBe(4);
  });
});

describe("rate wording", () => {
  it("names the rate from service_config.display_name", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const [rate] = await quote();
    expect(rate.service_name).toBe(SHIP_NAME);
  });

  it("describes it with the configured line", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    const [rate] = await quote();
    expect(rate.description).toBe("Tracking number provided");
  });

  it("defaults the description to the tracking note on a fresh install", async () => {
    expect((await getSettings(env.DB, shopId)).rateDescription)
      .toBe("Tracking number provided");
  });

  it("follows the setting when it is changed", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await env.DB.prepare(`UPDATE settings SET rate_description = ? WHERE shop_id = ?`)
      .bind("Ships first full week of April", shopId)
      .run();

    const [rate] = await quote();
    expect(rate.description).toBe("Ships first full week of April");
  });
});

describe("fallback rate", () => {
  beforeEach(() => {
    http.rating.status = 500;
  });

  it("is named and described like a priced rate", async () => {
    const [rate] = await quote();

    expect(rate.service_code).toBe("FALLBACK");
    expect(rate.service_name).toBe(SHIP_NAME);
    expect(rate.description).toBe("Tracking number provided");
  });

  it("no longer says \"Shipping\" / \"Estimated shipping\"", async () => {
    // The old wording told the shopper our rating had failed.
    const [rate] = await quote();

    expect(rate.service_name).not.toBe("Shipping");
    expect(rate.description).not.toBe("Estimated shipping");
  });

  it("sends no delivery dates either", async () => {
    const [rate] = await quote();

    expect(rate).not.toHaveProperty("min_delivery_date");
    expect(rate).not.toHaveProperty("max_delivery_date");
  });

  it("follows the description setting too", async () => {
    await env.DB.prepare(`UPDATE settings SET rate_description = ? WHERE shop_id = ?`)
      .bind("Ships in April", shopId)
      .run();

    const [rate] = await quote();
    expect(rate.description).toBe("Ships in April");
  });
});

describe("pricing is untouched by the wording change", () => {
  it("still applies the destination tier", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });

    // Each tier's share of the $100 published rate, plus the 550 per-box fee
    // the rules table adds for the one box.
    expect((await quote("NY", "12211"))[0]!.total_price).toBe("6150"); // Near 5600 + 550
    expect((await quote("NC", "27601"))[0]!.total_price).toBe("5650"); // Mid  5100 + 550
    expect((await quote("TX", "75201"))[0]!.total_price).toBe("5350"); // Far  4800 + 550
  });
});

describe("admin settings round-trip", () => {
  async function login(): Promise<string> {
    const response = await SELF.fetch(`${BASE}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    });
    return (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  }

  async function saveSettings(cookie: string, overrides: Record<string, unknown>) {
    const current = await getSettings(env.DB, shopId);
    const response = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...current, ...overrides }),
    });
    expect(response.status).toBe(200);
    return (await response.json<any>()).settings;
  }

  it("saves an edited description", async () => {
    const saved = await saveSettings(await login(), {
      rateDescription: "Ships first full week of April",
    });
    expect(saved.rateDescription).toBe("Ships first full week of April");
  });

  it("trims it", async () => {
    const saved = await saveSettings(await login(), {
      rateDescription: "  Tracking number provided  ",
    });
    expect(saved.rateDescription).toBe("Tracking number provided");
  });

  it("resets a blank description to the default rather than storing nothing", async () => {
    // A blank would leave the rate with no line at all, which is the gap the
    // transit estimate used to fill.
    const saved = await saveSettings(await login(), { rateDescription: "   " });
    expect(saved.rateDescription).toBe("Tracking number provided");
  });

  it("leaves the other settings alone", async () => {
    const before = await getSettings(env.DB, shopId);
    const saved = await saveSettings(await login(), { rateDescription: "Ships in April" });

    expect(saved.rateMode).toBe(before.rateMode);
    expect(saved.fallbackCentsPerBox).toBe(before.fallbackCentsPerBox);
    expect(saved.unmatchedTagBehavior).toBe(before.unmatchedTagBehavior);
  });
});
