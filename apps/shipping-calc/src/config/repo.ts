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
}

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
