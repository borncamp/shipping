import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cacheGet, cacheSet } from "../../src/config/cache.js";
import { resetDatabase } from "./helpers.js";

beforeEach(resetDatabase);

describe("kv cache", () => {
  it("round-trips a value", async () => {
    await cacheSet(env.DB, "k1", "value", 60);
    expect(await cacheGet(env.DB, "k1")).toBe("value");
  });

  it("returns null for an unknown key", async () => {
    expect(await cacheGet(env.DB, "missing")).toBeNull();
  });

  it("overwrites on repeated set", async () => {
    await cacheSet(env.DB, "k1", "first", 60);
    await cacheSet(env.DB, "k1", "second", 60);
    expect(await cacheGet(env.DB, "k1")).toBe("second");
  });

  it("expires values once the TTL passes", async () => {
    await cacheSet(env.DB, "token", "abc", 60);
    expect(await cacheGet(env.DB, "token")).toBe("abc");

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
    try {
      expect(await cacheGet(env.DB, "token")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists across isolate memory, not just the in-process memo", async () => {
    await cacheSet(env.DB, "shared", "value", 300);

    const row = await env.DB.prepare(`SELECT v, expires_at FROM kv_cache WHERE k = 'shared'`)
      .first<{ v: string; expires_at: number }>();
    expect(row?.v).toBe("value");
    expect(row!.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("does not return a value whose row is already expired in the database", async () => {
    await env.DB.prepare(
      `INSERT INTO kv_cache (k, v, expires_at) VALUES ('stale', 'old', ?)`,
    )
      .bind(Math.floor(Date.now() / 1000) - 10)
      .run();

    expect(await cacheGet(env.DB, "stale")).toBeNull();
  });
});
