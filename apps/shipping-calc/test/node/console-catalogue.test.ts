import { describe, expect, it } from "vitest";
import { CONSOLE_PARTS, consoleScript } from "../../src/console/index.js";
import { boot, settle, type Answers } from "./console-harness.js";
import { button, textOf, walk, type StubDocument, type StubElement } from "./stub-dom.js";
// By relative path, like `feed-catalogue-seam.test.ts`: `@commerce/feed` exports
// one entry point and `snapshot.fixture.ts` is deliberately not part of it.
import { buildProbeSnapshot } from "../../../../packages/feed/src/snapshot.fixture.js";

/**
 * THE CATALOGUE TAB — docs/contracts/ui.md, "The Catalogue tab", invariants 38
 * and 39, over ADR 0038.
 *
 * RED ON PURPOSE. `src/console/parts/catalogue.js.tpl` and its three list
 * entries (`TABS`, `renderers`, `CONSOLE_PARTS`) do not exist; the builder makes
 * these pass. Invariant 39 is the exception and is green today — it is a
 * prohibition, and the batch that adds a catalogue renderer is the batch that
 * could break it.
 *
 * WHY HERE and not in the workers suite: the served-document tests can see that
 * a marker string is present and nothing else. Whether the tab tells "nothing
 * imported" apart from "the ledger was never applied" is a question about what
 * the renderer DOES with an answer, and only a booted script can answer it.
 * workerd refuses `new Function`, so this runs in the unit project.
 *
 * THE ANSWERS ARE REAL, in the direction that matters. The 200 payload is
 * `buildProbeSnapshot()`'s own products projected to the eight columns the
 * contract's read selects — 14 real rows, three statuses, a title carrying a
 * `"` and a double space. The 500 payload is the message `withMigrationHint`
 * actually produces, copied from `packages/schema/src/overlay.ts`, because the
 * whole point of the test is that every word of it reaches the screen. Standing
 * rule 2: the last two answers this harness invented were both wrong, and both
 * wrong in the direction that keeps a test green (invariant 37).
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

const PRODUCTS = buildProbeSnapshot().products.map((row) =>
  Object.fromEntries(PROJECTION.map((c) => [c, (row as unknown as Record<string, unknown>)[c]])),
);

/** What the operator gets today: three ledgers of four (docs/blocked.md). */
const LEDGER_MISSING =
  "D1_ERROR: no such table: products — the catalogue migration set has not been " +
  "applied to this database. It is the SECOND of four ledgers: npx wrangler d1 " +
  "migrations apply shipping-calc --local -c packages/schema/wrangler.jsonc (and " +
  "--remote, the operator's action alone). The overlay set is separate and " +
  "independent of it in both directions (ADR 0034).";

const answering = (answer: { status: number; body: unknown }): Answers => ({
  "/catalogue/products": () => answer,
});

/** Put the Catalogue tab on screen. Fails loudly while the tab does not exist. */
function openCatalogue(doc: StubDocument): void {
  const tabs = doc.ids.get("tabs")?.children ?? [];
  const tab = tabs.find((node) => textOf(node) === "Catalogue");
  if (!tab) {
    throw new Error(
      `no Catalogue tab — tabs are [${tabs.map((t) => textOf(t)).join(", ")}]. ` +
        "It costs three entries: TABS in prelude.js.tpl, renderers in " +
        "mount.js.tpl, CONSOLE_PARTS in src/console/index.ts — plus a TAB_MARKERS " +
        "entry, or console-boot.test.ts goes red.",
    );
  }
  tab.click();
}

const view = (doc: StubDocument): StubElement => doc.ids.get("view") as StubElement;

async function load(answer: { status: number; body: unknown }): Promise<StubDocument> {
  const booted = boot(consoleScript, undefined, answering(answer));
  await settle();
  openCatalogue(booted.doc);
  button(view(booted.doc), "Load catalogue").click();
  await settle();
  return booted.doc;
}

describe("the catalogue tab", () => {
  it("is a tab, and carries the marker that says which products these are", async () => {
    const booted = boot(consoleScript, undefined, answering({ status: 200, body: { products: [] } }));
    await settle();
    openCatalogue(booted.doc);

    // Invariant 4's pinned string, and the label ruling in one sentence: the
    // Coverage tab counts this app's shop-scoped `product_tags`, this tab counts
    // packages/schema's `products`, and they legitimately disagree (ADR 0006).
    expect(textOf(view(booted.doc))).toContain(
      "Imported catalogue rows — not the tagged products the Coverage tab counts.",
    );
    // Nothing fetches on mount — both existing data tabs wait for a button.
    expect(booted.calls.map((c) => c.url)).toEqual(["/api/admin/config"]);
  });

  it("renders the rows the route returned", async () => {
    const doc = await load({ status: 200, body: { products: PRODUCTS } });
    const text = textOf(view(doc));

    for (const product of PRODUCTS) {
      expect(text, `product ${String(product["id"])} is not on screen`).toContain(
        String(product["title"]),
      );
    }
    // Including the awkward real one: an embedded double quote and a double
    // space, which is what a fixture invented by hand would not have had.
    expect(text).toContain('Eastern Bluestar Plant - Amsonia tabernaemontana  - 2" Plug');
  });

  it("A — says NOT IMPORTED, and never 'no products'", async () => {
    const doc = await load({ status: 200, body: { products: [] } });
    const text = textOf(view(doc));

    // Obligation 4, since A2a, enforced nowhere until now: until A3 runs every
    // catalogue table is empty while the store has 314 products.
    expect(text).toMatch(/nothing imported yet/i);
    expect(text).toMatch(/A3|import/i);
    expect(text).not.toMatch(/no products/i);
    expect(text).not.toMatch(/catalogue is empty/i);
  });

  it("B — puts the migration remedy on screen, whole and in red", async () => {
    const doc = await load({ status: 500, body: { error: LEDGER_MISSING } });
    const text = textOf(view(doc));

    // Every clause the operator needs to act, and the reason this batch exists:
    // without the route's try/catch and this tab's catch, all of it lands in
    // console.error and the screen reads `Request failed (500)` (ADR 0038).
    expect(text).toContain("no such table: products");
    expect(text).toContain("SECOND of four ledgers");
    expect(text).toContain("packages/schema/wrangler.jsonc");
    expect(text).not.toMatch(/Request failed/);

    // In red, not as a paragraph of body copy: `status(node, msg, false)`.
    const red = walk(view(doc)).filter((n) => String(n.className ?? "").includes("bad"));
    expect(red.length, "the failure is not marked as a failure").toBeGreaterThan(0);
    expect(red.map((n) => textOf(n)).join(" ")).toContain("SECOND of four ledgers");

    // And the empty state must NOT be what a failure looks like.
    expect(text).not.toMatch(/nothing imported yet/i);
  });

  it("C — names the fourth ledger when the overlay set is the missing one", async () => {
    const doc = await load({
      status: 500,
      body: {
        error:
          "D1_ERROR: no such table: catalogue_overlay — the overlay migration set " +
          "has not been applied to this database. It is a FOURTH, independent " +
          "ledger: npx wrangler d1 migrations apply shipping-calc --local -c " +
          "packages/schema/wrangler.overlay.jsonc",
      },
    });
    // Three of four is the case that bites hardest (docs/blocked.md), and the
    // two remedies name different config files. Collapsing them into "save
    // failed" or "could not load" throws the difference away.
    expect(textOf(view(doc))).toContain("packages/schema/wrangler.overlay.jsonc");
  });

  /**
   * [INTEGRATOR PASS 2] D — the two states are exclusive over TIME as well.
   *
   * The adversary left this deliberately, because the fix is one statement in a
   * handler this contract quotes verbatim and that made it a ruling rather than
   * a repair. Ruled: fix it. A tab whose whole purpose is to tell the two empty
   * catalogues apart must not put both claims on screen at once, and it did —
   * `catalogue` survived the failure, so "the catalogue tables exist and hold no
   * rows" stayed rendered directly beneath the red remedy that proves it false.
   * Reachability is low today (a successful empty load, then a failure) and
   * becomes ordinary the moment the operator applies the catalogue ledger and
   * then the overlay apply is the one still outstanding.
   */
  it("D — a failure after an empty load drops the empty state instead of stacking", async () => {
    let answer: { status: number; body: unknown } = { status: 200, body: { products: [] } };
    const booted = boot(consoleScript, undefined, { "/catalogue/products": () => answer });
    await settle();
    openCatalogue(booted.doc);

    button(view(booted.doc), "Load catalogue").click();
    await settle();
    expect(textOf(view(booted.doc))).toMatch(/nothing imported yet/i);

    answer = { status: 500, body: { error: LEDGER_MISSING } };
    button(view(booted.doc), "Reload catalogue").click();
    await settle();

    const text = textOf(view(booted.doc));
    expect(text).toContain("SECOND of four ledgers");
    // The whole point: a stale positive claim must not outlive the fact.
    expect(text, "both empty states are on screen at once").not.toMatch(/nothing imported yet/i);
    // And the red line survives the extra render() the fix adds.
    const red = walk(view(booted.doc)).filter((n) => String(n.className ?? "").includes("bad"));
    expect(red.map((n) => textOf(n)).join(" ")).toContain("SECOND of four ledgers");
  });
});

describe("invariant 39 — no console part merges", () => {
  it("names neither value_json, nor catalogue_overlay, nor mergeOverlay", () => {
    // `.tpl` is outside I-27's raw-reader detector AND outside its `value_json`
    // single-parser rule — both scan `.ts`. It is NOT outside
    // scripts/typecheck-console.sh, which has read these files as code since
    // C2a, so a browser-side `applyEdits(rows, edits)` would typecheck cleanly,
    // pass the whole suite, skip the GID anchor check, and be invisible to the
    // one rule standing between a raw read and stale data.
    //
    // CONSOLE_PARTS is the only list that holds every part's text, which is why
    // the assertion is here and not over the served document.
    for (const part of CONSOLE_PARTS) {
      expect(part.source, `${part.name} parses an overlay value`).not.toMatch(/value_json/);
      expect(part.source, `${part.name} reaches the overlay table`).not.toMatch(
        /catalogue_overlay/,
      );
      expect(part.source, `${part.name} merges in the browser`).not.toMatch(/mergeOverlay/);
    }
    expect(CONSOLE_PARTS.length).toBeGreaterThan(0);
  });
});

/**
 * [C2b-i ADVERSARY] THE ROW BODY, AND THE SHAPE GUARD.
 *
 * Written after a mutation sweep of `parts/catalogue.js.tpl` in which five
 * mutants survived the whole unit project — every one of them in code the tab
 * renders on every load:
 *
 *   - `catalogueTags(row.tags_json).join(", ") || "—"` -> `"—"`      SURVIVED
 *   - `catalogueWhen(row.synced_at)`                   -> `"—"`      SURVIVED
 *   - `row.product_type || "—"`                        -> `row.product_type`
 *                                                                    SURVIVED
 *   - `row.shopify_gid ? "" : "born here"` INVERTED                  SURVIVED
 *   - the whole `if (!Array.isArray(rows))` guard DELETED            SURVIVED
 *
 * The tests above assert that each product's TITLE reaches the screen, which is
 * true of a table with six of its seven columns wrong. Both helper functions
 * were reachable only through assertions that never looked at them.
 *
 * Not a fixture gap, except for the last: 3 of the 14 fixture products already
 * carry an empty `product_type` (45 of the live 314 do), and every one of them
 * has tags and a `synced_at`. Zero have a NULL `shopify_gid`, which the probe
 * recorded, so the locally born row is the one row written by hand here.
 */

/** The `<tbody>` rows, as arrays of cell text in column order. */
function bodyRows(doc: StubDocument): string[][] {
  return walk(view(doc))
    .filter((node) => node.tagName === "tr")
    .map((tr) => tr.children.filter((c) => c.tagName === "td").map((td) => textOf(td)))
    .filter((cells) => cells.length > 0);
}

describe("the row body — the columns nothing asserted", () => {
  it("renders every column, including the ones only production has", async () => {
    const doc = await load({ status: 200, body: { products: PRODUCTS } });
    const rows = bodyRows(doc);
    expect(rows).toHaveLength(PRODUCTS.length);

    for (const [index, product] of PRODUCTS.entries()) {
      const cells = rows[index] as string[];
      expect(cells[0], `row ${index} title`).toBe(String(product["title"]));
      expect(cells[1], `row ${index} handle`).toBe(String(product["handle"]));
      expect(cells[2], `row ${index} status`).toBe(String(product["status"]));
      // Blank must read as blank, not as missing: 3 of these 14 and 45 of the
      // live 314 carry an empty product_type, so it is the common case.
      expect(cells[3], `row ${index} type`).toBe(product["product_type"] || "—");
      // `tags_json` is a JSON array in a TEXT column. This store's tags include
      // `big_tree`, `bigtree` AND `Big Tree`, which differ only in case and
      // separator, so the column has to show them verbatim.
      expect(cells[4], `row ${index} tags`).toBe(
        (JSON.parse(String(product["tags_json"])) as string[]).join(", ") || "—",
      );
      // `synced_at` is unixepoch SECONDS, ours, not Shopify's. Compared against
      // the same computation rather than a pinned string: the stub fixes no
      // locale and no timezone, and a pinned "8/12/2025" would be a test that
      // only passes in one of them.
      expect(cells[5], `row ${index} imported`).toBe(
        new Date(Number(product["synced_at"]) * 1000).toLocaleDateString(),
      );
    }
  });

  it("labels a locally born row, and labels only that row", async () => {
    // shopify_gid IS NULL means C2 owns the row outright (catalogue.md I-22) and
    // it behaves differently on every write path C2b-ii is about to add. Zero of
    // the 14 fixture products are like this, so this row is hand-written — the
    // same gap `catalogue-read.test.ts` fills the same way.
    const bornHere = {
      id: 9001,
      shopify_gid: null,
      handle: "born-here",
      title: "Born here",
      status: "ACTIVE",
      product_type: "",
      tags_json: "[]",
      synced_at: 1_755_000_000,
    };
    const doc = await load({ status: 200, body: { products: [PRODUCTS[0], bornHere] } });
    const rows = bodyRows(doc);

    expect(rows[0]?.[6], "an imported row must carry no origin label").toBe("");
    expect(rows[1]?.[6], "a locally born row is C2's outright and must say so").toBe("born here");
    // The empty tags array is the other blank this row carries.
    expect(rows[1]?.[4], "an empty tag array reads as blank, not as an empty string").toBe("—");
  });

  it("says so when a 200 is not a products list, and never reads as empty", async () => {
    // The route answers `{products: [...]}` or a 500. Anything else means the
    // two ends disagree — and rendering zero rows for it would look exactly like
    // "nothing imported yet", which is the one distinction this batch exists to
    // keep (ui.md invariant 38).
    for (const body of [{}, { products: null }, { products: "oops" }, { products: {} }]) {
      const doc = await load({ status: 200, body });
      const text = textOf(view(doc));
      const label = JSON.stringify(body);

      expect(text, `${label} did not report the disagreement`).toContain(
        "The catalogue route answered without a products list",
      );
      expect(text, `${label} rendered as the empty state`).not.toMatch(/nothing imported yet/i);
      expect(bodyRows(doc), `${label} rendered rows`).toHaveLength(0);
      // Marked, not body copy: `.warn` is a bordered amber block in shell.css.
      const warned = walk(view(doc)).filter((n) => String(n.className ?? "").includes("warn"));
      expect(warned.length, `${label} rendered the disagreement as ordinary text`).toBeGreaterThan(
        0,
      );
    }
  });
});
