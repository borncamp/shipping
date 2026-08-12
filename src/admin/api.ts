import { Hono } from "hono";
import { quoteShipment } from "../carrier/quote.js";
import {
  getBoxes,
  getServices,
  getSettings,
  getShopByDomain,
  parseRateMode,
} from "../config/repo.js";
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
  const [boxes, services, settings, shop] = await Promise.all([
    getBoxes(c.env.DB, shopId),
    getServices(c.env.DB, shopId),
    getSettings(c.env.DB, shopId),
    getShopByDomain(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN),
  ]);

  const { results: tagRows } = await c.env.DB.prepare(
    `SELECT DISTINCT tag FROM box_loadout_items i
     JOIN box_loadouts l ON l.id = i.loadout_id
     JOIN boxes b ON b.id = l.box_id WHERE b.shop_id = ? ORDER BY tag`,
  )
    .bind(shopId)
    .all<{ tag: string }>();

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
    knownTags: tagRows.map((r) => r.tag),
    upsServiceNames: UPS_SERVICE_NAMES,
    validation: validateConfig(boxes),
  });
});

interface BoxPayload {
  name: string;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  tareWeightLb: number;
  maxWeightLb: number | null;
  costHintCents: number | null;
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
          tare_weight_lb, max_weight_lb, cost_hint_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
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

adminApi.put("/settings", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const body = await c.req.json<Record<string, any>>();

  await c.env.DB.prepare(
    `UPDATE settings SET
       origin_json = ?, residential_default = ?, customer_classification = ?,
       ups_env = ?, handling_fee_cents = ?, fallback_mode = ?,
       fallback_cents_per_box = ?, unmatched_tag_behavior = ?,
       rate_mode = ?, test_mode_keyword = ?
     WHERE shop_id = ?`,
  )
    .bind(
      JSON.stringify(body.origin ?? {}),
      body.residentialDefault ? 1 : 0,
      ["00", "01", "04", "05", "06", "53"].includes(body.customerClassification)
        ? body.customerClassification
        : "01",
      body.upsEnv === "production" ? "production" : "cie",
      Math.round(Number(body.handlingFeeCents) || 0),
      body.fallbackMode === "none" ? "none" : "flat_per_box",
      Math.round(Number(body.fallbackCentsPerBox) || 0),
      ["own_box", "ignore", "error"].includes(body.unmatchedTagBehavior)
        ? body.unmatchedTagBehavior
        : "own_box",
      parseRateMode(body.rateMode),
      // An empty keyword would match nothing and silently hide every rate, so
      // fall back to the default rather than storing a blank.
      String(body.testModeKeyword ?? "").trim() || "Biggles McGoo",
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

  const [boxes, services, settings] = await Promise.all([
    getBoxes(c.env.DB, shopId),
    getServices(c.env.DB, shopId),
    getSettings(c.env.DB, shopId),
  ]);

  // Synthesise one pseudo-product per tag so the normal pipeline runs unchanged.
  const presetTags = new Map<string, string[]>();
  const items = (body.items ?? []).map((item, index) => {
    const productId = `test-${index}`;
    presetTags.set(productId, [item.tag]);
    return {
      name: `${item.tag} (test)`,
      sku: item.tag,
      quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)),
      grams: Math.round((Number(item.weightLb) || 0) * 453.59237),
      price: 0,
      vendor: null,
      requires_shipping: true,
      taxable: true,
      fulfillment_service: null,
      properties: null,
      product_id: productId as unknown as number,
      variant_id: index,
    };
  });

  const payload: CarrierRateRequest = {
    rate: {
      origin: {
        country: body.origin?.country ?? settings.origin.country ?? "US",
        postal_code: body.origin?.postal_code ?? settings.origin.postalCode ?? "",
        province: body.origin?.province ?? settings.origin.province ?? "",
        city: body.origin?.city ?? settings.origin.city ?? "",
        address1: body.origin?.address1 ?? settings.origin.address1 ?? "",
      },
      destination: {
        country: body.destination?.country ?? "US",
        postal_code: body.destination?.postal_code ?? "",
        province: body.destination?.province ?? "",
        city: body.destination?.city ?? "",
        address1: body.destination?.address1 ?? "",
        company_name: body.destination?.company_name ?? null,
      },
      items,
      currency: "USD",
    },
  };

  const result = await quoteShipment(
    {
      db: c.env.DB,
      shopId,
      settings,
      boxes,
      services,
      adminClient: null,
      upsClientId: c.env.UPS_CLIENT_ID,
      upsClientSecret: c.env.UPS_CLIENT_SECRET,
      presetTags,
    },
    payload,
  );

  return c.json({
    rates: result.rates,
    upsRates: result.upsRates,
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

// --- logs -------------------------------------------------------------------

adminApi.get("/logs", async (c) => {
  const { shopId } = await ensureShop(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 25));

  const { results } = await c.env.DB.prepare(
    `SELECT id, ts, request_json, packing_json, ups_summary_json, rates_json,
            duration_ms, error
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

/** Config problems worth surfacing before they silently break checkout. */
function validateConfig(boxes: ReturnType<typeof getBoxes> extends Promise<infer T> ? T : never) {
  const warnings: string[] = [];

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
