import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { carrierPayload, resetDatabase, seedShop, shopifyHmac } from "./helpers.js";

const BASE = "https://worker.test";

let shopId: number;
let callbackToken: string;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId, callbackToken } = await seedShop("test-shop.myshopify.com"));
  await writeTags(env.DB, shopId, [
    { id: "111", tags: ["big_tree"] },
    { id: "222", tags: ["small_tree"] },
  ]);
});

afterEach(() => vi.unstubAllGlobals());

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function login(): Promise<string> {
  const response = await post("/api/admin/login", { password: "test-password" });
  return (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

/** rate_log is written in waitUntil, so give it a moment to land. */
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

describe("GET /health", () => {
  it("reports ok", async () => {
    const response = await SELF.fetch(`${BASE}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("POST /carrier/rate/:token", () => {
  it("returns priced rates for a valid request", async () => {
    const response = await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([
        { productId: 111, quantity: 2, grams: 2268 },
        { productId: 222, quantity: 1, grams: 1361 },
      ]),
    );

    expect(response.status).toBe(200);
    const body = await response.json<{ rates: any[] }>();
    expect(body.rates.length).toBeGreaterThan(0);
    expect(body.rates[0]).toHaveProperty("service_code");
    // Shopify requires the price as a string of cents.
    expect(typeof body.rates[0].total_price).toBe("string");
  });

  it("packs 2 big_tree + 1 small_tree into one big and one small box", async () => {
    await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([
        { productId: 111, quantity: 2, grams: 2268 },
        { productId: 222, quantity: 1, grams: 1361 },
      ]),
    );

    const log = await waitForLog();
    const packing = JSON.parse(log.packing_json);
    expect(packing.boxes.map((b: any) => b.name).sort()).toEqual(["Big Box", "Small Box"]);
    expect(packing.boxes.find((b: any) => b.name === "Big Box").contents).toEqual([
      "big_tree",
      "big_tree",
    ]);
  });

  it("rejects an unknown callback token", async () => {
    const response = await post(
      "/carrier/rate/not-a-real-token",
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ rates: [] });
  });

  it("rejects a malformed body without throwing", async () => {
    const response = await post(`/carrier/rate/${callbackToken}`, "not json");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ rates: [] });
  });

  it("rejects a body with no rate.items", async () => {
    const response = await post(`/carrier/rate/${callbackToken}`, { rate: {} });
    expect(response.status).toBe(400);
  });

  it("still answers 200 with a fallback rate when UPS is down", async () => {
    http.rating = { status: 500, body: {} };

    const response = await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(response.status).toBe(200);
    const body = await response.json<{ rates: any[] }>();
    expect(body.rates[0].service_code).toBe("FALLBACK");
  });

  it("records the request in the rate log with a duration", async () => {
    await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    const log = await waitForLog();
    expect(log).not.toBeNull();
    expect(log.shop_id).toBe(shopId);
    expect(log.duration_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(log.rates_json).length).toBeGreaterThan(0);
  });
});

describe("POST /carrier/rate/:token — rate visibility", () => {
  async function setMode(mode: string, keyword = "Biggles McGoo") {
    await env.DB.prepare(
      `UPDATE settings SET rate_mode = ?, test_mode_keyword = ? WHERE shop_id = ?`,
    )
      .bind(mode, keyword, shopId)
      .run();
  }
  const enableTestMode = (keyword = "Biggles McGoo") => setMode("test", keyword);

  it("returns nothing at all when disabled, even for the keyword", async () => {
    // The kill switch has to win over everything, or it isn't one.
    await setMode("disabled");
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).name = "Biggles McGoo";

    const response = await post(`/carrier/rate/${callbackToken}`, payload);

    expect(await response.json()).toEqual({ rates: [] });
    expect(http.ratingCalls).toHaveLength(0);
  });

  it("records that it was disabled", async () => {
    await setMode("disabled");
    await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    const log = await waitForLog();
    expect(log.error).toMatch(/rate mode is Disabled/);
  });

  it("returns nothing for an ordinary shopper, so the store's own rates show", async () => {
    await enableTestMode();
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).name = "Jane Shopper";

    const response = await post(`/carrier/rate/${callbackToken}`, payload);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rates: [] });
    // And it must not have spent a UPS call on a customer it is hiding from.
    expect(http.ratingCalls).toHaveLength(0);
  });

  it("returns rates when the keyword is in the address", async () => {
    await enableTestMode();
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).name = "Biggles McGoo";

    const response = await post(`/carrier/rate/${callbackToken}`, payload);
    const body = await response.json<{ rates: any[] }>();

    expect(body.rates.length).toBeGreaterThan(0);
    expect(http.ratingCalls).toHaveLength(1);
  });

  it("honours a custom keyword", async () => {
    await enableTestMode("purple-badger");
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).company_name = "Purple-Badger LLC";

    const body = await (await post(`/carrier/rate/${callbackToken}`, payload)).json<any>();
    expect(body.rates.length).toBeGreaterThan(0);
  });

  it("records why a request was suppressed", async () => {
    await enableTestMode();
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).name = "Jane Shopper";
    await post(`/carrier/rate/${callbackToken}`, payload);

    const log = await waitForLog();
    expect(log.error).toMatch(/rate mode is Test/);
  });

  it("serves everyone in live mode", async () => {
    await setMode("live");
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.destination as any).name = "Jane Shopper";

    const body = await (await post(`/carrier/rate/${callbackToken}`, payload)).json<any>();
    expect(body.rates.length).toBeGreaterThan(0);
  });
});

describe("POST /carrier/rate/:token — latency", () => {
  it("answers a large cart well inside Shopify's 10s budget", async () => {
    // Shopify allows 10s with no retries. This covers D1 reads, tag resolution,
    // packing, and the UPS round trip end to end.
    const started = Date.now();
    const response = await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([
        { productId: 111, quantity: 12, grams: 2268 },
        { productId: 222, quantity: 18, grams: 1361 },
      ]),
    );
    const elapsed = Date.now() - started;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(3000);
    const body = await response.json<{ rates: any[] }>();
    expect(body.rates.length).toBeGreaterThan(0);
  });

  it("answers fast even when UPS is failing", async () => {
    http.rating = { status: 500, body: {} };

    const started = Date.now();
    const response = await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 4, grams: 2268 }]),
    );
    const elapsed = Date.now() - started;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(3000);
  });

  it("still returns rates when the rate log write fails", async () => {
    // Logging happens in waitUntil and must never affect the customer.
    await env.DB.prepare(`DROP TABLE rate_log`).run();

    const response = await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(response.status).toBe(200);
    const body = await response.json<{ rates: any[] }>();
    expect(body.rates.length).toBeGreaterThan(0);
  });
});

describe("POST /webhooks/shopify", () => {
  const secret = "test-webhook-secret";

  async function webhook(topic: string, body: unknown, signature?: string) {
    const raw = JSON.stringify(body);
    return post("/webhooks/shopify", raw, {
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": "test-shop.myshopify.com",
      "X-Shopify-Hmac-Sha256": signature ?? (await shopifyHmac(raw, secret)),
    });
  }

  it("rejects a bad signature", async () => {
    const response = await webhook("products/update", { id: 111 }, "bogus");
    expect(response.status).toBe(401);
  });

  it("rejects a missing signature header", async () => {
    const response = await post("/webhooks/shopify", { id: 111 }, {
      "X-Shopify-Topic": "products/update",
    });
    expect(response.status).toBe(401);
  });

  it("updates cached tags from a comma-separated tag string", async () => {
    const response = await webhook("products/update", {
      id: 111,
      tags: "small_tree, clearance",
    });
    expect(response.status).toBe(200);

    const row = await env.DB.prepare(
      `SELECT tags_json FROM product_tags WHERE shop_id = ? AND product_id = '111'`,
    )
      .bind(shopId)
      .first<{ tags_json: string }>();
    expect(JSON.parse(row!.tags_json)).toEqual(["small_tree", "clearance"]);
  });

  it("accepts an array of tags too", async () => {
    await webhook("products/create", { id: 444, tags: ["big_tree"] });

    const row = await env.DB.prepare(
      `SELECT tags_json FROM product_tags WHERE product_id = '444'`,
    ).first<{ tags_json: string }>();
    expect(JSON.parse(row!.tags_json)).toEqual(["big_tree"]);
  });

  it("removes cached tags on product delete", async () => {
    await webhook("products/delete", { id: 111 });

    const row = await env.DB.prepare(
      `SELECT tags_json FROM product_tags WHERE product_id = '111'`,
    ).first();
    expect(row).toBeNull();
  });

  it("clears the carrier service id on uninstall", async () => {
    await env.DB.prepare(`UPDATE shops SET carrier_service_id = 'gid://x' WHERE id = ?`)
      .bind(shopId)
      .run();

    await webhook("app/uninstalled", { id: 1 });

    const row = await env.DB.prepare(`SELECT carrier_service_id FROM shops WHERE id = ?`)
      .bind(shopId)
      .first<{ carrier_service_id: string | null }>();
    expect(row!.carrier_service_id).toBeNull();
  });

  it("answers 200 for an unknown shop rather than making Shopify retry", async () => {
    const raw = JSON.stringify({ id: 1 });
    const response = await post("/webhooks/shopify", raw, {
      "X-Shopify-Topic": "products/update",
      "X-Shopify-Shop-Domain": "someone-else.myshopify.com",
      "X-Shopify-Hmac-Sha256": await shopifyHmac(raw, secret),
    });
    expect(response.status).toBe(200);
  });

  it("swallows a malformed payload instead of erroring", async () => {
    const raw = "{not json";
    const response = await post("/webhooks/shopify", raw, {
      "X-Shopify-Topic": "products/update",
      "X-Shopify-Shop-Domain": "test-shop.myshopify.com",
      "X-Shopify-Hmac-Sha256": await shopifyHmac(raw, secret),
    });
    expect(response.status).toBe(200);
  });
});

describe("admin API auth", () => {
  it("rejects a wrong password", async () => {
    const response = await post("/api/admin/login", { password: "wrong" });
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("rejects an empty password", async () => {
    expect((await post("/api/admin/login", { password: "" })).status).toBe(401);
    expect((await post("/api/admin/login", {})).status).toBe(401);
  });

  it("issues an HttpOnly cookie on success", async () => {
    const response = await post("/api/admin/login", { password: "test-password" });
    expect(response.status).toBe(200);

    const cookie = response.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain("sc_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
  });

  it("refuses protected endpoints without a session", async () => {
    for (const path of ["/api/admin/config", "/api/admin/logs"]) {
      expect((await SELF.fetch(`${BASE}${path}`)).status).toBe(401);
    }
    expect((await post("/api/admin/test-rate", {})).status).toBe(401);
  });

  it("refuses a forged session cookie", async () => {
    const response = await SELF.fetch(`${BASE}/api/admin/config`, {
      headers: { Cookie: "sc_session=9999999999.forged" },
    });
    expect(response.status).toBe(401);
  });
});

describe("admin API", () => {
  it("returns the full config with validation warnings", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } });

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.boxes).toHaveLength(2);
    expect(body.services).toHaveLength(4);
    expect(body.shop.callbackUrl).toContain("/carrier/rate/");
    // knownTags is now the seeded shipping-tag vocabulary, not just tags in use.
    expect(body.knownTags).toEqual([
      "big_shrub", "big_tree", "plug", "small_shrub", "small_tree",
    ]);
    expect(body.validation.warnings).toEqual([]);
  });

  it("saves a replacement box table", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/boxes`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          name: "Only Box",
          lengthIn: 40,
          widthIn: 10,
          heightIn: 10,
          tareWeightLb: 1,
          maxWeightLb: 150,
          costHintCents: null,
          loadouts: [{ items: { big_shrub: 3 } }],
        },
      ]),
    });

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.boxes).toHaveLength(1);
    expect(body.boxes[0].name).toBe("Only Box");
    expect(body.boxes[0].loadouts[0].items).toEqual({ big_shrub: 3 });
  });

  it("rejects a box with no name or bad dimensions", async () => {
    const cookie = await login();
    const put = (boxes: unknown) =>
      SELF.fetch(`${BASE}/api/admin/boxes`, {
        method: "PUT",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify(boxes),
      });

    expect((await put([{ name: "", lengthIn: 1, widthIn: 1, heightIn: 1 }])).status).toBe(400);
    expect((await put([{ name: "X", lengthIn: 0, widthIn: 1, heightIn: 1 }])).status).toBe(400);
    expect((await put({ not: "an array" })).status).toBe(400);

    // A rejected save must not have destroyed the existing table.
    const config = await (
      await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } })
    ).json<any>();
    expect(config.boxes).toHaveLength(2);
  });

  it("warns about a redundant combination", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/boxes`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          name: "Box",
          lengthIn: 40,
          widthIn: 10,
          heightIn: 10,
          tareWeightLb: 1,
          maxWeightLb: null,
          costHintCents: null,
          // "1 x big_shrub" is already covered by "3 x big_shrub".
          loadouts: [{ items: { big_shrub: 3 } }, { items: { big_shrub: 1 } }],
        },
      ]),
    });

    const body = await response.json<any>();
    expect(body.validation.warnings.join(" ")).toContain("redundant");
  });

  it("saves services and settings", async () => {
    const cookie = await login();

    const services = await SELF.fetch(`${BASE}/api/admin/services`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          upsServiceCode: "03",
          displayName: "Ground Shipping",
          enabled: true,
          percentAdjust: -0.35,
          flatAdjustCents: 100,
          minPriceCents: 500,
        },
      ]),
    });
    const savedServices = await services.json<any>();
    expect(savedServices.services).toHaveLength(1);
    expect(savedServices.services[0].percentAdjust).toBeCloseTo(-0.35);

    const settings = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        origin: { city: "Portland" },
        residentialDefault: false,
        customerClassification: "04",
        upsEnv: "production",
        handlingFeeCents: 250,
        fallbackMode: "none",
        fallbackCentsPerBox: 3000,
        unmatchedTagBehavior: "error",
      }),
    });
    const savedSettings = await settings.json<any>();
    expect(savedSettings.settings).toMatchObject({
      residentialDefault: false,
      customerClassification: "04",
      upsEnv: "production",
      handlingFeeCents: 250,
      fallbackMode: "none",
      unmatchedTagBehavior: "error",
    });
  });

  it("coerces invalid enum values to safe defaults", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        customerClassification: "99",
        upsEnv: "nonsense",
        fallbackMode: "nonsense",
        unmatchedTagBehavior: "nonsense",
      }),
    });

    const body = await response.json<any>();
    expect(body.settings.customerClassification).toBe("01");
    expect(body.settings.upsEnv).toBe("cie");
    expect(body.settings.fallbackMode).toBe("flat_per_box");
    expect(body.settings.unmatchedTagBehavior).toBe("own_box");
  });

  it("quotes a hypothetical cart by tag on the test-rate endpoint", async () => {
    const cookie = await login();
    const response = await post(
      "/api/admin/test-rate",
      {
        items: [
          { tag: "big_tree", quantity: 2, weightLb: 5 },
          { tag: "small_tree", quantity: 1, weightLb: 3 },
        ],
        origin: { city: "Portland", province: "OR", postal_code: "97201", country: "US" },
        destination: { city: "Austin", province: "TX", postal_code: "78701", country: "US" },
      },
      { Cookie: cookie },
    );

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.packing.boxes.map((b: any) => b.name).sort()).toEqual([
      "Big Box",
      "Small Box",
    ]);
    expect(body.rates.length).toBeGreaterThan(0);
    expect(body.upsRates.length).toBeGreaterThan(0);
  });

  it("explains a missing origin on test-rate rather than passing blanks to UPS", async () => {
    // The Test Rate screen has no Shopify request to inherit an origin from, so
    // a store with no origin override would otherwise get UPS error 111535.
    const cookie = await login();
    const response = await post(
      "/api/admin/test-rate",
      {
        items: [{ tag: "big_tree", quantity: 1, weightLb: 5 }],
        destination: { city: "Austin", province: "TX", postal_code: "78701", country: "US" },
      },
      { Cookie: cookie },
    );

    const body = await response.json<any>();
    expect(body.error).toMatch(/Origin address is incomplete/);
    expect(body.upsRates).toEqual([]);
  });

  it("lists rate log entries newest first", async () => {
    const cookie = await login();
    await post(
      `/carrier/rate/${callbackToken}`,
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );
    await waitForLog();

    const response = await SELF.fetch(`${BASE}/api/admin/logs?limit=5`, {
      headers: { Cookie: cookie },
    });
    const body = await response.json<any[]>();

    expect(body.length).toBeGreaterThan(0);
    expect(body[0]).toHaveProperty("packing");
    expect(body[0]).toHaveProperty("rates");
  });

  it("runs Shopify registration and reports what it did", async () => {
    const cookie = await login();
    http.graphql = {
      CarrierServices: { carrierServices: { nodes: [] } },
      CarrierServiceCreate: {
        carrierServiceCreate: {
          carrierService: { id: "gid://shopify/DeliveryCarrierService/9", active: true },
          userErrors: [],
        },
      },
      DeliveryProfiles: { deliveryProfiles: { nodes: [] } },
      WebhookSubscriptions: { webhookSubscriptions: { nodes: [] } },
      WebhookSubscriptionCreate: {
        webhookSubscriptionCreate: { webhookSubscription: { id: "gid://w" }, userErrors: [] },
      },
      ProfileItems: {
        deliveryProfiles: {
          nodes: [
            {
              name: "General profile",
              profileItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          ],
        },
      },
      AllProducts: {
        products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    };

    const response = await post("/api/admin/register", {}, { Cookie: cookie });

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.carrierServiceId).toBe("gid://shopify/DeliveryCarrierService/9");
    expect(body.callbackUrl).toContain("/carrier/rate/");

    // Default must not touch the shipping profile: registering is safe to run
    // against a live store that is still using its previous rate app.
    expect(body.profileAttached).toBe(false);
    // Reads the profiles to report accurately, but never mutates them.
    expect(http.graphqlCalls.some((c) => c.operation === "DeliveryProfileUpdate")).toBe(false);
    expect(body.manualSteps[0]).toMatch(/NOT live at checkout/);
  });

  it("only attaches to the shipping profile when ?attach=true", async () => {
    const cookie = await login();
    http.graphql = {
      CarrierServices: { carrierServices: { nodes: [] } },
      CarrierServiceCreate: {
        carrierServiceCreate: {
          carrierService: { id: "gid://shopify/DeliveryCarrierService/9", active: true },
          userErrors: [],
        },
      },
      DeliveryProfiles: {
        deliveryProfiles: {
          nodes: [
            {
              id: "gid://shopify/DeliveryProfile/1",
              default: true,
              profileLocationGroups: [
                {
                  locationGroup: { id: "gid://shopify/DeliveryLocationGroup/1" },
                  locationGroupZones: {
                    nodes: [
                      {
                        zone: { id: "gid://shopify/DeliveryZone/1", name: "Domestic" },
                        methodDefinitions: { nodes: [] },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
      DeliveryProfileUpdate: {
        deliveryProfileUpdate: { profile: { id: "gid://p/1" }, userErrors: [] },
      },
      WebhookSubscriptions: { webhookSubscriptions: { nodes: [] } },
      WebhookSubscriptionCreate: {
        webhookSubscriptionCreate: { webhookSubscription: { id: "gid://w" }, userErrors: [] },
      },
      ProfileItems: {
        deliveryProfiles: {
          nodes: [
            {
              name: "General profile",
              profileItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          ],
        },
      },
      AllProducts: {
        products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    };

    const response = await SELF.fetch(`${BASE}/api/admin/register?attach=true`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: "{}",
    });

    const body = await response.json<any>();
    expect(body.profileAttached).toBe(true);
    expect(body.zonesAttached).toBe(1);
    expect(http.graphqlCalls.some((c) => c.operation === "DeliveryProfileUpdate")).toBe(true);
  });

  it("returns 500 with a readable message when registration fails", async () => {
    const cookie = await login();
    http.graphql = {
      CarrierServices: { carrierServices: { nodes: [] } },
      CarrierServiceCreate: {
        carrierServiceCreate: { carrierService: null, userErrors: [] },
      },
    };

    const response = await post("/api/admin/register", {}, { Cookie: cookie });

    expect(response.status).toBe(500);
    expect((await response.json<any>()).error).toMatch(/carrier-calculated shipping/i);
  });

  it("refuses registration without a session", async () => {
    expect((await post("/api/admin/register", {})).status).toBe(401);
  });

  it("clears the session on logout", async () => {
    const cookie = await login();
    const response = await post("/api/admin/logout", {}, { Cookie: cookie });
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

describe("product webhooks: status", () => {
  it("records product status so archived items leave the coverage report", async () => {
    const secret = "test-webhook-secret";
    const raw = JSON.stringify({ id: 111, tags: "big_tree", status: "archived" });
    await post("/webhooks/shopify", raw, {
      "X-Shopify-Topic": "products/update",
      "X-Shopify-Shop-Domain": "test-shop.myshopify.com",
      "X-Shopify-Hmac-Sha256": await shopifyHmac(raw, secret),
    });

    const row = await env.DB.prepare(
      `SELECT status FROM product_tags WHERE shop_id = ? AND product_id = '111'`,
    )
      .bind(shopId)
      .first<{ status: string }>();
    expect(row!.status).toBe("ARCHIVED");
  });

  it("defaults to ACTIVE when the payload omits status", async () => {
    const secret = "test-webhook-secret";
    const raw = JSON.stringify({ id: 222, tags: "small_tree" });
    await post("/webhooks/shopify", raw, {
      "X-Shopify-Topic": "products/create",
      "X-Shopify-Shop-Domain": "test-shop.myshopify.com",
      "X-Shopify-Hmac-Sha256": await shopifyHmac(raw, secret),
    });

    const row = await env.DB.prepare(
      `SELECT status FROM product_tags WHERE product_id = '222'`,
    ).first<{ status: string }>();
    expect(row!.status).toBe("ACTIVE");
  });
});
