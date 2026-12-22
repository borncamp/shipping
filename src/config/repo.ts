import { normalizeStateCode } from "../carrier/tiers.js";
import type { BoxSpec, Loadout } from "../packing/types.js";
import { parseUpsEnv, type UpsEnv } from "../ups/hosts.js";

export interface Shop {
  id: number;
  shopDomain: string;
  apiVersion: string;
  carrierServiceId: string | null;
  callbackToken: string;
}

export interface Settings {
  origin: Partial<{
    name: string;
    address1: string;
    address2: string;
    city: string;
    province: string;
    postalCode: string;
    country: string;
  }>;
  residentialDefault: boolean;
  customerClassification: string;
  upsEnv: UpsEnv;
  handlingFeeCents: number;
  fallbackMode: "flat_per_box" | "none";
  fallbackCentsPerBox: number;
  unmatchedTagBehavior: "own_box" | "ignore" | "error";
  /**
   * Who sees our rates at checkout.
   *
   * `disabled` is the kill switch — it returns nothing so Shopify falls back to
   * the store's own rates. `test` returns rates only when `testModeKeyword`
   * appears in the destination address.
   */
  rateMode: RateMode;
  testModeKeyword: string;
  /**
   * The line shown under the rate at checkout.
   *
   * Deliberately not a transit estimate: orders are taken now and ship in a
   * fixed window, so how fast UPS moves a parcel once it is collected tells the
   * shopper nothing useful and reads as a delivery promise.
   */
  rateDescription: string;

  /**
   * Plugs are priced by a flat, price-based rule instead of box packing.
   *
   * They are light seedlings in trays, so a UPS published rate for a box they
   * do not really travel in was always a poor proxy. Items carrying `plugTag`
   * are removed from the packing input and never reach UPS; the charge is
   * `plugFlatRateCents` below `plugFreeThresholdCents` of plug merchandise and
   * zero at or above it. Tiers, percentAdjust, flatAdjust, minPrice and the
   * handling fee all leave it alone -- there is no published rate for them to
   * adjust.
   */
  plugFlatRateCents: number;
  plugFreeThresholdCents: number;
  plugTag: string;
  /** Rate name for a plug-only cart. */
  plugDisplayName: string;
  /** Rate name when a cart holds both plugs and woody stock. */
  mixedDisplayName: string;
  /**
   * Seasonal shipping restriction, shop-wide.
   *
   * Past a point in the year the store stops shipping to Japanese beetle
   * quarantine states. Category 1 states under the U.S. Domestic Japanese Beetle
   * Harmonization Plan treat the beetle as a quarantine pest and Category 2
   * states regulate it; both need a compliance agreement for host material from
   * an infested origin, and Buffalo (New York, Category 3) is one.
   *
   * A quarantine boundary, not a transit-time one, so it gates EVERY cart
   * regardless of contents -- a tree is as much host material as a tray of
   * plugs. With it on, a destination outside `allowedShippingStates` gets no
   * rates at all.
   */
  stateRestrictionEnabled: boolean;
  allowedShippingStates: string[];
}

export const DEFAULT_RATE_DESCRIPTION = "Tracking number provided";
export const DEFAULT_PLUG_TAG = "plug";
export const DEFAULT_PLUG_DISPLAY_NAME = "First Week of May - UPS";
export const DEFAULT_MIXED_DISPLAY_NAME =
  "Trees & shrubs: first full week of April / Plugs: first week of May - UPS";

/** The in-season shipping footprint, used while the seasonal restriction is on. */
export const DEFAULT_ALLOWED_SHIPPING_STATES = [
  "CT", "DE", "DC", "FL", "GA", "IL", "IN", "IA", "KY", "LA", "ME", "MD", "MA",
  "MI", "MN", "MO", "NH", "NJ", "NM", "NY", "NC", "OH", "PA", "RI", "SC", "SD",
  "TN", "VT", "VA", "WV", "WI",
];

export type RateMode = "disabled" | "test" | "live";

export const RATE_MODES: RateMode[] = ["disabled", "test", "live"];

export function parseRateMode(value: unknown): RateMode {
  return RATE_MODES.includes(value as RateMode) ? (value as RateMode) : "live";
}

export interface ServiceConfig {
  upsServiceCode: string;
  displayName: string;
  enabled: boolean;
  sortOrder: number;
  percentAdjust: number;
  flatAdjustCents: number;
  minPriceCents: number;
}

/**
 * A destination-based pricing band. A tier overrides the service's
 * `percentAdjust` and `flatAdjustCents`; `minPriceCents` and the handling fee
 * still come from `ServiceConfig` and `Settings`, so a tier changes the slope of
 * the price and nothing else.
 */
export interface PricingTier {
  id: number;
  name: string;
  percentAdjust: number;
  flatAdjustCents: number;
  sortOrder: number;
  /** Two-letter destination state codes, uppercase. */
  states: string[];
}

export async function getShopByToken(db: D1Database, token: string): Promise<Shop | null> {
  const row = await db
    .prepare(
      `SELECT id, shop_domain, api_version, carrier_service_id, callback_token
       FROM shops WHERE callback_token = ?`,
    )
    .bind(token)
    .first<{
      id: number;
      shop_domain: string;
      api_version: string;
      carrier_service_id: string | null;
      callback_token: string;
    }>();

  if (!row) return null;
  return {
    id: row.id,
    shopDomain: row.shop_domain,
    apiVersion: row.api_version,
    carrierServiceId: row.carrier_service_id,
    callbackToken: row.callback_token,
  };
}

export async function getShopByDomain(db: D1Database, domain: string): Promise<Shop | null> {
  const row = await db
    .prepare(
      `SELECT id, shop_domain, api_version, carrier_service_id, callback_token
       FROM shops WHERE shop_domain = ?`,
    )
    .bind(domain)
    .first<{
      id: number;
      shop_domain: string;
      api_version: string;
      carrier_service_id: string | null;
      callback_token: string;
    }>();

  if (!row) return null;
  return {
    id: row.id,
    shopDomain: row.shop_domain,
    apiVersion: row.api_version,
    carrierServiceId: row.carrier_service_id,
    callbackToken: row.callback_token,
  };
}

export async function getSettings(db: D1Database, shopId: number): Promise<Settings> {
  const row = await db
    .prepare(`SELECT * FROM settings WHERE shop_id = ?`)
    .bind(shopId)
    .first<Record<string, any>>();

  return {
    origin: safeJson(row?.origin_json) ?? {},
    residentialDefault: (row?.residential_default ?? 1) === 1,
    customerClassification: row?.customer_classification ?? "01",
    upsEnv: parseUpsEnv(row?.ups_env),
    handlingFeeCents: row?.handling_fee_cents ?? 0,
    fallbackMode: row?.fallback_mode === "none" ? "none" : "flat_per_box",
    fallbackCentsPerBox: row?.fallback_cents_per_box ?? 2500,
    unmatchedTagBehavior:
      row?.unmatched_tag_behavior === "ignore"
        ? "ignore"
        : row?.unmatched_tag_behavior === "error"
          ? "error"
          : "own_box",
    rateMode: parseRateMode(row?.rate_mode),
    testModeKeyword: row?.test_mode_keyword ?? "Biggles McGoo",
    rateDescription: row?.rate_description ?? DEFAULT_RATE_DESCRIPTION,
    plugFlatRateCents: row?.plug_flat_rate_cents ?? 1400,
    plugFreeThresholdCents: row?.plug_free_threshold_cents ?? 4900,
    plugTag: row?.plug_tag ?? DEFAULT_PLUG_TAG,
    plugDisplayName: row?.plug_display_name ?? DEFAULT_PLUG_DISPLAY_NAME,
    mixedDisplayName: row?.mixed_display_name ?? DEFAULT_MIXED_DISPLAY_NAME,
    stateRestrictionEnabled: (row?.state_restriction_enabled ?? 0) === 1,
    allowedShippingStates:
      safeJson(row?.allowed_shipping_states_json) ?? DEFAULT_ALLOWED_SHIPPING_STATES,
  };
}

/**
 * Load boxes with their permitted-combination tables, assembled from three
 * queries. Box and loadout sort_order also fixes tag precedence: when a product
 * carries several configured tags, the one appearing earliest here wins.
 */
export async function getBoxes(db: D1Database, shopId: number): Promise<BoxSpec[]> {
  const batched = await db.batch<any>([
    db
      .prepare(
        `SELECT id, name, length_in, width_in, height_in, tare_weight_lb,
                max_weight_lb, cost_hint_cents
         FROM boxes WHERE shop_id = ? AND enabled = 1 ORDER BY sort_order, id`,
      )
      .bind(shopId),
    db
      .prepare(
        `SELECT l.id, l.box_id, l.label, l.sort_order
         FROM box_loadouts l JOIN boxes b ON b.id = l.box_id
         WHERE b.shop_id = ? AND b.enabled = 1
         ORDER BY l.sort_order, l.id`,
      )
      .bind(shopId),
    db
      .prepare(
        `SELECT i.loadout_id, i.tag, i.qty
         FROM box_loadout_items i
         JOIN box_loadouts l ON l.id = i.loadout_id
         JOIN boxes b ON b.id = l.box_id
         WHERE b.shop_id = ? AND b.enabled = 1
         ORDER BY i.id`,
      )
      .bind(shopId),
  ]);

  const boxRows = (batched[0]?.results ?? []) as Array<Record<string, any>>;
  const loadoutRows = (batched[1]?.results ?? []) as Array<{
    id: number;
    box_id: number;
    label: string | null;
  }>;
  const itemRows = (batched[2]?.results ?? []) as Array<{
    loadout_id: number;
    tag: string;
    qty: number;
  }>;

  const itemsByLoadout = new Map<number, Record<string, number>>();
  for (const item of itemRows) {
    const bucket = itemsByLoadout.get(item.loadout_id) ?? {};
    bucket[item.tag] = (bucket[item.tag] ?? 0) + item.qty;
    itemsByLoadout.set(item.loadout_id, bucket);
  }

  const loadoutsByBox = new Map<number, Loadout[]>();
  for (const row of loadoutRows) {
    const items = itemsByLoadout.get(row.id);
    if (!items || Object.keys(items).length === 0) continue;
    const list = loadoutsByBox.get(row.box_id) ?? [];
    list.push({ id: String(row.id), label: row.label ?? undefined, items });
    loadoutsByBox.set(row.box_id, list);
  }

  return boxRows.map((row) => ({
    id: String(row.id),
    name: row.name,
    lengthIn: row.length_in,
    widthIn: row.width_in,
    heightIn: row.height_in,
    tareWeightLb: row.tare_weight_lb ?? 0,
    maxWeightLb: row.max_weight_lb ?? null,
    costHintCents: row.cost_hint_cents ?? null,
    loadouts: loadoutsByBox.get(row.id) ?? [],
  }));
}

export async function getServices(db: D1Database, shopId: number): Promise<ServiceConfig[]> {
  const { results } = await db
    .prepare(
      `SELECT ups_service_code, display_name, enabled, sort_order,
              percent_adjust, flat_adjust_cents, min_price_cents
       FROM service_config WHERE shop_id = ? ORDER BY sort_order, ups_service_code`,
    )
    .bind(shopId)
    .all<Record<string, any>>();

  return results.map((row) => ({
    upsServiceCode: row.ups_service_code,
    displayName: row.display_name,
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
    percentAdjust: row.percent_adjust,
    flatAdjustCents: row.flat_adjust_cents,
    minPriceCents: row.min_price_cents,
  }));
}

/**
 * Tiers with their state lists, in one query.
 *
 * Deliberately not cached: the carrier callback already loads boxes, services
 * and settings concurrently, so this rides along in the same `Promise.all` and
 * costs no wall-clock time. A cache here would buy nothing and would need
 * invalidating from the admin editor, which the in-isolate memo cannot do
 * across isolates anyway.
 *
 * The LEFT JOIN keeps a tier with no states yet, which is what a half-finished
 * tier in the editor looks like.
 */
export async function getPricingTiers(
  db: D1Database,
  shopId: number,
): Promise<PricingTier[]> {
  const { results } = await db
    .prepare(
      `SELECT t.id, t.name, t.percent_adjust, t.flat_adjust_cents, t.sort_order,
              s.state_code
       FROM pricing_tiers t
       LEFT JOIN pricing_tier_states s
         ON s.tier_id = t.id AND s.shop_id = t.shop_id
       WHERE t.shop_id = ?
       ORDER BY t.sort_order, t.id, s.state_code`,
    )
    .bind(shopId)
    .all<Record<string, any>>();

  const byId = new Map<number, PricingTier>();
  const order: number[] = [];

  for (const row of results) {
    let tier = byId.get(row.id);
    if (!tier) {
      tier = {
        id: row.id,
        name: row.name,
        percentAdjust: row.percent_adjust,
        flatAdjustCents: row.flat_adjust_cents,
        sortOrder: row.sort_order,
        states: [],
      };
      byId.set(row.id, tier);
      order.push(row.id);
    }
    if (row.state_code) tier.states.push(row.state_code);
  }

  return order.map((id) => byId.get(id)!);
}

export interface PricingTierInput {
  name: string;
  percentAdjust: number;
  flatAdjustCents: number;
  states: string[];
}

/**
 * Replace the whole tier table, the way boxes and services are saved. Diffing a
 * handful of rows the editor already sends in full would only invent ways to
 * leave orphaned state rows behind.
 *
 * Expects already-validated input -- see `validatePricingTiers`.
 */
export async function setPricingTiers(
  db: D1Database,
  shopId: number,
  tiers: PricingTierInput[],
): Promise<void> {
  await db.prepare(`DELETE FROM pricing_tier_states WHERE shop_id = ?`).bind(shopId).run();
  await db.prepare(`DELETE FROM pricing_tiers WHERE shop_id = ?`).bind(shopId).run();

  for (const [index, tier] of tiers.entries()) {
    const row = await db
      .prepare(
        `INSERT INTO pricing_tiers
           (shop_id, name, percent_adjust, flat_adjust_cents, sort_order)
         VALUES (?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(
        shopId,
        tier.name.trim(),
        Number(tier.percentAdjust) || 0,
        Math.round(Number(tier.flatAdjustCents) || 0),
        index,
      )
      .first<{ id: number }>();

    const states = [...new Set(tier.states.map(normalizeStateCode).filter(Boolean))];
    if (states.length === 0) continue;

    await db.batch(
      states.map((state) =>
        db
          .prepare(
            `INSERT INTO pricing_tier_states (shop_id, state_code, tier_id)
             VALUES (?, ?, ?)`,
          )
          .bind(shopId, state, row!.id),
      ),
    );
  }
}

/**
 * Tag precedence for products carrying more than one configured tag: the order
 * tags first appear across boxes and loadouts, both by sort_order.
 */
export interface CachedProduct {
  productId: string;
  tags: string[];
  profileName: string | null;
}

/** Active products only — drafts and archived items cannot be bought. */
export async function getActiveProducts(
  db: D1Database,
  shopId: number,
): Promise<CachedProduct[]> {
  const { results } = await db
    .prepare(
      `SELECT product_id, tags_json, profile_name FROM product_tags
       WHERE shop_id = ? AND status = 'ACTIVE' ORDER BY product_id`,
    )
    .bind(shopId)
    .all<{ product_id: string; tags_json: string; profile_name: string | null }>();

  return results.map((row) => ({
    productId: row.product_id,
    tags: safeJson(row.tags_json) ?? [],
    profileName: row.profile_name,
  }));
}

export async function getShippingTags(db: D1Database, shopId: number): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT tag FROM shipping_tags WHERE shop_id = ? ORDER BY sort_order, tag`)
    .bind(shopId)
    .all<{ tag: string }>();
  return results.map((r) => r.tag);
}

export async function setShippingTags(
  db: D1Database,
  shopId: number,
  tags: string[],
): Promise<void> {
  const cleaned = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  await db.prepare(`DELETE FROM shipping_tags WHERE shop_id = ?`).bind(shopId).run();
  if (cleaned.length === 0) return;

  await db.batch(
    cleaned.map((tag, index) =>
      db
        .prepare(`INSERT INTO shipping_tags (shop_id, tag, sort_order) VALUES (?, ?, ?)`)
        .bind(shopId, tag, index),
    ),
  );
}

export function tagPrecedence(boxes: BoxSpec[]): string[] {
  const seen: string[] = [];
  for (const box of boxes) {
    for (const loadout of box.loadouts) {
      for (const tag of Object.keys(loadout.items)) {
        if (!seen.includes(tag)) seen.push(tag);
      }
    }
  }
  return seen;
}

function safeJson(value: unknown): any {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
