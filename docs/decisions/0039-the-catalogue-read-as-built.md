# 0039 — The catalogue read, as built

Date: 2026-08-23
Status: accepted
Batch: C2b-i (builder)
Implements: [ADR 0037](0037-a-merged-read-is-typed-by-its-projection.md),
[ADR 0038](0038-two-empty-catalogues-told-apart.md),
[docs/contracts/catalogue.md](../contracts/catalogue.md) (I-27, I-29,
obligation 13), [docs/contracts/ui.md](../contracts/ui.md) ("The Catalogue tab",
invariants 38–39, obligation 16)
Over: [probe 2026-08-23](../probes/2026-08-23-c2b-i-read-path.md)

## What shipped

Four files of substance, and nothing writes:

| file | what |
|---|---|
| `packages/schema/src/overlay.ts` | `mergeOverlay`'s signature widened exactly as ADR 0037 specifies; `withMigrationHint` exported. **The body of neither changed** — one word, `RowOf<E>` to `R`, in the return cast |
| `apps/shipping-calc/src/admin/catalogue.ts` (98 lines) | the SELECT, the overlay read and the merge, in one file because I-27's detector is per-file |
| `apps/shipping-calc/src/admin/api.ts` | `GET /catalogue/products`, per-route `try/catch`, `c.json({ error }, 500)`. No `app.onError` — that is backlogged |
| `apps/shipping-calc/src/console/parts/catalogue.js.tpl` (116 lines) | the seventh console part, read-only, Coverage's error handling |

`npm run check` is green: core 109, feed 235, schema 71, ui 54, shipping-calc
**594 passed** (was `12 failed | 582 passed`), every typecheck including the
console-script gate.

## Decided while building

**1. `withMigrationHint` is applied where the raw error is — in
`catalogue.ts` — and not in the route handler.** `catalogue.md`'s failure-mode
row writes the remedy as `c.json({ error: (withMigrationHint(e) as Error).message }, 500)`
in the handler. Applying it there is wrong in one measurable way: every error
reaching that `catch` from `catalogueOverlay.read` **has already been hinted by
the port**, and the hint matches on the substring `no such table`, so a second
application appends the whole overlay-ledger paragraph a second time. The
operator would read the remedy twice and both suites would still pass — test C
asserts the words are present, not that they appear once. So the SELECT hints
its own error, the port hints its own, and the handler only turns an `Error`
into a body. Obligation 13's words — "answers `c.json({ error }, 500)` with
`withMigrationHint`'s message" — are met either way.

**2. The ORDER BY is in the SQL, with `id` as the tie-break.** Ordering the
*merged* rows would let an operator's edit move a row up the page: two reads of
an unchanged catalogue would disagree about what is on it, and the row someone
is editing would move under the cursor. This is the one mutant the integrator's
nine tests did not kill (below), and it is now asserted rather than commented.

**3. The route serves whatever the merge produced, including a column the
projection did not select.** An edit to `description_html` on a row read with
eight columns comes back as a ninth. Stripping it would mean the route deciding
that the merge is wrong about its own output; ADR 0037 already calls the
merged type an *understatement* on purpose. The tests that pin the eight columns
do so on rows with no edits, which is the honest scope of that assertion.

**4. The empty state is only reachable from a successful answer.** `catalogue`
stays `null` after a failure, and `renderCatalogue` returns early on `null`, so
"Nothing imported yet" cannot be what a 500 looks like. A `products` key that is
not an array gets its own visible warning rather than rendering as zero rows —
the one shape where "empty" and "the two ends disagree" would otherwise be the
same picture.

## Rejected

- **`app.onError`.** Four lines, fixes all eleven routes, and changes the answer
  of ten this batch does not test. ADR 0038 already rejected it *here*; the
  builder agrees and it stays in the backlog.
- **Casting at the seam.** Never written: `.all<ProductListRow>()` plus the
  widened signature makes the whole path typed end to end, and the spec file
  refuses `as unknown as` and `as ProductRow[]` by pattern anyway.
- **A generic `readList(entity)` helper.** It would build the table name at run
  time, which is invisible to I-27's scan and needs a third entry in the
  interpolated-table list. One entity, one literal.
- **Paging, hash routing, a table primitive.** None exists in this shell and
  none is added on speculation (`2026-08-19-c1a-admin-shell.md`). If it is ever
  wanted: `overlay.read` chunks at 99 ids, so a 50-row page is one D1 round trip
  and the live 314 is four.

## The mutation sweep — 16 mutants, 15 killed on the first run

Every mutant was applied and reverted inside one process (`try/finally`), never
with `git checkout`. What killed each:

| mutant | killed by |
|---|---|
| merge written in the browser (`mergeOverlay` named in the `.tpl`) | ui.md invariant 39 **and** `scripts/typecheck-console.sh` (`TS2304: Cannot find name 'mergeOverlay'`) |
| projection drops `shopify_gid` | `tsc`: `TS2345`, the argument is not assignable — ADR 0037's whole purpose, and it is a compile error, not a test |
| rows read as `Record<string, unknown>` (`.all()` with no generic) | `tsc`: `TS2345` again — the widened signature is not a hole |
| missing table degrades to `{"products": []}` | read seam B: `expected 200 to be 500` |
| the route's `try/catch` removed | read seam B **and** C: `text/plain; charset=UTF-8` |
| `withMigrationHint` not called | read seam B: no `SECOND of four ledgers` |
| the overlay read wrapped in a swallowing `catch` | read seam C: `expected 200 to be 500` |
| no `ORDER BY` | read seam: titles not in order |
| edits read with an empty id list | read seam: the imported title came back |
| the merge dropped altogether | read seam **and** I-27's detector, which named `catalogue.ts` as an offender |
| the SELECT moved into `api.ts` | I-27's detector named `api.ts`, and the spec's own "no catalogue SQL in api.ts" test |
| the tab given Logs' silence (no `catch`) | console tab B and C: nothing on screen |
| the empty state rendered on failure | console tab B: `/nothing imported yet/` matched a 500 |
| "Nothing imported yet." reworded to "No products." | console tab A |
| the tab marker reworded | **7 tests in 5 files** — TAB_MARKERS, the three document lists, the byte hash |

**The survivor, now closed.** `SELECT … FROM products` with no `ORDER BY`,
followed by `merged.sort(...)` on the *merged* titles: **9 of 9 passed.** The
only test carrying an edit does not look at the order and the only test that
looks at the order carries no edit, so the rule "an overlay edit cannot move a
row up the page" was enforced by nothing. `catalogue-read.test.ts` gained a
tenth test — rename the first row by title to `zzz …` and assert the id order is
unchanged — and the mutant now dies on it. That is the only addition to a spec
file written by the integrator, and it adds no interface.

**A residual hole, reported not closed.** Invariant 39 catches a browser-side
merge only if it *names* `value_json`, `catalogue_overlay` or `mergeOverlay`. A
part that spelled the same logic over a differently named payload would pass —
but it would need edits on the wire to merge, and the route does not send any.
Backlog material with the batch that first sends them.

## Surprises

- **A fourth hand-maintained list.** The probe's "what a seventh part costs"
  table names `TABS`, `renderers`, `CONSOLE_PARTS`, `TAB_MARKERS`, the byte
  record and three document marker lists. It misses
  `console-join.test.ts`'s `expect(tabs).toHaveLength(6)`, which fails on the
  seventh tab. It is a real guard — it stops the derived comparison below it
  going vacuous — so it was moved to 7 by hand rather than derived.
- **+5,047 bytes**, the largest jump the served page has taken: 45,949 → 50,996
  (UTF-16 45,858 → 50,889, the gap now 107). Roughly half the new part is the
  comment explaining why the browser never merges. Both measurement paths agree
  to the byte; `wrangler dev` was not re-run, that being the operator's.
- **Three orderings agree on this fixture, and that is luck.** SQLite's BINARY
  `ORDER BY title`, JavaScript's default `sort()` (which the spec compares
  against) and `localeCompare` (which the surviving mutant used) all produce the
  same sequence for the 14 real titles, because every pair differs inside its
  first few ASCII characters — the three en dashes and the embedded `"` never
  decide a comparison. That is why the mutant survived on order alone and had to
  be caught by an *edit* moving a row instead. A catalogue whose titles differ
  first at an accented character would need this looked at again; 314 rows of it
  are not testable here (probe, "Could not establish").
