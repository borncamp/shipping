import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoteShipment, type QuoteDeps } from "../../src/carrier/quote.js";
import { clearCacheMemo } from "../../src/config/cache.js";
import { getBoxes, getServices, getSettings } from "../../src/config/repo.js";
import { writeTags } from "../../src/shopify/tags.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { carrierPayload, resetDatabase, seedShop, upsRateResponse } from "./helpers.js";

let shopId: number;
let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
  ({ shopId } = await seedShop());
  // Product 111 is a big_tree (plus noise tags), 222 a small_tree.
  await writeTags(env.DB, shopId, [
    { id: "111", tags: ["big_tree", "sale"] },
    { id: "222", tags: ["small_tree"] },
  ]);
});

afterEach(() => vi.unstubAllGlobals());

/** A flat_per_order rule, standing in for the old handling fee setting. */
function handlingRule(cents: number) {
  return {
    id: 1,
    name: "Handling",
    enabled: true,
    priority: 40,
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
    actionValue: cents,
    displayNameOverride: null,
  };
}

async function deps(overrides: Partial<QuoteDeps> = {}): Promise<QuoteDeps> {
  const [boxes, services, settings] = await Promise.all([
    getBoxes(env.DB, shopId),
    getServices(env.DB, shopId),
    getSettings(env.DB, shopId),
  ]);
  return {
    db: env.DB,
    shopId,
    settings,
    boxes,
    services,
    adminClient: null,
    upsClientId: "id",
    upsClientSecret: "secret",
    ...overrides,
  };
}

describe("quoteShipment: happy path", () => {
  it("packs the cart, rates it with UPS, and prices the result", async () => {
    http.rating.body = upsRateResponse({ "03": 100, "02": 200 });

    const result = await quoteShipment(
      await deps(),
      carrierPayload([
        { productId: 111, quantity: 2, grams: 2268 },
        { productId: 222, quantity: 1, grams: 1361 },
      ]),
    );

    // 2 big_tree + 1 small_tree -> one big box and one SMALL box.
    expect(result.packing.boxes.map((b) => b.box.name).sort()).toEqual([
      "Big Box",
      "Small Box",
    ]);
    expect(result.packages).toHaveLength(2);
    expect(result.fallbackUsed).toBe(false);
    expect(result.error).toBeUndefined();

    const ground = result.rates.find((r) => r.service_code === "UPS_03")!;
    expect(ground.total_price).toBe("10000");
    expect(ground.service_name).toBe("UPS Ground");
  });

  it("sends exactly one UPS rating request containing every box", async () => {
    await quoteShipment(
      await deps(),
      carrierPayload([
        { productId: 111, quantity: 2, grams: 2268 },
        { productId: 222, quantity: 1, grams: 1361 },
      ]),
    );

    expect(http.ratingCalls).toHaveLength(1);
    const body = http.ratingCalls[0]!.body;
    expect(body.RateRequest.Shipment.Package).toHaveLength(2);
    expect(body.RateRequest.Shipment.NumOfPieces).toBe("2");
    expect(body.RateRequest.Request.RequestOption).toBe("Shoptimeintransit");
  });

  it("authenticates the rating call with the OAuth bearer token", async () => {
    await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(http.ratingCalls[0]!.headers["authorization"]).toBe("Bearer test-token");
  });

  it("reuses the cached token instead of re-authenticating", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    await quoteShipment(await deps(), payload);
    await quoteShipment(await deps(), payload);

    const oauthCalls = http.calls.filter((c) => c.url.includes("/oauth/token"));
    expect(oauthCalls).toHaveLength(1);
    expect(http.ratingCalls).toHaveLength(2);
  });

  it("applies the configured percentage reduction", async () => {
    http.rating.body = upsRateResponse({ "03": 100 });
    await env.DB.prepare(
      `UPDATE service_config SET percent_adjust = -0.35 WHERE ups_service_code = '03'`,
    ).run();

    const result = await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.rates.find((r) => r.service_code === "UPS_03")!.total_price).toBe("6500");
  });

  it("ignores items that do not require shipping", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    payload.rate.items.push({
      ...payload.rate.items[0]!,
      product_id: 999,
      requires_shipping: false,
      quantity: 5,
    });

    const result = await quoteShipment(await deps(), payload);

    expect(result.packing.boxes).toHaveLength(1);
    expect(result.packing.boxes[0]!.contents).toHaveLength(1);
  });

  it("converts Shopify grams to pounds on the wire", async () => {
    await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    // 2268 g = 5.0 lb, plus the Big Box 2 lb tare.
    const pkg = http.ratingCalls[0]!.body.RateRequest.Shipment.Package[0];
    expect(pkg.PackageWeight.Weight).toBe("7.0");
    expect(pkg.Dimensions.Length).toBe("95");
  });
});

describe("quoteShipment: UPS failures", () => {
  it("falls back to a flat per-box estimate when rating errors", async () => {
    http.rating = {
      status: 400,
      body: { response: { errors: [{ code: "111", message: "bad request" }] } },
    };

    const result = await quoteShipment(
      await deps(),
      carrierPayload([
        { productId: 111, quantity: 2, grams: 2268 },
        { productId: 222, quantity: 1, grams: 1361 },
      ]),
    );

    expect(result.fallbackUsed).toBe(true);
    expect(result.error).toContain("bad request");
    // Two boxes at the default 2500c each.
    expect(result.rates).toHaveLength(1);
    expect(result.rates[0]!.total_price).toBe("5000");
    expect(result.rates[0]!.service_code).toBe("FALLBACK");
  });

  it("falls back when OAuth itself fails", async () => {
    http.oauth = { status: 401, body: { response: { errors: [{ message: "bad client" }] } } };

    const result = await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.fallbackUsed).toBe(true);
    expect(result.error).toContain("UPS OAuth failed");
    expect(result.rates[0]!.service_code).toBe("FALLBACK");
  });

  it("returns no rates at all when fallback is disabled", async () => {
    http.rating = { status: 500, body: {} };

    const settings = await getSettings(env.DB, shopId);
    const result = await quoteShipment(
      await deps({ settings: { ...settings, fallbackMode: "none" } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.rates).toEqual([]);
    expect(result.fallbackUsed).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("treats an empty UPS rate list as a failure and falls back", async () => {
    http.rating.body = { RateResponse: { RatedShipment: [] } };

    const result = await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.fallbackUsed).toBe(true);
    expect(result.error).toBe("UPS returned no rates");
  });

  it("applies order-scope rules to the fallback price", async () => {
    // The handling fee used to live in settings and be added inside the
    // fallback. It is a flat_per_order rule now, so the fallback is the bare
    // per-box estimate and the rule tops it up afterwards.
    http.rating = { status: 500, body: {} };

    const result = await quoteShipment(
      await deps({
        rules: [handlingRule(500)],
      }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.rates[0]!.total_price).toBe("3000"); // 2500 fallback + 500 rule
  });
});

describe("quoteShipment: environment mismatch", () => {
  const authError = {
    response: { errors: [{ code: "250002", message: "Invalid Authentication Information." }] },
  };

  it("names the entitlement problem, not the credentials", async () => {
    // OAuth succeeding and Rating rejecting means the app lacks the Rating
    // product. UPS's own message says only "Invalid Authentication Information",
    // which sends people off checking their client id and secret for hours.
    http.rating = { status: 401, body: authError };

    const result = await quoteShipment(
      await deps(), // production by default
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.error).toContain("250002");
    expect(result.error).toMatch(/Rating API is added to your app/);
    // Not an environment problem when already on production.
    expect(result.error).not.toMatch(/switching the UPS environment/);
  });

  it("adds the environment caveat when on CIE", async () => {
    http.rating = { status: 401, body: authError };
    const settings = await getSettings(env.DB, shopId);

    const result = await quoteShipment(
      await deps({ settings: { ...settings, upsEnv: "cie" } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.error).toMatch(/Rating API is added to your app/);
    expect(result.error).toMatch(/switching the UPS environment/);
  });

  it("does not add the hint to unrelated CIE failures", async () => {
    http.rating = {
      status: 400,
      body: { response: { errors: [{ code: "111100", message: "Invalid postal code" }] } },
    };
    const settings = await getSettings(env.DB, shopId);

    const result = await quoteShipment(
      await deps({ settings: { ...settings, upsEnv: "cie" } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.error).toContain("Invalid postal code");
    expect(result.error).not.toMatch(/Switch the UPS environment/);
  });
});

describe("quoteShipment: timeouts", () => {
  it("aborts a slow UPS call and falls back rather than blowing Shopify's budget", async () => {
    // Shopify allows 10s total with no retries, so a hung UPS call must be cut
    // off well before that or the customer sees no shipping option at all.
    http.ratingDelayMs = 5000;

    const started = Date.now();
    const result = await quoteShipment(
      await deps({ upsTimeoutMs: 150 }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(result.error).toMatch(/timed out after 150ms/);
    expect(result.fallbackUsed).toBe(true);
    expect(result.rates[0]!.service_code).toBe("FALLBACK");
  });

  it("succeeds when UPS answers just inside the budget", async () => {
    http.ratingDelayMs = 50;

    const result = await quoteShipment(
      await deps({ upsTimeoutMs: 3000 }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.error).toBeUndefined();
    expect(result.fallbackUsed).toBe(false);
  });

  it("reports the whole quote duration even when it fails", async () => {
    http.ratingDelayMs = 5000;
    const result = await quoteShipment(
      await deps({ upsTimeoutMs: 100 }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.durationMs).toBeGreaterThanOrEqual(100);
  });
});

describe("quoteShipment: malformed input", () => {
  it("handles a line item with a null product id", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (payload.rate.items[0] as any).product_id = null;

    const result = await quoteShipment(await deps(), payload);

    // No product id means no tags, so it takes the unmatched path rather than
    // throwing.
    expect(result.warnings.join(" ")).toContain("no configured tag");
    expect(result.packages.length).toBeGreaterThan(0);
  });

  it("ignores a line with zero or negative quantity", async () => {
    const payload = carrierPayload([
      { productId: 111, quantity: 1, grams: 2268 },
      { productId: 222, quantity: 0, grams: 1361 },
    ]);
    (payload.rate.items[1] as any).quantity = -3;

    const result = await quoteShipment(await deps(), payload);

    expect(result.packing.boxes).toHaveLength(1);
    expect(result.packing.boxes[0]!.contents).toHaveLength(1);
  });

  it("treats a negative weight as zero rather than shipping negative pounds", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: -500 }]);
    const result = await quoteShipment(await deps(), payload);

    const weight = Number(
      http.ratingCalls[0]!.body.RateRequest.Shipment.Package[0].PackageWeight.Weight,
    );
    expect(weight).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  });

  it("echoes the cart currency back on every rate", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    payload.rate.currency = "CAD";

    const result = await quoteShipment(await deps(), payload);
    for (const rate of result.rates) expect(rate.currency).toBe("CAD");
  });

  it("quotes an international destination without special-casing", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    Object.assign(payload.rate.destination, {
      country: "CA",
      province: "ON",
      city: "Toronto",
      postal_code: "M5H 2N2",
    });

    await quoteShipment(await deps(), payload);

    const address = http.ratingCalls[0]!.body.RateRequest.Shipment.ShipTo.Address;
    expect(address.CountryCode).toBe("CA");
    expect(address.PostalCode).toBe("M5H 2N2");
  });
});

describe("quoteShipment: unmatched items", () => {
  it("ships an untagged item in its own smallest box by default", async () => {
    await writeTags(env.DB, shopId, [{ id: "333", tags: ["Mulch"] }]);

    const result = await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 333, quantity: 2, grams: 9072 }]),
    );

    expect(result.packages).toHaveLength(2);
    expect(result.warnings.join(" ")).toContain("own");
    expect(result.rates.length).toBeGreaterThan(0);
  });

  it("returns no rates when configured to error on unmatched items", async () => {
    await writeTags(env.DB, shopId, [{ id: "333", tags: ["Mulch"] }]);
    const settings = await getSettings(env.DB, shopId);

    const result = await quoteShipment(
      await deps({ settings: { ...settings, unmatchedTagBehavior: "error" } }),
      carrierPayload([{ productId: 333, quantity: 1, grams: 9072 }]),
    );

    expect(result.rates).toEqual([]);
    expect(result.error).toContain("no configured packing tag");
    expect(http.ratingCalls).toHaveLength(0);
  });

  it("drops unmatched items when configured to ignore them", async () => {
    await writeTags(env.DB, shopId, [{ id: "333", tags: ["Mulch"] }]);
    const settings = await getSettings(env.DB, shopId);

    const result = await quoteShipment(
      await deps({ settings: { ...settings, unmatchedTagBehavior: "ignore" } }),
      carrierPayload([
        { productId: 111, quantity: 1, grams: 2268 },
        { productId: 333, quantity: 1, grams: 9072 },
      ]),
    );

    // Only the big_tree is packed; the Mulch is dropped.
    expect(result.packages).toHaveLength(1);
  });

  it("returns an error when there is nothing shippable at all", async () => {
    const settings = await getSettings(env.DB, shopId);
    const result = await quoteShipment(
      await deps({ settings: { ...settings, unmatchedTagBehavior: "ignore" } }),
      carrierPayload([]),
    );

    expect(result.rates).toEqual([]);
    expect(result.error).toBe("Nothing to ship after packing");
  });

  it("warns but still quotes when the tag lookup fails outright", async () => {
    const failing = {
      shopDomain: "x",
      apiVersion: "2026-10",
      request: () => Promise.reject(new Error("Shopify is down")),
    };

    const result = await quoteShipment(
      await deps({ adminClient: failing }),
      carrierPayload([{ productId: 999, quantity: 1, grams: 2268 }]),
    );

    expect(result.warnings.join(" ")).toContain("Tag lookup failed");
    expect(result.rates.length).toBeGreaterThan(0); // own_box fallback still ships
  });
});

describe("quoteShipment: incomplete addresses", () => {
  it("refuses a blank origin instead of letting UPS reject it", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    Object.assign(payload.rate.origin, { city: "", postal_code: "", province: "" });

    const result = await quoteShipment(await deps(), payload);

    expect(http.ratingCalls).toHaveLength(0); // no wasted round trip
    expect(result.error).toMatch(/Origin address is incomplete/);
    expect(result.error).toMatch(/missing postal code, city, state/);
    expect(result.error).toMatch(/Origin override/); // says where to fix it
    expect(result.fallbackUsed).toBe(true); // checkout still gets a number
  });

  it("refuses a blank destination", async () => {
    const payload = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    Object.assign(payload.rate.destination, { city: "", postal_code: "" });

    const result = await quoteShipment(await deps(), payload);

    expect(http.ratingCalls).toHaveLength(0);
    expect(result.error).toMatch(/Destination address is incomplete/);
  });

  it("does not let a blank origin override clobber Shopify's origin", async () => {
    // The regression that matters: a merchant who types in an origin field and
    // clears it again stores "" there. With `??` that empty string would win
    // over the real origin Shopify sends and break every checkout quote.
    const settings = await getSettings(env.DB, shopId);
    const result = await quoteShipment(
      await deps({
        settings: {
          ...settings,
          origin: { address1: "", city: "", province: "", postalCode: "", country: "" },
        },
      }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(result.error).toBeUndefined();
    const address = http.ratingCalls[0]!.body.RateRequest.Shipment.ShipFrom.Address;
    expect(address.City).toBe("Portland");
    expect(address.PostalCode).toBe("97201");
    expect(address.StateProvinceCode).toBe("OR");
  });

  it("lets a partial override fill only the fields it sets", async () => {
    const settings = await getSettings(env.DB, shopId);
    await quoteShipment(
      await deps({ settings: { ...settings, origin: { city: "Salem", postalCode: "" } } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    const address = http.ratingCalls[0]!.body.RateRequest.Shipment.ShipFrom.Address;
    expect(address.City).toBe("Salem"); // override wins
    expect(address.PostalCode).toBe("97201"); // blank override falls through
  });

  it("trims whitespace-only values", async () => {
    const settings = await getSettings(env.DB, shopId);
    await quoteShipment(
      await deps({ settings: { ...settings, origin: { city: "   " } } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(
      http.ratingCalls[0]!.body.RateRequest.Shipment.ShipFrom.Address.City,
    ).toBe("Portland");
  });
});

describe("quoteShipment: address handling", () => {
  it("marks residential destinations and drops the flag for companies", async () => {
    await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    const commercial = carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]);
    (commercial.rate.destination as any).company_name = "Acme Landscaping";
    await quoteShipment(await deps(), commercial);

    expect(http.ratingCalls[0]!.body.RateRequest.Shipment.ShipTo.Address).toHaveProperty(
      "ResidentialAddressIndicator",
    );
    expect(http.ratingCalls[1]!.body.RateRequest.Shipment.ShipTo.Address).not.toHaveProperty(
      "ResidentialAddressIndicator",
    );
  });

  it("prefers the configured origin override over Shopify's origin", async () => {
    const settings = await getSettings(env.DB, shopId);
    await quoteShipment(
      await deps({
        settings: { ...settings, origin: { city: "Salem", postalCode: "97301" } },
      }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    const address = http.ratingCalls[0]!.body.RateRequest.Shipment.ShipFrom.Address;
    expect(address.City).toBe("Salem");
    expect(address.PostalCode).toBe("97301");
    // Not overridden, so Shopify's value survives.
    expect(address.StateProvinceCode).toBe("OR");
  });

  it("sends the configured customer classification", async () => {
    const settings = await getSettings(env.DB, shopId);
    await quoteShipment(
      await deps({ settings: { ...settings, customerClassification: "04" } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(http.ratingCalls[0]!.body.RateRequest.CustomerClassification.Code).toBe("04");
  });

  it("targets the production host by default", async () => {
    await quoteShipment(
      await deps(),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(http.ratingCalls[0]!.url).toContain("onlinetools.ups.com");
  });

  it("targets the CIE host only when explicitly configured", async () => {
    const settings = await getSettings(env.DB, shopId);
    await quoteShipment(
      await deps({ settings: { ...settings, upsEnv: "cie" } }),
      carrierPayload([{ productId: 111, quantity: 1, grams: 2268 }]),
    );

    expect(http.ratingCalls[0]!.url).toContain("wwwcie.ups.com");
  });
});
