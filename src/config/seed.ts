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

/**
 * Starting pricing tiers: how much of the UPS published rate a customer pays,
 * by how far the parcel travels. Mirrors migration 0006 for fresh installs.
 *
 * Alaska, Hawaii and every non-US destination are deliberately absent -- they
 * fall through to the service's own percent_adjust rather than being bundled
 * into a band calibrated on contiguous-US ground freight.
 */
export const DEFAULT_PRICING_TIERS: Array<{
  name: string;
  percentAdjust: number;
  flatAdjustCents: number;
  states: string[];
}> = [
  {
    name: "Near",
    percentAdjust: -0.44,
    flatAdjustCents: 0,
    states: ["NY", "PA", "OH", "NJ", "DE", "MD", "DC", "CT", "MA", "VA", "WV", "MI"],
  },
  {
    name: "Mid",
    percentAdjust: -0.49,
    flatAdjustCents: 0,
    states: ["VT", "NH", "ME", "RI", "NC", "SC", "KY", "IN", "TN", "IL", "WI"],
  },
  {
    name: "Far",
    percentAdjust: -0.52,
    flatAdjustCents: 0,
    states: [
      "AL", "AZ", "AR", "CA", "CO", "FL", "GA", "ID", "IA", "KS", "LA", "MN", "MS",
      "MO", "MT", "NE", "NV", "NM", "ND", "OK", "OR", "SD", "TX", "UT", "WA", "WY",
    ],
  },
];

/**
 * The pricing rules a fresh install starts with.
 *
 * Mirrors migration 0009, which seeds the same rows for shops that already
 * existed. Without this a new shop would have an empty rules table and plugs
 * would be packed into a box nothing prices.
 */
export const DEFAULT_PRICING_RULES: Array<{
  name: string;
  enabled: boolean;
  priority: number;
  scope: "tag" | "box" | "order";
  scopeValue: string | null;
  statesNotIn?: string[];
  activeFrom?: string;
  activeTo?: string;
  subtotalMinCents?: number;
  action: string;
  actionValue: number;
  displayNameOverride?: string;
  notes: string;
}> = [
  {
    name: "Japanese beetle season restriction",
    enabled: true,
    priority: 0,
    scope: "order",
    scopeValue: null,
    statesNotIn: [
      "CT", "DE", "DC", "FL", "GA", "IL", "IN", "IA", "KY", "LA", "ME", "MD",
      "MA", "MI", "MN", "MO", "NH", "NJ", "NM", "NY", "NC", "OH", "PA", "RI",
      "SC", "SD", "TN", "VT", "VA", "WV", "WI",
    ],
    activeFrom: "06-01",
    activeTo: "10-31",
    action: "block",
    actionValue: 0,
    notes:
      "Blocks every cart to a state outside the listed set, June 1 to October 31. " +
      "Applies to trees and shrubs as much as plugs: a quarantine covers host material.",
  },
  {
    name: "Plug box flat rate",
    enabled: true,
    priority: 10,
    scope: "box",
    scopeValue: "Plug box 10x8x6",
    action: "set_price",
    actionValue: 1400,
    displayNameOverride: "First Week of May - UPS",
    notes:
      "One charge for the whole order however many trays it takes. set_price " +
      "replaces the plug amount outright, so the box count does not multiply it.",
  },
  {
    name: "Plug free shipping",
    enabled: true,
    priority: 20,
    scope: "box",
    scopeValue: "Plug box 10x8x6",
    subtotalMinCents: 4900,
    action: "free",
    actionValue: 0,
    notes: "Subtotal is over the lines inside this box, so tree value never counts.",
  },
  {
    name: "Box packing fee",
    enabled: true,
    priority: 30,
    scope: "box",
    scopeValue: "*",
    action: "flat_per_box",
    actionValue: 550,
    notes: "UPS-priced boxes only. Added after the tier, so never scaled by it.",
  },
  {
    name: "Handling",
    enabled: true,
    priority: 40,
    scope: "order",
    scopeValue: null,
    action: "flat_per_order",
    actionValue: 0,
    notes: "Replaces settings.handling_fee_cents, which was zero in production.",
  },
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

  await db.batch(
    DEFAULT_PRICING_TIERS.map((tier, index) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO pricing_tiers
             (shop_id, name, percent_adjust, flat_adjust_cents, sort_order)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(shopId, tier.name, tier.percentAdjust, tier.flatAdjustCents, index),
    ),
  );

  // Read the ids back rather than assuming them: OR IGNORE means an existing
  // tier keeps the id it already had.
  const { results: tierRows } = await db
    .prepare(`SELECT id, name FROM pricing_tiers WHERE shop_id = ?`)
    .bind(shopId)
    .all<{ id: number; name: string }>();
  const tierIdByName = new Map(tierRows.map((row) => [row.name, row.id]));

  const stateInserts = DEFAULT_PRICING_TIERS.flatMap((tier) => {
    const tierId = tierIdByName.get(tier.name);
    if (tierId === undefined) return [];
    return tier.states.map((state) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO pricing_tier_states (shop_id, state_code, tier_id)
           VALUES (?, ?, ?)`,
        )
        .bind(shopId, state, tierId),
    );
  });
  if (stateInserts.length > 0) await db.batch(stateInserts);

  const ruleCount = await db
    .prepare(`SELECT COUNT(*) AS n FROM pricing_rules WHERE shop_id = ?`)
    .bind(shopId)
    .first<{ n: number }>();
  if ((ruleCount?.n ?? 0) === 0) {
    await db.batch(
      DEFAULT_PRICING_RULES.map((rule) =>
        db
          .prepare(
            `INSERT INTO pricing_rules
               (shop_id, name, enabled, priority, scope, scope_value,
                states_not_in_json, active_from, active_to, subtotal_min_cents,
                action, action_value, display_name_override, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            shopId,
            rule.name,
            rule.enabled ? 1 : 0,
            rule.priority,
            rule.scope,
            rule.scopeValue,
            rule.statesNotIn ? JSON.stringify(rule.statesNotIn) : null,
            rule.activeFrom ?? null,
            rule.activeTo ?? null,
            rule.subtotalMinCents ?? null,
            rule.action,
            rule.actionValue,
            rule.displayNameOverride ?? null,
            rule.notes,
          ),
      ),
    );
  }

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
