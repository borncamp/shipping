import { DEFAULT_ENABLED_SERVICES, upsServiceName } from "../ups/services.js";

/**
 * First-run defaults. The box table below is a worked example, not a guess at
 * the merchant's real boxes -- it exists so the admin UI opens onto something
 * concrete and the Test Rate screen works immediately.
 *
 *   permit_in_big_box(2 big_tree, 3 small_tree, 1 big_tree + 1 small_tree)
 *   permit_in_small_box(2 small_tree)
 */
const EXAMPLE_BOXES = [
  {
    name: "Big Box",
    lengthIn: 95,
    widthIn: 6,
    heightIn: 6,
    tareWeightLb: 2,
    maxWeightLb: 150,
    loadouts: [{ big_tree: 2 }, { small_tree: 3 }, { big_tree: 1, small_tree: 1 }],
  },
  {
    name: "Small Box",
    lengthIn: 30,
    widthIn: 8,
    heightIn: 8,
    tareWeightLb: 1,
    maxWeightLb: 150,
    loadouts: [{ small_tree: 2 }],
  },
];

/**
 * Starting shipping-tag vocabulary. Seeded so box rules can be built before any
 * product carries these tags -- otherwise the picker has nothing to offer and
 * setup deadlocks.
 */
export const DEFAULT_SHIPPING_TAGS = [
  "big_tree",
  "small_tree",
  "big_shrub",
  "small_shrub",
  "plug",
];

export async function ensureShop(
  db: D1Database,
  shopDomain: string,
): Promise<{ shopId: number; callbackToken: string; created: boolean }> {
  const existing = await db
    .prepare(`SELECT id, callback_token FROM shops WHERE shop_domain = ?`)
    .bind(shopDomain)
    .first<{ id: number; callback_token: string }>();

  if (existing) {
    return { shopId: existing.id, callbackToken: existing.callback_token, created: false };
  }

  const callbackToken = crypto.randomUUID().replace(/-/g, "");
  const inserted = await db
    .prepare(
      `INSERT INTO shops (shop_domain, callback_token) VALUES (?, ?) RETURNING id`,
    )
    .bind(shopDomain, callbackToken)
    .first<{ id: number }>();

  const shopId = inserted!.id;
  await seedDefaults(db, shopId);
  return { shopId, callbackToken, created: true };
}

export async function seedDefaults(db: D1Database, shopId: number): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO settings (shop_id) VALUES (?)`)
    .bind(shopId)
    .run();

  await db.batch(
    DEFAULT_SHIPPING_TAGS.map((tag, index) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO shipping_tags (shop_id, tag, sort_order) VALUES (?, ?, ?)`,
        )
        .bind(shopId, tag, index),
    ),
  );

  const services = DEFAULT_ENABLED_SERVICES.map((code, index) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO service_config
           (shop_id, ups_service_code, display_name, enabled, sort_order, percent_adjust)
         VALUES (?, ?, ?, 1, ?, 0)`,
      )
      .bind(shopId, code, upsServiceName(code), index),
  );
  await db.batch(services);

  const boxCount = await db
    .prepare(`SELECT COUNT(*) AS n FROM boxes WHERE shop_id = ?`)
    .bind(shopId)
    .first<{ n: number }>();
  if ((boxCount?.n ?? 0) > 0) return;

  for (const [index, box] of EXAMPLE_BOXES.entries()) {
    const row = await db
      .prepare(
        `INSERT INTO boxes
           (shop_id, name, sort_order, length_in, width_in, height_in,
            tare_weight_lb, max_weight_lb)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(
        shopId,
        box.name,
        index,
        box.lengthIn,
        box.widthIn,
        box.heightIn,
        box.tareWeightLb,
        box.maxWeightLb,
      )
      .first<{ id: number }>();

    for (const [loadoutIndex, items] of box.loadouts.entries()) {
      const loadout = await db
        .prepare(
          `INSERT INTO box_loadouts (box_id, sort_order) VALUES (?, ?) RETURNING id`,
        )
        .bind(row!.id, loadoutIndex)
        .first<{ id: number }>();

      await db.batch(
        Object.entries(items).map(([tag, qty]) =>
          db
            .prepare(
              `INSERT INTO box_loadout_items (loadout_id, tag, qty) VALUES (?, ?, ?)`,
            )
            .bind(loadout!.id, tag, qty),
        ),
      );
    }
  }
}
