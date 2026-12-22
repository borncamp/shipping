/**
 * The catalogue READ — the projection, the merge and the migration remedy, in
 * one file because all three are one decision.
 *
 * Contract: docs/contracts/catalogue.md, I-27, I-29 and consumer obligation 13,
 * over ADR 0037 (a merged read is typed by its projection) and ADR 0038 (two
 * empty catalogues, told apart). Read path only: C2b-i writes nothing, and
 * `put`, `forget` and row creation are C2b-ii's.
 *
 * WHY THE SQL AND THE MERGE ARE NEIGHBOURS. I-27's detector is per-file: a file
 * that names a catalogue table in SQL must also import `mergeOverlay` and call
 * it, or the suite fails it as a raw reader. That is the point — the one failure
 * this design has is a consumer that reads the base table, never merges, and
 * serves an operator's edit back as though it had never been made, which
 * nothing errors on. Splitting these two halves across two files would make the
 * SQL half an offender for a reason that reads like a false positive, and the
 * next person would reach for the allowlist. The table name is a literal for
 * the same reason: a name this file built at run time out of an `entity`
 * variable would be invisible to a source-text scan, and would need a third
 * entry in I-27's second list to be admitted at all.
 *
 * WHY THE ROUTE, AND NOT THIS FILE, ANSWERS. This module throws. The handler in
 * `api.ts` turns the throw into `c.json({ error }, 500)`, because Hono's default
 * answers `text/plain` and the shell's `api()` cannot parse that — the operator
 * would read `Request failed (500)` while the remedy went to `console.error`.
 */
import { catalogueOverlay, mergeOverlay, withMigrationHint } from "@commerce/schema";
import type { Merged, ProductRow } from "@commerce/schema";

/**
 * The list projection, in contract order (obligation 13).
 *
 * 312 bytes a row against 1,966 for the whole row — 96 KiB against 603 KiB at
 * the live 314, and `description_html` averages 1,253 bytes of the difference
 * for a screen that shows a title.
 *
 * `shopify_gid` is in the list although the list never displays it. It is the
 * overlay's anchor, and which rows carry an edit is not knowable before the
 * read: omit it and every page works until the day someone edits a row on it.
 * Since ADR 0037 the type says so too, so dropping it here is a compile error
 * rather than a throw in whichever batch adds the editor.
 */
export const PRODUCT_LIST_COLUMNS = [
  "id",
  "shopify_gid",
  "handle",
  "title",
  "status",
  "product_type",
  "tags_json",
  "synced_at",
] as const;

/** One row of the list, typed by what the SELECT actually asks for. */
export type ProductListRow = Pick<ProductRow, (typeof PRODUCT_LIST_COLUMNS)[number]>;

/**
 * Every product, with the operator's edits applied.
 *
 * THROWS, and does not degrade, in three cases the caller must let out: the
 * catalogue tables are missing (the remedy is added here, where the raw error
 * is — `catalogueOverlay` cannot help, because with the catalogue ledger
 * missing its `read` returns `[]` and its `forget` returns `0` without
 * complaining); the overlay table is missing (`read` throws, already carrying
 * its own remedy, which is why nothing hints it a second time); and an edit that
 * cannot be anchored or has no row (I-28). An empty list means "nothing
 * imported", and the two are told apart by the status code, not by a log.
 *
 * ORDERED BY THE IMPORTED TITLE, before the merge, deliberately: ordering the
 * merged rows would let an edit move a product up the page, so two reads of an
 * unchanged catalogue could disagree about what is on it. `id` breaks the tie —
 * 22 live products share a `shopify_updated_at` second and titles repeat too.
 */
export async function readProductList(db: D1Database): Promise<Merged<ProductListRow>[]> {
  let rows: ProductListRow[];
  try {
    const query = await db
      .prepare(
        `SELECT id, shopify_gid, handle, title, status, product_type, tags_json, synced_at
         FROM products ORDER BY title, id`,
      )
      .all<ProductListRow>();
    rows = query.results;
  } catch (error) {
    // The ONE spelling of the fix, and it is packages/schema's: the ledger count
    // lives there, so a copy here would be the one that goes stale (ADR 0038).
    throw withMigrationHint(error);
  }

  // Never a bare `read`: there is no such overload, and the id list is what
  // bounds it. One D1 round trip per 99 ids — 14 rows is one, the live 314 is
  // four.
  const edits = await catalogueOverlay(db).read(
    "products",
    rows.map((row) => row.id),
  );

  return mergeOverlay("products", rows, edits);
}
