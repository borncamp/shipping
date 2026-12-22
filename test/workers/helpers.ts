import { env } from "cloudflare:test";

/**
 * Every migration, in filename order. Globbed rather than listed so a new
 * migration is picked up automatically — an explicit list silently rots the
 * moment someone forgets to add to it, and the whole point of running the real
 * migrations is that schema drift breaks tests instead of hiding.
 */
const MIGRATIONS = Object.entries(
  import.meta.glob("../../migrations/*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
).sort(([a], [b]) => a.localeCompare(b));

/** The migration filenames, in order. */
export function migrationNames(): string[] {
  return MIGRATIONS.map(([path]) => path.replace(/^.*\//, ""));
}

/**
 * Apply one migration by filename. Lets a test replay an UPGRADE rather than a
 * fresh install: the seed in a migration only does anything when rows already
 * exist, which `applySchema` on an empty database can never exercise.
 */
export async function applyMigration(name: string): Promise<void> {
  const entry = MIGRATIONS.find(([path]) => path.endsWith(name));
  if (!entry) throw new Error(`No such migration: ${name}`);
  await runStatements(entry[1]);
}

/** Apply the real migrations to the test database, in order. */
export async function applySchema(only?: (name: string) => boolean): Promise<void> {
  for (const [path, sql] of MIGRATIONS) {
    if (only && !only(path.replace(/^.*\//, ""))) continue;
    await runStatements(sql);
  }
}

/**
 * Statements this helper would produce, for checking them before they run.
 *
 * Exported because the splitting is naive -- ";" ends a statement and "--" ends
 * a line, both regardless of string literals -- so a migration that is valid
 * SQL can still be mis-applied here. That has bitten twice, each time as a
 * SQLITE_ERROR across dozens of unrelated tests rather than anything pointing
 * at the cause.
 */
export function splitStatements(sql: string): string[] {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

async function runStatements(sql: string): Promise<void> {
  for (const statement of splitStatements(sql)) {
    await env.DB.prepare(statement).run();
  }
}

/**
 * Drop every table, children before parents.
 *
 * Reverse creation order, because dropping a parent first leaves the child's
 * foreign key pointing at a table that no longer exists and SQLite refuses the
 * child's drop with "no such table".
 */
export async function dropAllTables(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
  ).all<{ name: string }>();

  for (const { name } of results.reverse()) {
    await env.DB.prepare(`DROP TABLE IF EXISTS "${name}"`).run();
  }
}

export async function resetDatabase(): Promise<void> {
  await dropAllTables();
  await applySchema();
}

/** A shop row plus the example box table, matching what a fresh install gets. */
export async function seedShop(domain = "test-shop.myshopify.com"): Promise<{
  shopId: number;
  callbackToken: string;
}> {
  const { ensureShop } = await import("../../src/config/seed.js");
  const { shopId, callbackToken } = await ensureShop(env.DB, domain);
  return { shopId, callbackToken };
}

/**
 * The plug box, as production has it: holds 10, priced by rule not by UPS.
 *
 * `seedDefaults` ships only the two worked-example boxes, so a test that cares
 * how plugs are priced has to add this. Production grew it through the admin.
 */
export async function seedPlugBox(shopId: number, name = "Plug box 10x10x6"): Promise<void> {
  const box = await env.DB.prepare(
    `INSERT INTO boxes
       (shop_id, name, sort_order, length_in, width_in, height_in,
        tare_weight_lb, max_weight_lb, ups_priced)
     VALUES (?, ?, 99, 10, 10, 6, 1, 150, 0) RETURNING id`,
  )
    .bind(shopId, name)
    .first<{ id: number }>();

  const loadout = await env.DB.prepare(
    `INSERT INTO box_loadouts (box_id, sort_order) VALUES (?, 0) RETURNING id`,
  )
    .bind(box!.id)
    .first<{ id: number }>();

  await env.DB.prepare(
    `INSERT INTO box_loadout_items (loadout_id, tag, qty) VALUES (?, 'plug', 10)`,
  )
    .bind(loadout!.id)
    .run();
}

/** Log in to the admin API and return a Cookie header value. */
export async function adminCookie(worker: {
  fetch: (request: Request) => Promise<Response>;
}): Promise<string> {
  const response = await worker.fetch(
    new Request("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-password" }),
    }),
  );
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

export async function shopifyHmac(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A realistic Shopify carrier-service callback payload. */
export function carrierPayload(
  items: Array<{ productId: number; quantity: number; grams: number }>,
) {
  return {
    rate: {
      origin: {
        country: "US",
        postal_code: "97201",
        province: "OR",
        city: "Portland",
        address1: "100 Grove Rd",
      },
      destination: {
        country: "US",
        postal_code: "78701",
        province: "TX",
        city: "Austin",
        address1: "55 Elm St",
      },
      items: items.map((item, index) => ({
        name: `Item ${index}`,
        sku: `SKU${index}`,
        quantity: item.quantity,
        grams: item.grams,
        price: 9900,
        vendor: "Nursery",
        requires_shipping: true,
        taxable: true,
        fulfillment_service: "manual",
        properties: null,
        product_id: item.productId,
        variant_id: 1000 + index,
      })),
      currency: "USD",
      locale: "en",
    },
  };
}

/** A UPS Shoptimeintransit response body with the given per-service totals. */
export function upsRateResponse(services: Record<string, number>) {
  return {
    RateResponse: {
      RatedShipment: Object.entries(services).map(([code, total]) => ({
        Service: { Code: code },
        TotalCharges: { CurrencyCode: "USD", MonetaryValue: total.toFixed(2) },
        TimeInTransit: {
          ServiceSummary: {
            EstimatedArrival: { Arrival: { Date: "20260212" }, BusinessDaysInTransit: "4" },
          },
        },
      })),
    },
  };
}
