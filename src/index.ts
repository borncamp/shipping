import { Hono } from "hono";
import { adminApi } from "./admin/api.js";
import { quoteShipment } from "./carrier/quote.js";
import { testKeywordMatches } from "./carrier/test-mode.js";
import {
  getBoxes,
  getPricingTiers,
  getServices,
  getSettings,
  getShopByToken,
} from "./config/repo.js";
import type { Env } from "./env.js";
import { adminClientFor } from "./shopify/auth.js";
import { deleteTags, writeTags } from "./shopify/tags.js";
import type { CarrierRateRequest, CarrierRateResponse } from "./shopify/types.js";
import { verifyWebhookHmac } from "./shopify/webhooks.js";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));

// --- carrier callback -------------------------------------------------------

/**
 * Shopify's rate request. Budget is 10s with no retries; on error or timeout
 * Shopify caches the failure for 30s and falls back to the store's static rates,
 * so this handler must always answer quickly and never throw.
 */
app.post("/carrier/rate/:token", async (c) => {
  const startedAt = Date.now();
  const shop = await getShopByToken(c.env.DB, c.req.param("token"));
  if (!shop) return c.json({ rates: [] } satisfies CarrierRateResponse, 404);

  let payload: CarrierRateRequest;
  try {
    payload = await c.req.json<CarrierRateRequest>();
    if (!payload?.rate?.items) throw new Error("missing rate.items");
  } catch (error) {
    return c.json({ rates: [] } satisfies CarrierRateResponse, 400);
  }

  try {
    // One extra concurrent query, so tiers cost no wall-clock time on the
    // callback's critical path.
    const [boxes, services, settings, tiers] = await Promise.all([
      getBoxes(c.env.DB, shop.id),
      getServices(c.env.DB, shop.id),
      getSettings(c.env.DB, shop.id),
      getPricingTiers(c.env.DB, shop.id),
    ]);

    // Decide whether this shopper may see our rates at all, before doing any
    // packing or UPS work. An empty rate list is indistinguishable from having
    // no rate configured, so Shopify simply falls back to the store's own
    // options and the shopper notices nothing.
    const suppressed = suppressionReason(settings, payload);
    if (suppressed) {
      c.executionCtx.waitUntil(
        c.env.DB.prepare(
          `INSERT INTO rate_log (shop_id, request_json, duration_ms, error)
           VALUES (?, ?, ?, ?)`,
        )
          .bind(
            shop.id,
            JSON.stringify(payload.rate).slice(0, 20_000),
            Date.now() - startedAt,
            suppressed,
          )
          .run()
          .catch(() => undefined),
      );
      return c.json({ rates: [] } satisfies CarrierRateResponse);
    }

    const result = await quoteShipment(
      {
        db: c.env.DB,
        shopId: shop.id,
        settings,
        boxes,
        services,
        tiers,
        // Only needed on a tag cache miss, and the token is itself cached, so
        // this is normally free. A failure here is non-fatal: quoteShipment
        // degrades to the unmatched-tag path rather than dropping the request.
        adminClient: await adminClientFor(
          c.env.DB,
          shop.shopDomain,
          c.env.SHOPIFY_CLIENT_ID,
          c.env.SHOPIFY_CLIENT_SECRET,
          shop.apiVersion,
          3000,
        ).catch(() => null),
        upsClientId: c.env.UPS_CLIENT_ID,
        upsClientSecret: c.env.UPS_CLIENT_SECRET,
      },
      payload,
    );

    // Logging must not add latency to checkout.
    c.executionCtx.waitUntil(
      logRate(c.env.DB, shop.id, payload, result, Date.now() - startedAt),
    );

    return c.json({ rates: result.rates } satisfies CarrierRateResponse);
  } catch (error) {
    c.executionCtx.waitUntil(
      c.env.DB.prepare(
        `INSERT INTO rate_log (shop_id, request_json, duration_ms, error)
         VALUES (?, ?, ?, ?)`,
      )
        .bind(
          shop.id,
          JSON.stringify(payload.rate).slice(0, 20_000),
          Date.now() - startedAt,
          (error as Error).message,
        )
        .run()
        .catch(() => undefined),
    );
    // An empty list lets Shopify fall through to the store's own rates rather
    // than showing the customer a broken checkout.
    return c.json({ rates: [] } satisfies CarrierRateResponse);
  }
});

/** Null when the shopper should get rates, otherwise why they were withheld. */
function suppressionReason(
  settings: { rateMode: string; testModeKeyword: string },
  payload: CarrierRateRequest,
): string | null {
  if (settings.rateMode === "disabled") {
    return "Suppressed: rate mode is Disabled";
  }
  if (
    settings.rateMode === "test" &&
    !testKeywordMatches(payload.rate.destination, settings.testModeKeyword)
  ) {
    return `Suppressed: rate mode is Test and "${settings.testModeKeyword}" was not in the address`;
  }
  return null;
}

async function logRate(
  db: D1Database,
  shopId: number,
  payload: CarrierRateRequest,
  result: Awaited<ReturnType<typeof quoteShipment>>,
  durationMs: number,
): Promise<void> {
  const packing = {
    exact: result.packing.exact,
    boxes: result.packing.boxes.map((b) => ({
      name: b.box.name,
      weightLb: b.weightLb,
      billableWeightLb: b.billableWeightLb,
      contents: b.contents.map((u) => u.tag),
    })),
    unmatched: result.packing.unmatched.map((u) => u.tag),
    fallbackUsed: result.fallbackUsed,
    warnings: result.warnings,
  };

  await db
    .prepare(
      `INSERT INTO rate_log
         (shop_id, request_json, packing_json, ups_summary_json, rates_json,
          duration_ms, error, tier_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      shopId,
      JSON.stringify(payload.rate).slice(0, 20_000),
      JSON.stringify(packing),
      JSON.stringify(result.upsRates),
      JSON.stringify(result.rates),
      durationMs,
      result.error ?? null,
      result.appliedTier?.name ?? null,
    )
    .run()
    .catch(() => undefined);
}

// --- webhooks ---------------------------------------------------------------

app.post("/webhooks/shopify", async (c) => {
  // HMAC must be computed over the RAW body, not a re-serialised parse.
  const raw = await c.req.text();
  const valid = await verifyWebhookHmac(
    // Shopify signs webhooks with the app's client secret.
    c.env.SHOPIFY_CLIENT_SECRET,
    raw,
    c.req.header("X-Shopify-Hmac-Sha256") ?? null,
  );
  if (!valid) return c.text("Unauthorized", 401);

  const topic = c.req.header("X-Shopify-Topic") ?? "";
  const shopDomain = c.req.header("X-Shopify-Shop-Domain") ?? c.env.SHOPIFY_SHOP_DOMAIN;

  const shop = await c.env.DB.prepare(`SELECT id FROM shops WHERE shop_domain = ?`)
    .bind(shopDomain)
    .first<{ id: number }>();
  // Always 200: Shopify retries and eventually disables endpoints that error.
  if (!shop) return c.text("ok");

  try {
    const body = JSON.parse(raw) as {
      id?: number;
      tags?: string | string[];
      status?: string;
    };

    switch (topic) {
      case "products/create":
      case "products/update": {
        if (body.id) {
          const tags =
            typeof body.tags === "string"
              ? body.tags.split(",").map((t) => t.trim()).filter(Boolean)
              : (body.tags ?? []);
          // Status travels on the webhook, so archiving a product drops it out
          // of the coverage report without waiting for the next registration.
          await writeTags(c.env.DB, shop.id, [
            {
              id: String(body.id),
              tags,
              status: typeof body.status === "string" ? body.status.toUpperCase() : undefined,
            },
          ]);
        }
        break;
      }
      case "products/delete": {
        if (body.id) await deleteTags(c.env.DB, shop.id, String(body.id));
        break;
      }
      case "app/uninstalled": {
        await c.env.DB.prepare(`UPDATE shops SET carrier_service_id = NULL WHERE id = ?`)
          .bind(shop.id)
          .run();
        break;
      }
    }
  } catch {
    // Swallow: a malformed payload is not worth a retry storm.
  }

  return c.text("ok");
});

// --- admin ------------------------------------------------------------------

app.route("/api/admin", adminApi);

app.get("/admin", (c) => c.redirect("/admin/"));
app.get("/admin/*", (c) =>
  c.env.ASSETS.fetch(new Request(new URL("/index.html", c.req.url), c.req.raw)),
);
app.get("/", (c) => c.redirect("/admin/"));

export default app;
