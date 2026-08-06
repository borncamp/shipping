import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { getUpsToken } from "../../src/ups/oauth.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase } from "./helpers.js";

/**
 * Token handling matters more than it looks: re-authenticating on every rate
 * request adds a round trip inside Shopify's 10s budget, and caching a token
 * past its expiry means every checkout fails until it rolls over.
 */

let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  http = installFetchStub();
});

afterEach(() => vi.unstubAllGlobals());

const oauthCalls = () => http.calls.filter((c) => c.url.includes("/oauth/token"));

describe("getUpsToken", () => {
  it("fetches a token with HTTP basic auth and the client-credentials grant", async () => {
    const token = await getUpsToken(env.DB, "cie", "my-id", "my-secret");

    expect(token).toBe("test-token");
    expect(oauthCalls()).toHaveLength(1);

    const call = oauthCalls()[0]!;
    expect(call.url).toBe("https://wwwcie.ups.com/security/v1/oauth/token");
    expect(call.method).toBe("POST");
    expect(call.headers["authorization"]).toBe(`Basic ${btoa("my-id:my-secret")}`);
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(call.body).toBe("grant_type=client_credentials");
  });

  it("uses the production host when asked", async () => {
    await getUpsToken(env.DB, "production", "id", "secret");
    expect(oauthCalls()[0]!.url).toBe("https://onlinetools.ups.com/security/v1/oauth/token");
  });

  it("reuses the cached token instead of re-authenticating", async () => {
    await getUpsToken(env.DB, "cie", "id", "secret");
    await getUpsToken(env.DB, "cie", "id", "secret");
    await getUpsToken(env.DB, "cie", "id", "secret");

    expect(oauthCalls()).toHaveLength(1);
  });

  it("shares the cached token across isolates via D1, not just process memory", async () => {
    await getUpsToken(env.DB, "cie", "id", "secret");

    // Simulate a cold isolate: the memo is gone but the D1 row remains.
    clearCacheMemo();
    const token = await getUpsToken(env.DB, "cie", "id", "secret");

    expect(token).toBe("test-token");
    expect(oauthCalls()).toHaveLength(1);
  });

  it("caches CIE and production tokens separately", async () => {
    await getUpsToken(env.DB, "cie", "id", "secret");
    await getUpsToken(env.DB, "production", "id", "secret");

    expect(oauthCalls()).toHaveLength(2);
  });

  it("applies a safety margin so a nearly-expired token is never handed out", async () => {
    http.oauth.body = { access_token: "tok", expires_in: 14400, token_type: "Bearer" };
    await getUpsToken(env.DB, "cie", "id", "secret");

    const row = await env.DB.prepare(
      `SELECT expires_at FROM kv_cache WHERE k = 'ups:token:cie'`,
    ).first<{ expires_at: number }>();

    const ttl = row!.expires_at - Math.floor(Date.now() / 1000);
    // 14400 less the 300s margin, allowing a second of slack for test timing.
    expect(ttl).toBeGreaterThan(14400 - 300 - 5);
    expect(ttl).toBeLessThanOrEqual(14400 - 300);
  });

  it("re-authenticates once the cached token expires", async () => {
    http.oauth.body = { access_token: "first", expires_in: 400, token_type: "Bearer" };
    expect(await getUpsToken(env.DB, "cie", "id", "secret")).toBe("first");

    http.oauth.body = { access_token: "second", expires_in: 14400, token_type: "Bearer" };

    // TTL is 400 - 300 margin = 100s. Jump past it.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 101_000);
    try {
      clearCacheMemo();
      expect(await getUpsToken(env.DB, "cie", "id", "secret")).toBe("second");
    } finally {
      vi.useRealTimers();
    }

    expect(oauthCalls()).toHaveLength(2);
  });

  it("never caches for less than a minute, even on an absurd expires_in", async () => {
    http.oauth.body = { access_token: "tok", expires_in: 1, token_type: "Bearer" };
    await getUpsToken(env.DB, "cie", "id", "secret");

    const row = await env.DB.prepare(
      `SELECT expires_at FROM kv_cache WHERE k = 'ups:token:cie'`,
    ).first<{ expires_at: number }>();

    expect(row!.expires_at - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(59);
  });

  it("defaults the lifetime when UPS omits expires_in", async () => {
    http.oauth.body = { access_token: "tok", token_type: "Bearer" };
    await expect(getUpsToken(env.DB, "cie", "id", "secret")).resolves.toBe("tok");
  });

  it("surfaces the UPS error body on failure", async () => {
    http.oauth = {
      status: 401,
      body: { response: { errors: [{ code: "10401", message: "ClientId is Invalid" }] } },
    };

    await expect(getUpsToken(env.DB, "cie", "bad", "creds")).rejects.toThrow(
      /UPS OAuth failed \(401\).*ClientId is Invalid/s,
    );
  });

  it("throws when the response carries no access token", async () => {
    http.oauth.body = { token_type: "Bearer" };
    await expect(getUpsToken(env.DB, "cie", "id", "secret")).rejects.toThrow(
      /no access_token/,
    );
  });

  it("does not cache a failed authentication", async () => {
    http.oauth = { status: 500, body: {} };
    await expect(getUpsToken(env.DB, "cie", "id", "secret")).rejects.toThrow();

    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM kv_cache WHERE k = 'ups:token:cie'`,
    ).first<{ n: number }>();
    expect(row!.n).toBe(0);
  });
});
