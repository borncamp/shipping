import { Hono } from "hono";
import { adminApi } from "./admin/api.js";
import { loadQuoteConfig, loadQuoteDeps } from "./carrier/deps.js";
import { quoteShipment } from "./carrier/quote.js";
import { testKeywordMatches } from "./carrier/test-mode.js";
import { getShopByDomain, getShopByToken } from "./config/repo.js";
import type { Env } from "./env.js";
import { mcpAuthorized } from "./mcp/auth.js";
import { handleRpcRequest } from "./mcp/rpc.js";
import { buildTools } from "./mcp/tools.js";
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
    // All four config reads concurrently, so tiers cost no wall-clock time on
    // the callback's critical path. Loaded before the suppression check because
    // that check needs `settings` and must run before anything expensive.
    const config = await loadQuoteConfig(c.env.DB, shop.id);

    // Decide whether this shopper may see our rates at all, before doing any
    // packing or UPS work. An empty rate list is indistinguishable from having
    // no rate configured, so Shopify simply falls back to the store's own
    // options and the shopper notices nothing.
    const suppressed = suppressionReason(config.settings, payload);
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

    // Reuses the config above rather than re-reading it. The Shopify client is
    // built here and not before the suppression check, so a suppressed request
    // still costs nothing beyond the config reads.
    const result = await quoteShipment(
      await loadQuoteDeps(c.env, shop, { config }),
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

// --- MCP connector ----------------------------------------------------------

/**
 * Model Context Protocol endpoint, for use as a claude.ai custom connector.
 *
 * Registered before the /admin/* catch-all. Read-only in v1: it reads config and
 * prices shipments, and changes nothing.
 *
 * The bearer token travels in a header, never the URL. Workers Logs record
 * `request.url` and a parsed `path`, and while header values whose names contain
 * auth/key/secret/token are redacted automatically, PATH SEGMENTS NEVER ARE. A
 * secret in the path would therefore sit in Cloudflare's log store with no
 * app-level fix available.
 *
 * Every rejection is a 404, never a 401, so the endpoint is not confirmed to
 * exist to anyone without the token.
 */
app.all("/mcp", async (c) => {
  if (!mcpAuthorized(c.req.raw.headers, c.env.MCP_SECRET)) return c.notFound();

  // The 2026-07-28 revision dropped the GET stream and protocol sessions, so
  // POST is the only verb. 405 is what a 2025-era client expects to see here.
  if (c.req.method !== "POST") {
    return c.text("Method Not Allowed", 405, { Allow: "POST" });
  }

  const { status, body } = await handleRpcRequest(
    await c.req.text(),
    // Resolved per tool call, not here: tools/list runs on every client
    // connection and needs no shop, so it should cost no D1 queries. Read-only
    // on purpose -- ensureShop() would CREATE a shop and seed example boxes,
    // which a read-only connector has no business doing.
    buildTools(c.env, async () => {
      const shop = await getShopByDomain(c.env.DB, c.env.SHOPIFY_SHOP_DOMAIN);
      if (!shop) {
        throw new Error(
          `No shop configured for ${c.env.SHOPIFY_SHOP_DOMAIN || "(blank SHOPIFY_SHOP_DOMAIN)"}. ` +
            `Open the admin UI at /admin/ once to finish installation.`,
        );
      }
      return { id: shop.id, shopDomain: shop.shopDomain, apiVersion: shop.apiVersion };
    }),
    { name: "shipping-calc", version: "1.0.0" },
  );

  return body === null ? c.body(null, 202) : c.json(body as object, status as 200);
});

// Anything else under /mcp is a 404 too, so probing for a path-shaped secret
// (an earlier design, dropped for the logging reason above) finds nothing.
app.all("/mcp/*", (c) => c.notFound());

// --- admin ------------------------------------------------------------------

app.route("/api/admin", adminApi);

app.get("/admin", (c) => c.redirect("/admin/"));
app.get("/admin/*", (c) =>
  c.env.ASSETS.fetch(new Request(new URL("/index.html", c.req.url), c.req.raw)),
);
app.get("/", (c) => c.redirect("/admin/"));

export default app;
