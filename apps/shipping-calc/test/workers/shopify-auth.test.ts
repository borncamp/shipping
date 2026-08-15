import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { adminClientFor, getShopifyAccessToken } from "../../src/shopify/auth.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase } from "./helpers.js";

/**
 * Legacy admin-created custom apps handed out a permanent shpat_ token. Those
 * were discontinued on 1 Jan 2026, so tokens now come from the client
 * credentials grant and expire every 24 hours. If caching or refresh is wrong,
 * checkout either pays an extra round trip on every quote or breaks outright
 * once the token ages out.
 */

const SHOP = "test-shop.myshopify.com";

let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
});

afterEach(() => vi.unstubAllGlobals());

const tokenCalls = () => http.calls.filter((c) => c.url.includes("/admin/oauth/access_token"));

describe("getShopifyAccessToken", () => {
  it("exchanges client credentials for a token", async () => {
    const token = await getShopifyAccessToken(env.DB, SHOP, "client-id", "client-secret");

    expect(token).toBe("shpca_test_token");
    expect(tokenCalls()).toHaveLength(1);

    const call = tokenCalls()[0]!;
    expect(call.url).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(call.method).toBe("POST");
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");

    const params = new URLSearchParams(String(call.body));
    expect(params.get("grant_type")).toBe("client_credentials");
    expect(params.get("client_id")).toBe("client-id");
    expect(params.get("client_secret")).toBe("client-secret");
  });

  it("reuses the cached token instead of re-authenticating on every quote", async () => {
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");

    expect(tokenCalls()).toHaveLength(1);
  });

  it("shares the token across isolates through D1", async () => {
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");

    clearCacheMemo(); // simulate a cold isolate
    expect(await getShopifyAccessToken(env.DB, SHOP, "id", "secret")).toBe("shpca_test_token");
    expect(tokenCalls()).toHaveLength(1);
  });

  it("caches per shop domain", async () => {
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");
    await getShopifyAccessToken(env.DB, "other.myshopify.com", "id", "secret");

    expect(tokenCalls()).toHaveLength(2);
  });

  it("refreshes early so a token never expires mid-request", async () => {
    await getShopifyAccessToken(env.DB, SHOP, "id", "secret");

    const row = await env.DB.prepare(
      `SELECT expires_at FROM kv_cache WHERE k = ?`,
    )
      .bind(`shopify:token:${SHOP}`)
      .first<{ expires_at: number }>();

    const ttl = row!.expires_at - Math.floor(Date.now() / 1000);
    // 86399 less the 300s safety margin.
    expect(ttl).toBeLessThanOrEqual(86_399 - 300);
    expect(ttl).toBeGreaterThan(86_399 - 300 - 5);
  });

  it("re-authenticates after the token expires", async () => {
    http.shopifyToken.body = { access_token: "first", expires_in: 400 };
    expect(await getShopifyAccessToken(env.DB, SHOP, "id", "secret")).toBe("first");

    http.shopifyToken.body = { access_token: "second", expires_in: 86_399 };

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 101_000); // TTL was 400 - 300 = 100s
    try {
      clearCacheMemo();
      expect(await getShopifyAccessToken(env.DB, SHOP, "id", "secret")).toBe("second");
    } finally {
      vi.useRealTimers();
    }

    expect(tokenCalls()).toHaveLength(2);
  });

  it("explains the organization requirement when Shopify rejects the grant", async () => {
    // The most common cause of a 401 here is the app and store living in
    // different Shopify organizations, which the raw error does not say.
    http.shopifyToken = { status: 401, body: { error: "invalid_client" } };

    await expect(getShopifyAccessToken(env.DB, SHOP, "bad", "creds")).rejects.toThrow(
      /same Shopify organization/,
    );
  });

  it("includes the status and body on failure", async () => {
    http.shopifyToken = { status: 400, body: { error: "invalid_request" } };

    await expect(getShopifyAccessToken(env.DB, SHOP, "id", "secret")).rejects.toThrow(
      /\(400\).*invalid_request/s,
    );
  });

  it("throws when the response carries no access token", async () => {
    http.shopifyToken.body = { scope: "read_products" };

    await expect(getShopifyAccessToken(env.DB, SHOP, "id", "secret")).rejects.toThrow(
      /no access_token/,
    );
  });

  it("throws a readable error on a non-JSON response", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>maintenance</html>", { status: 200 }));

    await expect(getShopifyAccessToken(env.DB, SHOP, "id", "secret")).rejects.toThrow(
      /non-JSON token response/,
    );
  });

  it("does not cache a failed grant", async () => {
    http.shopifyToken = { status: 500, body: {} };
    await expect(getShopifyAccessToken(env.DB, SHOP, "id", "secret")).rejects.toThrow();

    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM kv_cache`).first<{ n: number }>();
    expect(row!.n).toBe(0);
  });

  it("defaults the lifetime when expires_in is missing", async () => {
    http.shopifyToken.body = { access_token: "tok" };
    await expect(getShopifyAccessToken(env.DB, SHOP, "id", "secret")).resolves.toBe("tok");
  });
});

describe("adminClientFor", () => {
  it("builds a client that authenticates with the fetched token", async () => {
    const client = await adminClientFor(env.DB, SHOP, "id", "secret", "2026-10");
    http.graphql = { Shop: { shop: { name: "Nursery" } } };

    await client.request("query Shop { shop { name } }");

    const graphqlCall = http.calls.find((c) => c.url.includes("graphql.json"))!;
    expect(graphqlCall.headers["x-shopify-access-token"]).toBe("shpca_test_token");
    expect(graphqlCall.url).toContain("/admin/api/2026-10/graphql.json");
  });

  it("propagates a token failure rather than returning a broken client", async () => {
    http.shopifyToken = { status: 401, body: { error: "invalid_client" } };

    await expect(adminClientFor(env.DB, SHOP, "id", "secret", "2026-10")).rejects.toThrow();
  });
});
