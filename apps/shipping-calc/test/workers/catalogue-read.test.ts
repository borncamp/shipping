/**
 * The catalogue READ seam — docs/contracts/catalogue.md, I-29 and obligation 13,
 * over ADR 0037 (a merged read is typed by its projection) and ADR 0038 (two
 * empty catalogues, told apart).
 *
 * RED ON PURPOSE. `GET /api/admin/catalogue/products` and
 * `src/admin/catalogue.ts` do not exist; the builder makes these pass. Nothing
 * here writes through the route: `put`, forms and row creation are C2b-ii, and
 * the one overlay row these tests need is seeded through the port, the way an
 * operator's edit will arrive.
 *
 * WHY HERE. Same reason as `catalogue-overlay.test.ts`: this app's workers suite
 * is the only real D1 in the repo and, under ADR 0006, this app's database IS
 * the catalogue database. Both halves of the read — the base table and the
 * overlay — and the route that joins them only exist together here. State B
 * below is not a simulation either: "the catalogue ledger has not been applied"
 * is this suite with one migration set left out, and it is the live remote state
 * today (docs/blocked.md).
 *
 * FIXTURES COME FROM REALITY (standing rule 2). The rows are
 * `buildProbeSnapshot()`'s 14 real products — three statuses including
 * UNLISTED, a title carrying a `"` and a double space, tag counts 2…9,
 * `template_suffix` NULL throughout — inserted with column names taken from
 * `CATALOGUE_COLUMNS`, exactly as `feed-catalogue-seam.test.ts` does. Nothing in
 * this file is typed out by hand except the locally born row, which has no
 * fixture anywhere: zero of the 14 have a NULL `shopify_gid`.
 *
 * WHAT THIS CANNOT ESTABLISH, and no test in this batch can: whether 314 merged
 * rows behave. Every number in the contract is 14 rows scaled arithmetically.
 * Blocked on the operator's apply and on A3.
 */
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDatabase } from "@commerce/core/test";
import { CATALOGUE_COLUMNS } from "@commerce/schema";
import * as schema from "@commerce/schema";
// By relative path: `@commerce/feed` exports exactly one entry point and
// `snapshot.fixture.ts` is deliberately not part of it (feed-catalogue-seam.test.ts).
import { buildProbeSnapshot } from "../../../../packages/feed/src/snapshot.fixture.js";

const BASE = "https://worker.test";
const ROUTE = `${BASE}/api/admin/catalogue/products`;

const APP_MIGRATIONS = import.meta.glob("../../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const CATALOGUE_MIGRATIONS = import.meta.glob("../../../../packages/schema/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const OVERLAY_MIGRATIONS = import.meta.glob(
  "../../../../packages/schema/migrations-overlay/*.sql",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

/** All four ledgers the console needs. The other two states drop one each. */
const ALL = { ...APP_MIGRATIONS, ...CATALOGUE_MIGRATIONS, ...OVERLAY_MIGRATIONS };
const NO_CATALOGUE = { ...APP_MIGRATIONS, ...OVERLAY_MIGRATIONS };
const NO_OVERLAY = { ...APP_MIGRATIONS, ...CATALOGUE_MIGRATIONS };

/**
 * The columns the list projection selects, in contract order (obligation 13).
 *
 * Not the whole row: 312 bytes against 1,966, 96 KiB against 603 KiB at the live
 * 314. `shopify_gid` is in here even though the list never displays it —
 * without it `mergeOverlay` cannot check the anchor, and the failure lands on
 * whoever edits a row next rather than on whoever wrote the read.
 */
const PROJECTION = [
  "id",
  "shopify_gid",
  "handle",
  "title",
  "status",
  "product_type",
  "tags_json",
  "synced_at",
] as const;

/** The port, read off a namespace import so a red file still typechecks. */
type Port = {
  catalogueOverlay: (db: unknown) => {
    put: (
      edit: {
        entity: "products";
        rowId: number;
        shopifyGid: string;
        column: string;
        value: string | number | null;
        base: string | number | null;
      },
      atMs: number,
    ) => Promise<{ applied: boolean; reason?: string }>;
  };
};
const port = (): Port => schema as unknown as Port;

const NOW = 1_755_500_000_000;

type Row = Record<string, unknown>;

/** Insert products the way `feed-catalogue-seam.test.ts` does: columns from the seam. */
async function seedProducts(rows: readonly Row[]): Promise<void> {
  const columns = Object.keys(CATALOGUE_COLUMNS.products).filter(
    (c) => c !== "shopify_legacy_id", // STORED generated (I-14) — never bound
  );
  const sql = `INSERT INTO products (${columns.join(", ")}) VALUES (${columns
    .map(() => "?")
    .join(", ")})`;
  for (const row of rows) {
    await env.DB.prepare(sql)
      .bind(...columns.map((c) => row[c] ?? null))
      .run();
  }
}

/** The 14 real products, as row objects. */
const fixtureProducts = (): Row[] => buildProbeSnapshot().products as unknown as Row[];

async function cookie(): Promise<string> {
  const login = await SELF.fetch(`${BASE}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  return (login.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

async function get(): Promise<{ status: number; contentType: string; body: any }> {
  const response = await SELF.fetch(ROUTE, { headers: { Cookie: await cookie() } });
  const contentType = response.headers.get("Content-Type") ?? "";
  // Deliberately NOT `response.json()`: the failure this batch exists to catch
  // is a `text/plain` body, and json() would throw the evidence away.
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* left as text — that is itself the finding */
  }
  return { status: response.status, contentType, body };
}

describe("the merged read", () => {
  beforeEach(async () => {
    await resetDatabase(env.DB, ALL);
  });

  it("serves the operator's edit, not the imported value", async () => {
    const products = fixtureProducts();
    await seedProducts(products);
    const target = products[0] as Row;

    // How an edit actually arrives: through the port, anchored to the GID.
    const put = await port()
      .catalogueOverlay(env.DB)
      .put(
        {
          entity: "products",
          rowId: target["id"] as number,
          shopifyGid: target["shopify_gid"] as string,
          column: "title",
          value: "Renamed by the operator",
          base: target["title"] as string,
        },
        NOW,
      );
    expect(put.applied, "the fixture edit did not land").toBe(true);

    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.products).toHaveLength(products.length);

    const merged = body.products.find((p: Row) => p["id"] === target["id"]);
    // The whole design in one assertion: the edit is in the database, and a read
    // that forgot to merge would serve the imported title with no error at all.
    expect(merged.title).toBe("Renamed by the operator");
    expect(merged.shopify_gid).toBe(target["shopify_gid"]);

    // Every other row is untouched — a merge that leaks an edit sideways is the
    // re-targeting disaster I-28 exists for, and it merges perfectly cleanly.
    for (const row of body.products as Row[]) {
      if (row["id"] === target["id"]) continue;
      const source = products.find((p) => p["id"] === row["id"]) as Row;
      expect(row["title"]).toBe(source["title"]);
    }
  });

  it("projects, and the projection carries shopify_gid and not the description", async () => {
    await seedProducts(fixtureProducts());

    const { body } = await get();
    for (const row of body.products as Row[]) {
      expect(Object.keys(row).sort()).toEqual([...PROJECTION].sort());
    }
    // 603 KiB against 96 KiB at the live 314, and `description_html` averages
    // 1,253 bytes of it for a tab that shows a title (ADR 0037).
    expect(JSON.stringify(body.products)).not.toMatch(/description_html/);

    // Ordered by the IMPORTED title, before any edit is merged: an edit must not
    // move a row up the page, and the order has to be stable across two reads.
    const titles = (body.products as Row[]).map((r) => r["title"]);
    expect(titles).toEqual([...titles].sort());
  });

  /**
   * [C2b-i BUILDER, added after the mutation sweep] The one mutant the nine
   * tests above did not kill: order the MERGED rows instead of the imported
   * ones — `SELECT … FROM products` with no ORDER BY, then a `.sort()` on the
   * merged titles in JavaScript. Nine of nine still passed, because the only
   * test with an edit in it does not look at the order and the only test that
   * looks at the order has no edits. The rule it walked through is the reason
   * the ORDER BY is in the SQL and not in the caller, so it is asserted here
   * rather than left to a comment.
   */
  it("orders by the imported title, so an edit cannot move a row up the page", async () => {
    const products = fixtureProducts();
    await seedProducts(products);

    const before = await get();
    const orderBefore = (before.body.products as Row[]).map((r) => r["id"]);
    const first = (before.body.products as Row[])[0] as Row;

    const renamed = "zzz — renamed to the end of the alphabet";
    const put = await port()
      .catalogueOverlay(env.DB)
      .put(
        {
          entity: "products",
          rowId: first["id"] as number,
          shopifyGid: first["shopify_gid"] as string,
          column: "title",
          value: renamed,
          base: first["title"] as string,
        },
        NOW,
      );
    expect(put.applied, "the fixture edit did not land").toBe(true);

    const after = await get();
    // Same rows, same positions. A page whose row order depends on what the
    // operator last typed cannot be paged, cannot be linked to, and moves under
    // the cursor of whoever is editing it.
    expect((after.body.products as Row[]).map((r) => r["id"])).toEqual(orderBefore);
    expect((after.body.products as Row[])[0]?.["title"]).toBe(renamed);
  });

  it("passes a locally born row through untouched", async () => {
    // shopify_gid IS NULL means C2 owns the row outright (I-22) and no overlay
    // row can address it. Zero of the 14 fixture products are like this, so this
    // one row is written by hand — the only hand-written row in the file.
    await env.DB.prepare(
      `INSERT INTO products (shopify_gid, handle, title, status) VALUES (NULL, ?, ?, ?)`,
    )
      .bind("born-here", "Born here", "ACTIVE")
      .run();

    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.products).toHaveLength(1);
    expect(body.products[0].shopify_gid).toBe(null);
    expect(body.products[0].title).toBe("Born here");
  });

  /**
   * [INTEGRATOR PASS 2] CHARACTERISATION, not a defect — the documented trade,
   * made executable so the day it stops being the trade is loud.
   *
   * The overlay has no foreign key into the catalogue (none is available across
   * ledgers), and this read is BOUNDED: `read(entity, rows.map(r => r.id))` asks
   * only for ids that still exist. So `mergeOverlay`'s "N edit(s) have no row to
   * merge onto" throw — which reads as if it covered this — is unreachable from
   * the read path, and a deleted base row simply takes its edits out of sight.
   * The re-import that shifts ids AND collides is caught loudly by the GID
   * anchor (I-28); the one that shifts them without colliding is this, and it is
   * why A3's obligation 12 now has to delete overlay rows by `(entity, row_id)`.
   */
  it("says nothing when a deleted base row orphans an edit (the trade, characterised)", async () => {
    const products = fixtureProducts();
    await seedProducts(products);
    const first = (await get()).body.products[0] as Row;

    await port()
      .catalogueOverlay(env.DB)
      .put(
        {
          entity: "products",
          rowId: first["id"] as number,
          shopifyGid: first["shopify_gid"] as string,
          column: "title",
          value: "an edit nobody will ever see again",
          base: first["title"] as string,
        },
        NOW,
      );
    await env.DB.prepare(`DELETE FROM products WHERE id = ?`).bind(first["id"]).run();

    const { status, body } = await get();
    expect(status).toBe(200);
    expect((body.products as Row[]).length).toBe(products.length - 1);
    expect(JSON.stringify(body)).not.toContain("nobody will ever see");

    // And the edit is still sitting there, unreachable and unmentioned.
    const left = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM catalogue_overlay WHERE row_id = ?`,
    )
      .bind(first["id"])
      .all<{ n: number }>();
    expect(left.results[0]?.n, "the orphan was cleaned up — update obligation 12").toBe(1);
  });

  it("answers 401 in the shape api() understands, with no session", async () => {
    const response = await SELF.fetch(ROUTE);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });
});

describe("the two empty states are told apart (I-29, ADR 0038)", () => {
  it("A — the tables are empty: 200 and an empty list", async () => {
    await resetDatabase(env.DB, ALL);

    const { status, contentType, body } = await get();
    expect(status).toBe(200);
    expect(contentType).toMatch(/application\/json/);
    // "Not imported", never "no products". The wording is the tab's job
    // (ui.md invariant 38); the route's job is to make this state a 200 so the
    // tab can tell it from the one below.
    expect(body).toEqual({ products: [] });
  });

  it("B — the catalogue ledger was never applied: 500, JSON, and the remedy", async () => {
    // Three ledgers of four, which is the live remote state today.
    await resetDatabase(env.DB, NO_CATALOGUE);

    const { status, contentType, body } = await get();
    expect(status).toBe(500);
    // The whole point. Hono's default handler answers `text/plain` "Internal
    // Server Error"; `api()` cannot parse that, falls back to
    // `Request failed (500)`, and every word of the remedy goes to console.error.
    expect(contentType, "a text/plain 500 reaches the operator as `Request failed (500)`").toMatch(
      /application\/json/,
    );
    expect(body.error).toMatch(/no such table: (main\.)?products/);
    expect(body.error).toMatch(/SECOND of four ledgers/);
    expect(body.error).toMatch(/wrangler\.jsonc/);
    // One spelling of the fix, and it is packages/schema's: the app must call
    // withMigrationHint rather than write its own copy.
    expect(body.error).toMatch(/migrations apply/);
  });

  it("C — the overlay ledger was never applied: 500 naming the FOURTH ledger", async () => {
    await resetDatabase(env.DB, NO_OVERLAY);
    await seedProducts(fixtureProducts());

    const { status, contentType, body } = await get();
    expect(status).toBe(500);
    expect(contentType).toMatch(/application\/json/);
    // It must NOT degrade to "no edits": that is indistinguishable from a
    // correctly merged read and would serve every edit back as stale (ADR 0033).
    expect(body.error).toMatch(/no such table: (main\.)?catalogue_overlay/);
    expect(body.error).toMatch(/FOURTH, independent ledger/);
    expect(body.error).toMatch(/wrangler\.overlay\.jsonc/);
    expect(body.products).toBeUndefined();
  });
});

describe("where the read lives (obligation 13)", () => {
  const ADMIN = import.meta.glob("../../src/admin/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("keeps the SELECT and the mergeOverlay call in one file", () => {
    const source = Object.entries(ADMIN).find(([path]) => path.endsWith("/catalogue.ts"))?.[1];
    expect(source, "src/admin/catalogue.ts does not exist").toBeTypeOf("string");
    const text = source as string;

    // I-27's detector is per-file: SQL here and the merge next door makes this
    // file an offender in catalogue-overlay.test.ts, for a reason that reads
    // like a false positive and tempts someone into the allowlist.
    expect(text).toMatch(/\bFROM\s+products\b/i);
    expect(text).toMatch(/\bimport\b[^;]*\bmergeOverlay\b[^;]*\bfrom\b/s);
    expect(text).toMatch(/\bmergeOverlay\s*\(/);

    // A literal table name, not `FROM "${entity}"` — an interpolated one is
    // invisible to the detector and needs a second declaration (I-27's second
    // list, which has exactly two entries and does not need a third).
    expect(text).not.toMatch(/FROM\s+["'`]?\$\{/);

    // Selected always, displayed never (ADR 0037).
    expect(text).toMatch(/shopify_gid/);

    // The cast this batch exists to refuse. `as unknown as ProductRow[]` works
    // at run time and discards the only compile-time guard the design has —
    // including the one that makes the missing anchor a compile error here
    // instead of a throw in C2b-ii.
    expect(text).not.toMatch(/as\s+unknown\s+as/);
    expect(text).not.toMatch(/as\s+(readonly\s+)?(ProductRow|VariantRow|CollectionRow)\s*\[\]/);
  });

  it("leaves api.ts with no catalogue SQL of its own", () => {
    const api = Object.entries(ADMIN).find(([path]) => path.endsWith("/api.ts"))?.[1] as string;
    expect(api).toBeTypeOf("string");
    expect(api).not.toMatch(/\b(FROM|INTO|UPDATE|JOIN)\s+["[]?(products|variants|collections)\b/i);
  });
});
