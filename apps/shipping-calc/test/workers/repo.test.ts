import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getBoxes,
  getServices,
  getSettings,
  getShopByDomain,
  getShopByToken,
  tagPrecedence,
} from "../../src/config/repo.js";
import { ensureShop, seedDefaults } from "../../src/config/seed.js";
import { resetDatabase, seedShop } from "./helpers.js";

beforeEach(resetDatabase);

describe("ensureShop", () => {
  it("creates a shop with an unguessable callback token and seeds defaults", async () => {
    const { shopId, callbackToken, created } = await ensureShop(env.DB, "a.myshopify.com");

    expect(created).toBe(true);
    expect(callbackToken).toMatch(/^[0-9a-f]{32}$/);

    expect(await getBoxes(env.DB, shopId)).toHaveLength(2);
    expect(await getServices(env.DB, shopId)).toHaveLength(4);
    expect((await getSettings(env.DB, shopId)).upsEnv).toBe("production");
  });

  it("is idempotent and keeps the same token", async () => {
    const first = await ensureShop(env.DB, "a.myshopify.com");
    const second = await ensureShop(env.DB, "a.myshopify.com");

    expect(second.created).toBe(false);
    expect(second.shopId).toBe(first.shopId);
    expect(second.callbackToken).toBe(first.callbackToken);
    expect(await getBoxes(env.DB, first.shopId)).toHaveLength(2);
  });

  it("gives different shops different tokens", async () => {
    const a = await ensureShop(env.DB, "a.myshopify.com");
    const b = await ensureShop(env.DB, "b.myshopify.com");

    expect(a.callbackToken).not.toBe(b.callbackToken);
  });

  it("does not duplicate example boxes when defaults are re-seeded", async () => {
    const { shopId } = await ensureShop(env.DB, "a.myshopify.com");
    await seedDefaults(env.DB, shopId);
    await seedDefaults(env.DB, shopId);

    expect(await getBoxes(env.DB, shopId)).toHaveLength(2);
    expect(await getServices(env.DB, shopId)).toHaveLength(4);
  });
});

describe("shop lookup", () => {
  it("finds a shop by callback token and by domain", async () => {
    const { shopId, callbackToken } = await seedShop("a.myshopify.com");

    expect((await getShopByToken(env.DB, callbackToken))?.id).toBe(shopId);
    expect((await getShopByDomain(env.DB, "a.myshopify.com"))?.id).toBe(shopId);
  });

  it("returns null for an unknown token", async () => {
    await seedShop();
    expect(await getShopByToken(env.DB, "nope")).toBeNull();
  });
});

describe("getBoxes", () => {
  it("assembles the permitted-combination table from its three tables", async () => {
    const { shopId } = await seedShop();
    const boxes = await getBoxes(env.DB, shopId);

    const big = boxes.find((b) => b.name === "Big Box")!;
    expect(big.lengthIn).toBe(95);
    expect(big.tareWeightLb).toBe(2);
    expect(big.maxWeightLb).toBe(150);
    expect(big.costHintCents).toBeNull();

    const combos = big.loadouts.map((l) => l.items);
    expect(combos).toContainEqual({ big_tree: 2 });
    expect(combos).toContainEqual({ small_tree: 3 });
    expect(combos).toContainEqual({ big_tree: 1, small_tree: 1 });
  });

  it("excludes disabled boxes", async () => {
    const { shopId } = await seedShop();
    await env.DB.prepare(`UPDATE boxes SET enabled = 0 WHERE name = 'Small Box'`).run();

    const boxes = await getBoxes(env.DB, shopId);
    expect(boxes.map((b) => b.name)).toEqual(["Big Box"]);
  });

  it("drops loadouts that have no items", async () => {
    const { shopId } = await seedShop();
    const box = await env.DB.prepare(`SELECT id FROM boxes LIMIT 1`).first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO box_loadouts (box_id, sort_order) VALUES (?, 99)`)
      .bind(box!.id)
      .run();

    const boxes = await getBoxes(env.DB, shopId);
    for (const b of boxes) {
      for (const loadout of b.loadouts) {
        expect(Object.keys(loadout.items).length).toBeGreaterThan(0);
      }
    }
  });

  it("scopes boxes to the right shop", async () => {
    const a = await seedShop("a.myshopify.com");
    const b = await seedShop("b.myshopify.com");
    await env.DB.prepare(`DELETE FROM boxes WHERE shop_id = ?`).bind(b.shopId).run();

    expect(await getBoxes(env.DB, a.shopId)).toHaveLength(2);
    expect(await getBoxes(env.DB, b.shopId)).toHaveLength(0);
  });

  it("returns an empty list for an unknown shop", async () => {
    expect(await getBoxes(env.DB, 9999)).toEqual([]);
  });
});

describe("getSettings", () => {
  it("returns documented defaults for a fresh shop", async () => {
    const { shopId } = await seedShop();
    const settings = await getSettings(env.DB, shopId);

    expect(settings).toMatchObject({
      residentialDefault: true,
      customerClassification: "01",
      // Production, not CIE: CIE returns synthetic rates, so it must never be
      // what a store gets by accident.
      upsEnv: "production",
      handlingFeeCents: 0,
      fallbackMode: "flat_per_box",
      fallbackCentsPerBox: 2500,
      unmatchedTagBehavior: "own_box",
    });
    expect(settings.origin).toEqual({});
  });

  it("reads back stored values, including the origin override", async () => {
    const { shopId } = await seedShop();
    await env.DB.prepare(
      `UPDATE settings SET origin_json = ?, ups_env = 'production',
         residential_default = 0, fallback_mode = 'none',
         unmatched_tag_behavior = 'error', handling_fee_cents = 350
       WHERE shop_id = ?`,
    )
      .bind(JSON.stringify({ city: "Portland", postalCode: "97201" }), shopId)
      .run();

    const settings = await getSettings(env.DB, shopId);
    expect(settings.origin).toEqual({ city: "Portland", postalCode: "97201" });
    expect(settings.upsEnv).toBe("production");
    expect(settings.residentialDefault).toBe(false);
    expect(settings.fallbackMode).toBe("none");
    expect(settings.unmatchedTagBehavior).toBe("error");
    expect(settings.handlingFeeCents).toBe(350);
  });

  it("falls back to safe defaults when origin_json is corrupt", async () => {
    const { shopId } = await seedShop();
    await env.DB.prepare(`UPDATE settings SET origin_json = 'not json' WHERE shop_id = ?`)
      .bind(shopId)
      .run();

    expect((await getSettings(env.DB, shopId)).origin).toEqual({});
  });

  it("returns defaults rather than throwing for a shop with no settings row", async () => {
    const settings = await getSettings(env.DB, 9999);
    expect(settings.upsEnv).toBe("production");
    expect(settings.fallbackMode).toBe("flat_per_box");
  });
});

describe("getServices", () => {
  it("returns services in configured sort order", async () => {
    const { shopId } = await seedShop();
    const services = await getServices(env.DB, shopId);

    expect(services.map((s) => s.upsServiceCode)).toEqual(["03", "12", "02", "01"]);
    expect(services.every((s) => s.enabled)).toBe(true);
  });
});

describe("tagPrecedence", () => {
  it("orders tags by first appearance across boxes and loadouts", async () => {
    const { shopId } = await seedShop();
    const boxes = await getBoxes(env.DB, shopId);

    // Big Box sorts first; its first loadout is big_tree, then small_tree.
    expect(tagPrecedence(boxes)).toEqual(["big_tree", "small_tree"]);
  });

  it("returns an empty list when nothing is configured", () => {
    expect(tagPrecedence([])).toEqual([]);
  });
});
