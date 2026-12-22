/**
 * Assembling the inputs `quoteShipment` needs.
 *
 * Three callers quote shipments: the Shopify carrier callback, the admin Test
 * Rate screen, and the MCP `quote` tool. They used to each build `QuoteDeps` by
 * hand and had already drifted apart -- the callback resolved product tags
 * against Shopify on a cache miss and the Test Rate screen did not, which is
 * correct for each but was expressed as two copies of the same ten lines.
 *
 * One function instead, so "the quote tool returns what checkout would return"
 * is structural rather than a claim maintained by hand.
 */
import type { Env } from "../env.js";
import {
  getBoxes,
  getPricingRules,
  getPricingTiers,
  getServices,
  getSettings,
  type PricingRule,
  type PricingTier,
  type ServiceConfig,
  type Settings,
} from "../config/repo.js";
import type { BoxSpec } from "../packing/types.js";
import { adminClientFor } from "../shopify/auth.js";
import type { QuoteDeps } from "./quote.js";

/** Everything that decides a price, with nothing that reaches out over the wire. */
export interface QuoteConfig {
  boxes: BoxSpec[];
  services: ServiceConfig[];
  settings: Settings;
  tiers: PricingTier[];
  rules: PricingRule[];
}

/** The shop fields needed to quote. A subset of `Shop`, so a partial will do. */
export interface QuoteShop {
  id: number;
  shopDomain: string;
  apiVersion: string;
}

export interface LoadQuoteDepsOptions {
  /**
   * Config already in hand. The carrier callback loads it early because the
   * rate-mode suppression check needs `settings` before any other work, and
   * re-reading it here would double four D1 queries on the hot path.
   */
  config?: QuoteConfig;
  /**
   * Pre-resolved product tags for synthetic carts, keyed by product id.
   */
  presetTags?: Map<string, string[]>;
  /**
   * Resolve product tags against the Shopify Admin API when the local cache
   * misses. True for the carrier callback and the MCP quote tool, so both see
   * the same tags. False for the admin Test Rate screen, whose pseudo-products
   * Shopify has never heard of -- asking about them would spend a round trip to
   * be told they do not exist.
   */
  liveTagLookup?: boolean;
  /** Budget for the Shopify token + tag lookup. */
  adminTimeoutMs?: number;
}

/**
 * The four config reads, concurrently.
 *
 * Separate from `loadQuoteDeps` because the callback must decide whether this
 * shopper may see rates at all -- which needs `settings` -- before spending
 * anything else, including the Shopify token fetch below.
 */
export async function loadQuoteConfig(
  db: D1Database,
  shopId: number,
): Promise<QuoteConfig> {
  const [boxes, services, settings, tiers, rules] = await Promise.all([
    getBoxes(db, shopId),
    getServices(db, shopId),
    getSettings(db, shopId),
    getPricingTiers(db, shopId),
    getPricingRules(db, shopId),
  ]);
  return { boxes, services, settings, tiers, rules };
}

export async function loadQuoteDeps(
  env: Env,
  shop: QuoteShop,
  options: LoadQuoteDepsOptions = {},
): Promise<QuoteDeps> {
  const config = options.config ?? (await loadQuoteConfig(env.DB, shop.id));

  // A failure here is non-fatal: quoteShipment degrades to the unmatched-tag
  // path rather than dropping the request. The token is itself cached, so on a
  // warm isolate this is normally free.
  const adminClient =
    options.liveTagLookup === false
      ? null
      : await adminClientFor(
          env.DB,
          shop.shopDomain,
          env.SHOPIFY_CLIENT_ID,
          env.SHOPIFY_CLIENT_SECRET,
          shop.apiVersion,
          options.adminTimeoutMs ?? 3000,
        ).catch(() => null);

  return {
    db: env.DB,
    shopId: shop.id,
    settings: config.settings,
    boxes: config.boxes,
    services: config.services,
    tiers: config.tiers,
    rules: config.rules,
    adminClient,
    upsClientId: env.UPS_CLIENT_ID,
    upsClientSecret: env.UPS_CLIENT_SECRET,
    ...(options.presetTags ? { presetTags: options.presetTags } : {}),
  };
}
