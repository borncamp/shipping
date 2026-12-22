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

  /** Rate name for a cart priced entirely by rules, e.g. plugs alone. */
  plugDisplayName: string;
  /** Rate name when a cart holds both plugs and woody stock. */
  mixedDisplayName: string;
}

export const DEFAULT_RATE_DESCRIPTION = "Tracking number provided";
export const DEFAULT_PLUG_DISPLAY_NAME = "First Week of May - UPS";
export const DEFAULT_MIXED_DISPLAY_NAME =
  "Trees & shrubs: first full week of April / Plugs: first week of May - UPS";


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

/**
 * One row of the pricing rules table.
 *
 * Rules run after packing, UPS and the destination tier, adjusting the amounts
 * that pipeline produced. Every match condition is optional and all present
 * ones must hold.
 */
export interface PricingRule {
  id: number;
  name: string;
  enabled: boolean;
  /** Lower runs first; ties break on id so evaluation order is total. */
  priority: number;
  notes: string | null;
  scope: RuleScope;
  /** A tag for scope `tag`, a box name or "*" for scope `box`, else null. */
  scopeValue: string | null;
  statesIn: string[] | null;
  statesNotIn: string[] | null;
  tiersIn: string[] | null;
  /** Recurring "MM-DD" window in America/New_York; from > to wraps the year. */
  activeFrom: string | null;
  activeTo: string | null;
  subtotalMinCents: number | null;
  subtotalMaxCents: number | null;
  action: RuleAction;
  /** Cents, or a fraction for `percent`. */
  actionValue: number;
  displayNameOverride: string | null;
}

export type RuleScope = "tag" | "box" | "order";

export const RULE_SCOPES: RuleScope[] = ["tag", "box", "order"];

export type RuleAction =
  | "flat_per_box"
  | "flat_per_item"
  | "flat_per_order"
  | "percent"
  | "set_price"
  | "free"
  | "min_price"
  | "max_price"
  | "block";

export const RULE_ACTIONS: RuleAction[] = [
  "flat_per_box",
  "flat_per_item",
  "flat_per_order",
  "percent",
  "set_price",
  "free",
  "min_price",
  "max_price",
  "block",
];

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
    plugDisplayName: row?.plug_display_name ?? DEFAULT_PLUG_DISPLAY_NAME,
    mixedDisplayName: row?.mixed_display_name ?? DEFAULT_MIXED_DISPLAY_NAME,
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
                max_weight_lb, cost_hint_cents, ups_priced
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
    upsPriced: (row.ups_priced ?? 1) === 1,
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
export async function getPricingRules(
  db: D1Database,
  shopId: number,
): Promise<PricingRule[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, enabled, priority, notes, scope, scope_value,
              states_in_json, states_not_in_json, tiers_in_json,
              active_from, active_to, subtotal_min_cents, subtotal_max_cents,
              action, action_value, display_name_override
       FROM pricing_rules WHERE shop_id = ? ORDER BY priority, id`,
    )
    .bind(shopId)
    .all<Record<string, any>>();

  return results.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    priority: row.priority,
    notes: row.notes ?? null,
    scope: row.scope,
    scopeValue: row.scope_value ?? null,
    statesIn: safeJson(row.states_in_json),
    statesNotIn: safeJson(row.states_not_in_json),
    tiersIn: safeJson(row.tiers_in_json),
    activeFrom: row.active_from ?? null,
    activeTo: row.active_to ?? null,
    subtotalMinCents: row.subtotal_min_cents ?? null,
    subtotalMaxCents: row.subtotal_max_cents ?? null,
    action: row.action,
    actionValue: row.action_value,
    displayNameOverride: row.display_name_override ?? null,
  }));
}

export type PricingRuleInput = Omit<PricingRule, "id"> & { id?: number };

/**
 * Replace the whole rules table, as boxes, services and tiers are saved.
 * The editor sends the full table, so a replace cannot leave a stale row behind.
 */
export async function setPricingRules(
  db: D1Database,
  shopId: number,
  rules: PricingRuleInput[],
): Promise<void> {
  await db.prepare(`DELETE FROM pricing_rules WHERE shop_id = ?`).bind(shopId).run();
  if (rules.length === 0) return;

  await db.batch(
    rules.map((rule, index) =>
      db
        .prepare(
          `INSERT INTO pricing_rules
             (shop_id, name, enabled, priority, notes, scope, scope_value,
              states_in_json, states_not_in_json, tiers_in_json,
              active_from, active_to, subtotal_min_cents, subtotal_max_cents,
              action, action_value, display_name_override)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          shopId,
          rule.name.trim(),
          rule.enabled ? 1 : 0,
          Number.isFinite(rule.priority) ? Math.round(rule.priority) : index * 10,
          rule.notes?.trim() || null,
          rule.scope,
          rule.scopeValue?.trim() || null,
          jsonOrNull(rule.statesIn),
          jsonOrNull(rule.statesNotIn),
          jsonOrNull(rule.tiersIn),
          rule.activeFrom?.trim() || null,
          rule.activeTo?.trim() || null,
          rule.subtotalMinCents ?? null,
          rule.subtotalMaxCents ?? null,
          rule.action,
          Number(rule.actionValue) || 0,
          rule.displayNameOverride?.trim() || null,
        ),
    ),
  );
}

function jsonOrNull(value: string[] | null | undefined): string | null {
  return value && value.length > 0 ? JSON.stringify(value) : null;
}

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
