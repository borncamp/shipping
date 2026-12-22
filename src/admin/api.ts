import { Hono } from "hono";
import { loadQuoteConfig, loadQuoteDeps } from "../carrier/deps.js";
import { quoteShipment } from "../carrier/quote.js";
import { buildSyntheticRequest, type SyntheticAddress } from "../carrier/synthetic.js";
import {
  DEFAULT_MIXED_DISPLAY_NAME,
  DEFAULT_PLUG_DISPLAY_NAME,
  DEFAULT_RATE_DESCRIPTION,
  getActiveProducts,
  getBoxes,
  getPricingRules,
  getPricingTiers,
  getServices,
  getSettings,
  getShippingTags,
  getShopByDomain,
  parseRateMode,
  setPricingRules,
  setPricingTiers,
  setShippingTags,
  tagPrecedence,
  RULE_ACTIONS,
  RULE_SCOPES,
  type PricingRuleInput,
  type PricingTierInput,
} from "../config/repo.js";
import { normalizeStateCode, validatePricingTiers } from "../carrier/tiers.js";
import { matchTag } from "../shopify/tags.js";
import { ensureShop } from "../config/seed.js";
import type { Env } from "../env.js";
import { adminClientFor } from "../shopify/auth.js";
import { register } from "../shopify/register.js";
import type { CarrierRateRequest } from "../shopify/types.js";
import { UPS_SERVICE_NAMES } from "../ups/services.js";
import {
  clearCookie,
  issueSession,
  readSessionCookie,
  sessionCookie,
  timingSafeEqual,
  verifySession,
} from "./auth.js";

type Ctx = { Bindings: Env };

export const adminApi = new Hono<Ctx>();

// --- auth -------------------------------------------------------------------

adminApi.post("/login", async (c) => {
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: "" }));
  const expected = c.env.ADMIN_PASSWORD ?? "";

  if (!expected || !password || !timingSafeEqual(password, expected)) {
    // Uniform delay-free failure; the password is compared in constant time.
    return c.json({ error: "Invalid password" }, 401);
  }

  const token = await issueSession(c.env.ADMIN_SESSION_SECRET);
  c.header("Set-Cookie", sessionCookie(token, new URL(c.req.url).protocol === "https:"));
  return c.json({ ok: true });
});

adminApi.post("/logout", (c) => {
  c.header("Set-Cookie", clearCookie());
  return c.json({ ok: true });
});

/** Everything below this point requires a valid session. */
adminApi.use("*", async (c, next) => {
  if (c.req.path.endsWith("/login") || c.req.path.endsWith("/logout")) return next();

  const token = readSessionCookie(c.req.header("Cookie") ?? null);
  if (!(await verifySession(c.env.ADMIN_SESSION_SECRET, token))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return next();
});

// --- config -----------------------------------------------------------------

adminApi.get("/config", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const [boxes, services, settings, shop, pricingTiers, pricingRules] = await Promise.all([
    getBoxes(c.env.DB, shopId),
    getServices(c.env.DB, shopId),
    getSettings(c.env.DB, shopId),
    getShopByDomain(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN),
    getPricingTiers(c.env.DB, shopId),
    getPricingRules(c.env.DB, shopId),
  ]);

  // The picker offers the stored vocabulary UNION whatever rules already use, so
  // it can bootstrap before any product carries a tag, and never hides a tag
  // that is live in a rule.
  const [vocabulary, products] = await Promise.all([
    getShippingTags(c.env.DB, shopId),
    getActiveProducts(c.env.DB, shopId),
  ]);
  const precedence = tagPrecedence(boxes);

  const counts = new Map<string, number>();
  for (const tag of new Set([...vocabulary, ...precedence])) counts.set(tag, 0);
  for (const product of products) {
    const lowered = new Set(product.tags.map((t) => t.trim().toLowerCase()));
    for (const tag of counts.keys()) {
      if (lowered.has(tag.trim().toLowerCase())) counts.set(tag, counts.get(tag)! + 1);
    }
  }

  const shippingTags = [...counts.entries()]
    .map(([tag, activeProductCount]) => ({ tag, activeProductCount }))
    .sort((a, b) => a.tag.localeCompare(b.tag));

  return c.json({
    shop: {
      domain: c.env.SHOPIFY_SHOP_DOMAIN,
      carrierServiceId: shop?.carrierServiceId ?? null,
      callbackUrl: shop
        ? `${new URL(c.req.url).origin}/carrier/rate/${shop.callbackToken}`
        : null,
    },
    boxes,
    services,
    settings,
    pricingTiers,
    pricingRules,
    ruleScopes: RULE_SCOPES,
    ruleActions: RULE_ACTIONS,
    shippingTags,
    knownTags: shippingTags.map((t) => t.tag),
    upsServiceNames: UPS_SERVICE_NAMES,
    validation: validateConfig(boxes, shippingTags),
  });
});

adminApi.put("/shipping-tags", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const tags = await c.req.json<string[]>();
  if (!Array.isArray(tags)) return c.json({ error: "Expected an array of tags" }, 400);

  await setShippingTags(c.env.DB, shopId, tags);
  return c.json({ ok: true, tags: await getShippingTags(c.env.DB, shopId) });
});

interface BoxPayload {
  name: string;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  tareWeightLb: number;
  maxWeightLb: number | null;
  costHintCents: number | null;
  /** False keeps the box out of the UPS request; a pricing rule prices it. */
  upsPriced?: boolean;
  loadouts: Array<{ label?: string; items: Record<string, number> }>;
}

/**
 * Boxes are replaced wholesale rather than diffed. The dataset is a handful of
 * rows and the editor sends the whole table, so a replace is simpler and can't
 * leave orphaned loadouts behind.
 */
adminApi.put("/boxes", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const boxes = await c.req.json<BoxPayload[]>();

  if (!Array.isArray(boxes)) return c.json({ error: "Expected an array of boxes" }, 400);
  for (const box of boxes) {
    if (!box.name?.trim()) return c.json({ error: "Every box needs a name" }, 400);
    for (const dim of [box.lengthIn, box.widthIn, box.heightIn]) {
      if (!(Number(dim) > 0)) {
        return c.json({ error: `Box "${box.name}" needs positive dimensions` }, 400);
      }
    }
  }

  await c.env.DB.prepare(`DELETE FROM boxes WHERE shop_id = ?`).bind(shopId).run();

  for (const [index, box] of boxes.entries()) {
    const row = await c.env.DB.prepare(
      `INSERT INTO boxes
         (shop_id, name, sort_order, length_in, width_in, height_in,
          tare_weight_lb, max_weight_lb, cost_hint_cents, ups_priced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
      .bind(
        shopId,
        box.name.trim(),
        index,
        Number(box.lengthIn),
        Number(box.widthIn),
        Number(box.heightIn),
        Number(box.tareWeightLb) || 0,
        box.maxWeightLb === null ? null : Number(box.maxWeightLb),
        box.costHintCents === null ? null : Number(box.costHintCents),
        box.upsPriced === false ? 0 : 1,
      )
      .first<{ id: number }>();

    for (const [loadoutIndex, loadout] of (box.loadouts ?? []).entries()) {
      const entries = Object.entries(loadout.items ?? {}).filter(
        ([tag, qty]) => tag.trim() && Number(qty) > 0,
      );
      if (entries.length === 0) continue;

      const created = await c.env.DB.prepare(
        `INSERT INTO box_loadouts (box_id, label, sort_order) VALUES (?, ?, ?) RETURNING id`,
      )
        .bind(row!.id, loadout.label ?? null, loadoutIndex)
        .first<{ id: number }>();

      await c.env.DB.batch(
        entries.map(([tag, qty]) =>
          c.env.DB.prepare(
            `INSERT INTO box_loadout_items (loadout_id, tag, qty) VALUES (?, ?, ?)`,
          ).bind(created!.id, tag.trim(), Math.floor(Number(qty))),
        ),
      );
    }
  }

  const saved = await getBoxes(c.env.DB, shopId);
  return c.json({ ok: true, boxes: saved, validation: validateConfig(saved) });
});

adminApi.put("/services", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const services = await c.req.json<
    Array<{
      upsServiceCode: string;
      displayName: string;
      enabled: boolean;
      percentAdjust: number;
      flatAdjustCents: number;
      minPriceCents: number;
    }>
  >();

  if (!Array.isArray(services)) return c.json({ error: "Expected an array" }, 400);

  await c.env.DB.prepare(`DELETE FROM service_config WHERE shop_id = ?`).bind(shopId).run();
  if (services.length > 0) {
    await c.env.DB.batch(
      services.map((service, index) =>
        c.env.DB.prepare(
          `INSERT INTO service_config
             (shop_id, ups_service_code, display_name, enabled, sort_order,
              percent_adjust, flat_adjust_cents, min_price_cents)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          shopId,
          service.upsServiceCode,
          service.displayName,
          service.enabled ? 1 : 0,
          index,
          Number(service.percentAdjust) || 0,
          Math.round(Number(service.flatAdjustCents) || 0),
          Math.round(Number(service.minPriceCents) || 0),
        ),
      ),
    );
  }

  return c.json({ ok: true, services: await getServices(c.env.DB, shopId) });
});

/**
 * Tiers are replaced wholesale, like boxes and services.
 *
 * Validation runs before the first write: a state claimed by two tiers would
 * otherwise fail on the schema's primary key partway through, leaving the table
 * half-saved and the merchant with a constraint error instead of a sentence.
 */
adminApi.put("/pricing-tiers", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const tiers = await c.req.json<PricingTierInput[]>();

  if (!Array.isArray(tiers)) return c.json({ error: "Expected an array of tiers" }, 400);

  const problems = validatePricingTiers(tiers);
  if (problems.length > 0) return c.json({ error: problems.join(" ") }, 400);

  await setPricingTiers(c.env.DB, shopId, tiers);
  return c.json({ ok: true, pricingTiers: await getPricingTiers(c.env.DB, shopId) });
});

/**
 * Rules are replaced wholesale, like boxes, services and tiers.
 *
 * Validated before the first write: a rule with an unknown scope or action
 * would be stored happily and then silently never fire, which is the failure
 * mode a pricing table can least afford.
 */
adminApi.put("/pricing-rules", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const rules = await c.req.json<PricingRuleInput[]>();

  if (!Array.isArray(rules)) return c.json({ error: "Expected an array of rules" }, 400);

  const problems = validatePricingRules(rules);
  if (problems.length > 0) return c.json({ error: problems.join(" ") }, 400);

  await setPricingRules(c.env.DB, shopId, rules);
  return c.json({ ok: true, pricingRules: await getPricingRules(c.env.DB, shopId) });
});

adminApi.put("/settings", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const body = await c.req.json<Record<string, any>>();

  await c.env.DB.prepare(
    `UPDATE settings SET
       origin_json = ?, residential_default = ?, customer_classification = ?,
       ups_env = ?, fallback_mode = ?,
       fallback_cents_per_box = ?, unmatched_tag_behavior = ?,
       rate_mode = ?, test_mode_keyword = ?, rate_description = ?,
       plug_display_name = ?, mixed_display_name = ?
     WHERE shop_id = ?`,
  )
    .bind(
      JSON.stringify(body.origin ?? {}),
      body.residentialDefault ? 1 : 0,
      ["00", "01", "04", "05", "06", "53"].includes(body.customerClassification)
        ? body.customerClassification
        : "01",
      body.upsEnv === "production" ? "production" : "cie",
      body.fallbackMode === "none" ? "none" : "flat_per_box",
      Math.round(Number(body.fallbackCentsPerBox) || 0),
      ["own_box", "ignore", "error"].includes(body.unmatchedTagBehavior)
        ? body.unmatchedTagBehavior
        : "own_box",
      parseRateMode(body.rateMode),
      // An empty keyword would match nothing and silently hide every rate, so
      // fall back to the default rather than storing a blank.
      String(body.testModeKeyword ?? "").trim() || "Biggles McGoo",
      // A blank description would leave the rate with no explanatory line at
      // all, which is how the transit estimate came to be filling that space.
      String(body.rateDescription ?? "").trim() || DEFAULT_RATE_DESCRIPTION,
      String(body.plugDisplayName ?? "").trim() || DEFAULT_PLUG_DISPLAY_NAME,
      String(body.mixedDisplayName ?? "").trim() || DEFAULT_MIXED_DISPLAY_NAME,
      shopId,
    )
    .run();

  return c.json({ ok: true, settings: await getSettings(c.env.DB, shopId) });
});

// --- test rate --------------------------------------------------------------

/**
 * Quote a hypothetical cart expressed as tags rather than real products. This is
 * the calibration workhorse: compare the returned UPS base price against what
 * Shopify Shipping actually charges, then tune percentAdjust.
 */
adminApi.post("/test-rate", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const body = await c.req.json<{
    items: Array<{ tag: string; quantity: number; weightLb: number }>;
    destination: Record<string, string>;
    origin?: Record<string, string>;
  }>();

  const config = await loadQuoteConfig(c.env.DB, shopId);

  // The form posts Shopify's field names; map them onto the shared builder.
  const address = (raw: Record<string, string> | undefined): SyntheticAddress => ({
    state: raw?.province,
    zip: raw?.postal_code,
    city: raw?.city,
    address1: raw?.address1,
    country: raw?.country,
    company: raw?.company_name || undefined,
  });

  const { payload, presetTags } = buildSyntheticRequest(
    body.items ?? [],
    address(body.destination),
    config.settings,
    body.origin ? address(body.origin) : undefined,
  );

  const result = await quoteShipment(
    await loadQuoteDeps(
      c.env,
      { id: shopId, shopDomain: c.env.SHOPIFY_SHOP_DOMAIN, apiVersion: "" },
      // The pseudo-products here exist nowhere in Shopify, so asking about them
      // would spend a round trip to be told so.
      { config, presetTags, liveTagLookup: false },
    ),
    payload,
  );

  return c.json({
    rates: result.rates,
    upsRates: result.upsRates,
    // Which band priced it. The whole point of this screen is comparing our
    // price against a real label, and that comparison is per tier now.
    appliedTier: result.appliedTier,
    // What each rule did, for the preview box in the Rules editor.
    rules: {
      applied: result.rules.applied,
      blockedBy: result.rules.blockedBy,
      buckets: result.rules.buckets,
    },
    packages: result.packages,
    packing: {
      exact: result.packing.exact,
      totalCostCents: result.packing.totalCostCents,
      nodesExplored: result.packing.nodesExplored,
      boxes: result.packing.boxes.map((b) => ({
        name: b.box.name,
        loadoutId: b.loadoutId,
        weightLb: b.weightLb,
        billableWeightLb: b.billableWeightLb,
        contents: b.contents.map((u) => u.tag),
      })),
      unmatched: result.packing.unmatched.map((u) => u.tag),
    },
    fallbackUsed: result.fallbackUsed,
    warnings: result.warnings,
    error: result.error,
    durationMs: result.durationMs,
  });
});

// --- coverage ---------------------------------------------------------------

/**
 * Which active products no packing rule will match.
 *
 * Deliberately resolves products with the same `tagPrecedence` + `matchTag` the
 * live rate path uses, so the report can never quietly disagree with what
 * checkout actually does.
 */
adminApi.get("/coverage", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const [boxes, products, vocabulary] = await Promise.all([
    getBoxes(c.env.DB, shopId),
    getActiveProducts(c.env.DB, shopId),
    getShippingTags(c.env.DB, shopId),
  ]);

  const precedence = tagPrecedence(boxes);
  const byProfile = new Map<string, { total: number; uncovered: CoverageRow[] }>();
  const tagCounts = new Map<string, number>();
  for (const tag of new Set([...precedence, ...vocabulary])) tagCounts.set(tag, 0);

  for (const product of products) {
    const profile = product.profileName ?? "(no profile)";
    const bucket = byProfile.get(profile) ?? { total: 0, uncovered: [] };
    bucket.total++;

    const matched = matchTag(product.tags, precedence);
    if (matched) {
      tagCounts.set(matched, (tagCounts.get(matched) ?? 0) + 1);
    } else {
      bucket.uncovered.push({ productId: product.productId, tags: product.tags });
    }
    byProfile.set(profile, bucket);
  }

  return c.json({
    shopDomain: c.env.SHOPIFY_SHOP_DOMAIN,
    totalActive: products.length,
    totalUncovered: [...byProfile.values()].reduce((n, b) => n + b.uncovered.length, 0),
    profiles: [...byProfile.entries()]
      .map(([name, b]) => ({
        name,
        total: b.total,
        uncovered: b.uncovered.slice(0, 200),
        uncoveredCount: b.uncovered.length,
      }))
      .sort((a, b) => b.uncoveredCount - a.uncoveredCount || a.name.localeCompare(b.name)),
    tagCounts: [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count, inUse: precedence.includes(tag) }))
      .sort((a, b) => a.tag.localeCompare(b.tag)),
  });
});

interface CoverageRow {
  productId: string;
  tags: string[];
}

// --- logs -------------------------------------------------------------------

adminApi.get("/logs", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 25));

  const { results } = await c.env.DB.prepare(
    `SELECT id, ts, request_json, packing_json, ups_summary_json, rates_json,
            duration_ms, error, tier_name
     FROM rate_log WHERE shop_id = ? ORDER BY ts DESC, id DESC LIMIT ?`,
  )
    .bind(shopId, limit)
    .all<Record<string, any>>();

  return c.json(
    results.map((row) => ({
      id: row.id,
      ts: row.ts,
      durationMs: row.duration_ms,
      error: row.error,
      tierName: row.tier_name,
      request: parse(row.request_json),
      packing: parse(row.packing_json),
      ups: parse(row.ups_summary_json),
      rates: parse(row.rates_json),
    })),
  );
});

// --- registration -----------------------------------------------------------

adminApi.post("/register", async (c) => {
  try {
    // Token errors surface here rather than as a mysterious 401 later, so a
    // misconfigured client id/secret is obvious at install time.
    const client = await adminClientFor(
      c.env.DB,
      c.env.SHOPIFY_SHOP_DOMAIN,
      c.env.SHOPIFY_CLIENT_ID,
      c.env.SHOPIFY_CLIENT_SECRET,
      "2026-10",
      20_000,
    );

    // Attaching is what makes rates appear at checkout, so it must be asked for
    // explicitly rather than being a side effect of registering.
    const attachToProfile = c.req.query("attach") === "true";

    const result = await register(
      c.env.DB,
      client,
      c.env.SHOPIFY_SHOP_DOMAIN,
      new URL(c.req.url).origin,
      { attachToProfile },
    );
    return c.json(result);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 500);
  }
});

// ---------------------------------------------------------------------------

/**
 * Reject a rules table that cannot price a shipment as written.
 *
 * Every problem here is one that would otherwise store cleanly and then do
 * nothing, or do the wrong thing, at checkout -- the worst class of bug for a
 * pricing table, because it looks configured.
 */
function validatePricingRules(rules: PricingRuleInput[]): string[] {
  const errors: string[] = [];

  for (const [index, rule] of rules.entries()) {
    const where = rule.name?.trim() ? `"${rule.name.trim()}"` : `rule ${index + 1}`;

    if (!rule.name?.trim()) errors.push(`Every rule needs a name (rule ${index + 1}).`);
    if (!RULE_SCOPES.includes(rule.scope)) {
      errors.push(`${where}: unknown scope "${rule.scope}".`);
    }
    if (!RULE_ACTIONS.includes(rule.action)) {
      errors.push(`${where}: unknown action "${rule.action}".`);
    }
    if (rule.scope !== "order" && !rule.scopeValue?.trim()) {
      errors.push(`${where}: a ${rule.scope} rule needs a ${rule.scope} to act on.`);
    }
    if (!Number.isFinite(Number(rule.actionValue))) {
      errors.push(`${where}: action value is not a number.`);
    }
    // A percent given as 10 rather than 0.1 would multiply a price by eleven.
    if (rule.action === "percent" && Math.abs(Number(rule.actionValue)) > 1) {
      errors.push(
        `${where}: percent takes a fraction, so 0.1 for +10%. ${rule.actionValue} would ` +
          `multiply the price by ${(1 + Number(rule.actionValue)).toFixed(1)}.`,
      );
    }
    for (const [label, value] of [
      ["active_from", rule.activeFrom],
      ["active_to", rule.activeTo],
    ] as const) {
      if (value && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)) {
        errors.push(`${where}: ${label} must be MM-DD, got "${value}".`);
      }
    }
    // Half a window silently matches all year, which reads as "always on".
    if (Boolean(rule.activeFrom) !== Boolean(rule.activeTo)) {
      errors.push(`${where}: a date window needs both ends, or neither.`);
    }
    for (const [label, states] of [
      ["states_in", rule.statesIn],
      ["states_not_in", rule.statesNotIn],
    ] as const) {
      for (const state of states ?? []) {
        if (!/^[A-Z]{2}$/.test(normalizeStateCode(state))) {
          errors.push(`${where}: ${label} contains "${state}", not a two-letter state code.`);
        }
      }
    }
    if (rule.statesIn && rule.statesNotIn) {
      errors.push(`${where}: set states_in or states_not_in, not both.`);
    }
    if (
      rule.subtotalMinCents !== null &&
      rule.subtotalMaxCents !== null &&
      rule.subtotalMinCents > rule.subtotalMaxCents
    ) {
      errors.push(`${where}: subtotal minimum is above its maximum, so it can never match.`);
    }
  }

  return [...new Set(errors)];
}

/** Config problems worth surfacing before they silently break checkout. */
function validateConfig(
  boxes: ReturnType<typeof getBoxes> extends Promise<infer T> ? T : never,
  shippingTags: Array<{ tag: string; activeProductCount: number }> = [],
) {
  const warnings: string[] = [];

  // A rule for a tag no product carries looks perfectly fine in the editor and
  // silently never fires -- the exact failure mode tags are prone to.
  const used = new Set(tagPrecedence(boxes).map((t) => t.trim().toLowerCase()));
  for (const { tag, activeProductCount } of shippingTags) {
    if (activeProductCount === 0 && used.has(tag.trim().toLowerCase())) {
      warnings.push(
        `No active product carries the tag "${tag}", so rules using it will never match.`,
      );
    }
  }

  for (const box of boxes) {
    if (box.loadouts.length === 0) {
      warnings.push(`"${box.name}" has no permitted combinations, so nothing can go in it.`);
    }
    for (const a of box.loadouts) {
      for (const b of box.loadouts) {
        if (a === b) continue;
        const aSubsetOfB = Object.entries(a.items).every(
          ([tag, qty]) => (b.items[tag] ?? 0) >= qty,
        );
        if (aSubsetOfB) {
          warnings.push(
            `"${box.name}": the combination ${describe(a.items)} is already covered by ` +
              `${describe(b.items)}, so it is redundant.`,
          );
        }
      }
    }
  }

  return { warnings: [...new Set(warnings)] };
}

function describe(items: Record<string, number>): string {
  return Object.entries(items)
    .map(([tag, qty]) => `${qty} x ${tag}`)
    .join(" + ");
}

function parse(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
