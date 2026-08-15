import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminClient } from "../../src/shopify/admin.js";
import { deleteTags, resolveProductTags, writeTags } from "../../src/shopify/tags.js";
import { resetDatabase, seedShop } from "./helpers.js";

let shopId: number;

beforeEach(async () => {
  await resetDatabase();
  ({ shopId } = await seedShop());
});

/** Stub Admin client that records how many times it was asked. */
function stubClient(tagsById: Record<string, string[]>): AdminClient & { calls: number } {
  const client = {
    shopDomain: "test-shop.myshopify.com",
    apiVersion: "2026-10",
    calls: 0,
    async request<T>(_query: string, variables?: Record<string, unknown>): Promise<T> {
      client.calls++;
      const ids = (variables?.ids as string[]) ?? [];
      return {
        nodes: ids.map((gid) => {
          const numeric = gid.split("/").pop()!;
          return tagsById[numeric] ? { id: gid, tags: tagsById[numeric] } : null;
        }),
      } as T;
    },
  };
  return client;
}

describe("resolveProductTags", () => {
  it("serves from cache without calling the Admin API", async () => {
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["big_tree"] }]);
    const client = stubClient({});

    const resolved = await resolveProductTags(env.DB, shopId, ["111"], client);

    expect(resolved.get("111")).toEqual(["big_tree"]);
    expect(client.calls).toBe(0);
  });

  it("falls back to a live lookup on cache miss and writes through", async () => {
    const client = stubClient({ "222": ["small_tree", "sale"] });

    const resolved = await resolveProductTags(env.DB, shopId, ["222"], client);
    expect(resolved.get("222")).toEqual(["small_tree", "sale"]);
    expect(client.calls).toBe(1);

    // Second call is served from the cache written by the first.
    const again = await resolveProductTags(env.DB, shopId, ["222"], client);
    expect(again.get("222")).toEqual(["small_tree", "sale"]);
    expect(client.calls).toBe(1);
  });

  it("looks up only the missing ids in a mixed batch", async () => {
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["big_tree"] }]);
    const client = stubClient({ "222": ["small_tree"] });

    const resolved = await resolveProductTags(env.DB, shopId, ["111", "222"], client);

    expect(resolved.get("111")).toEqual(["big_tree"]);
    expect(resolved.get("222")).toEqual(["small_tree"]);
    expect(client.calls).toBe(1);
  });

  it("deduplicates repeated ids", async () => {
    const client = stubClient({ "222": ["small_tree"] });
    const resolved = await resolveProductTags(env.DB, shopId, ["222", "222", "222"], client);

    expect(resolved.size).toBe(1);
    expect(client.calls).toBe(1);
  });

  it("returns nothing for an empty id list and never calls the API", async () => {
    const client = stubClient({});
    expect((await resolveProductTags(env.DB, shopId, [], client)).size).toBe(0);
    expect(client.calls).toBe(0);
  });

  it("skips the live lookup when there is no Admin client", async () => {
    const resolved = await resolveProductTags(env.DB, shopId, ["999"], null);
    expect(resolved.size).toBe(0);
  });

  it("tolerates the API returning null for a deleted product", async () => {
    const client = stubClient({});
    const resolved = await resolveProductTags(env.DB, shopId, ["deleted"], client);
    expect(resolved.size).toBe(0);
  });

  it("keeps caches separate between shops", async () => {
    const other = await seedShop("other.myshopify.com");
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["big_tree"] }]);

    const resolved = await resolveProductTags(env.DB, other.shopId, ["111"], null);
    expect(resolved.size).toBe(0);
  });

  it("propagates a failing Admin lookup so the caller can degrade", async () => {
    const failing: AdminClient = {
      shopDomain: "x",
      apiVersion: "2026-10",
      request: () => Promise.reject(new Error("Shopify is down")),
    };

    await expect(
      resolveProductTags(env.DB, shopId, ["333"], failing),
    ).rejects.toThrow("Shopify is down");
  });
});

describe("writeTags", () => {
  it("upserts rather than duplicating", async () => {
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["big_tree"] }]);
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["small_tree"] }]);

    const rows = await env.DB.prepare(
      `SELECT tags_json FROM product_tags WHERE shop_id = ? AND product_id = '111'`,
    )
      .bind(shopId)
      .all<{ tags_json: string }>();

    expect(rows.results).toHaveLength(1);
    expect(JSON.parse(rows.results[0]!.tags_json)).toEqual(["small_tree"]);
  });

  it("handles a batch larger than one chunk", async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      id: String(i),
      tags: ["small_tree"],
    }));
    await writeTags(env.DB, shopId, entries);

    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM product_tags WHERE shop_id = ?`,
    )
      .bind(shopId)
      .first<{ n: number }>();
    expect(count?.n).toBe(120);
  });

  it("is a no-op for an empty list", async () => {
    await expect(writeTags(env.DB, shopId, [])).resolves.toBeUndefined();
  });

  it("stores an empty tag array without corrupting reads", async () => {
    await writeTags(env.DB, shopId, [{ id: "111", tags: [] }]);
    const resolved = await resolveProductTags(env.DB, shopId, ["111"], null);
    expect(resolved.get("111")).toEqual([]);
  });
});

describe("deleteTags", () => {
  it("removes a cached product", async () => {
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["big_tree"] }]);
    await deleteTags(env.DB, shopId, "111");

    expect((await resolveProductTags(env.DB, shopId, ["111"], null)).size).toBe(0);
  });

  it("is harmless for an unknown product", async () => {
    await expect(deleteTags(env.DB, shopId, "nope")).resolves.toBeUndefined();
  });
});

describe("corrupt cache rows", () => {
  it("degrades to no tags rather than throwing", async () => {
    await env.DB.prepare(
      `INSERT INTO product_tags (shop_id, product_id, tags_json) VALUES (?, '111', 'not json')`,
    )
      .bind(shopId)
      .run();

    const resolved = await resolveProductTags(env.DB, shopId, ["111"], null);
    expect(resolved.get("111")).toEqual([]);
  });
});
