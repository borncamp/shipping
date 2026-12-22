# Probe: C2b-i — the catalogue read path

Date: 2026-08-23
Verified against: this working tree at `d898ff6` (branch `testing`, clean) with a
green `npm run check` (1048 tests, exit 0) taken before anything else; `node` +
`esbuild` over the real `packages/schema` and `packages/feed` sources; `tsc` 5.7
over the real `mergeOverlay` signature; and
<https://developers.cloudflare.com/d1/platform/limits/> (fetched 2026-08-23).

**No live system was touched** — no Shopify call, no `--remote`, no migration
applied anywhere, not even to a scratch `--persist-to`, because nothing here
needed one. Work marked **[RUN]** was executed against repo source in the session
scratchpad. **[READ]** = read out of the tree · **[DOC]** = vendor docs fetched
today · **[REUSE]** = an earlier probe's, not re-derived.

## Question

C2b-i is the **read path only**: a server-side merged read plus a read-only
catalogue tab. Four things had to be settled: where the merged read lives and
what a projection costs against `mergeOverlay`'s types; what the console can and
cannot do; whether backlog C2b item 1 is real work for this batch; and what the
empty state honestly is.

**Reused rather than re-derived.** The live catalogue's shape — 314 products
(248 ACTIVE / 65 ARCHIVED / 1 UNLISTED), 631 variants, 23 collections, 49 tags,
45 empty `product_type`, 94 titles containing `"`, 89 non-conforming handles,
`seo_title` NULL 314/314 — from `fixtures/catalogue-shape.json` and
`2026-08-22-c2a-write-conflicts.md:186–229`. Which columns a human edits, and why
`tags_json` is dangerous — same probe §5. `put`'s three outcomes, stale-base, the
two-session hole, `''` vs NULL, the three invented fields — `catalogue.md:889–930`
and backlog C2b items 3–7, **all write-path and deliberately not touched here**.
The shell's second-consumer gaps — no sub-routing, no URL state, no
list/table/pagination primitive — `2026-08-19-c1a-admin-shell.md:663–678`. Four
ledgers, three unapplied remotely — `blocked.md:21–23`.

---

## Findings

### 1. `mergeOverlay`'s row type has never been exercised by a real caller

`mergeOverlay(entity, rows: readonly RowOf<E>[], edits)` — `overlay.ts:376–380`,
`RowOf` at `:107–111`, resolving to the full row type. `ProductRow` has **21
required properties** (`packages/schema/src/index.ts:47–86`).

Every existing call site casts the type away: `overlay.test.ts:85` returns
`never` (`as never`), and its calls at `:280`, `:392`, `:544` pass `as never`;
the workers suite reads the port off a **locally re-declared shape** whose `rows`
is `Array<Record<string, unknown>>` (`catalogue-overlay.test.ts:242–246`, and
`drift` at `:261–264`). C2b-i is the **first typed consumer**. Measured with
`tsc --strict` against the real signature **[RUN]**:

```
probe.ts(8,26): error TS2345: Argument of type 'Pick<ProductRow, "id" | "status" |
  "shopify_gid" | "handle" | "title">[]' is not assignable to parameter of type
  'readonly ProductRow[]'. … is missing the following properties from type
  'ProductRow': shopify_legacy_id, vendor, product_type, description_html, and 12 more.
probe.ts(12,26): error TS2345: Argument of type 'Record<string, unknown>[]' is not
  assignable … missing … id, shopify_gid, shopify_legacy_id, handle, and 17 more.
```

The second bites hardest: `db.prepare(…).all<Record<string, unknown>>()` is
exactly how `src/admin/api.ts:449` reads today.

**At run time the merge needs almost nothing.** Four cases against the real
function **[RUN]**:

| rows passed | edits | result |
|---|---|---|
| `[{id:7, title}]`, no `shopify_gid` | none | merges: `[{"id":7,"title":"Imported title"}]` |
| `[{id:7, title}]`, no `shopify_gid` | one, on `title` | **throws** `row 7 has an edit to title, but the row passed in does not carry shopify_gid, so the anchor cannot be checked` (`overlay.ts:288–299`) |
| `[{id:7, shopify_gid, handle}]` | one, on `description_html` (not selected) | merges; **the row gains the column**: `{…,"description_html":"<p>x</p>"}` |
| two rows, one `shopify_gid: null` | one, on the imported row | merges both; the locally born row passes through untouched |

So the run-time floor is **`id` always, `shopify_gid` on any row carrying an
edit** — and you cannot know which rows those are before reading them. The type
is the only thing demanding the other 19 columns.

**What a whole-row read costs.** Measured over the 14 real products in
`packages/feed/src/snapshot.fixture.ts` **[RUN]**, corrected for
`shopify-products.sample.json` truncating `descriptionHtml` to 180 chars while
keeping `_descriptionHtmlLength` (182 … 2,610, mean 1,253):

| read | mean bytes/row | × live count | JSON |
|---|---|---|---|
| `products` whole row | 1,966 (est.) | 314 | **603 KiB** |
| `products` list projection (`id, shopify_gid, handle, title, status, product_type, tags_json, synced_at`) | 312 | 314 | **96 KiB** |
| `variants` whole row | 558 | 631 | 344 KiB |

**6.3×.** D1 documents **no limit on result-set size** — only 2,000,000 bytes per
row/string, 100 bound parameters per query, 100 columns per table, 100 KB per
statement, 30 s per query **[DOC]**. 603 KiB is legal; the cost is UI and parse
time, not platform.

**Three ways out, priced.** This is the collision the task asked not to
hand-wave:

1. **Select whole rows.** No contract change, typechecks today, 603 KiB and
   `description_html` on the wire for a tab that shows a title. Works.
2. **Cast at the seam** (`as unknown as ProductRow[]`). Works at run time — case
   3 above proves it — and discards the only compile-time guard the design has.
   It is also what every existing test does, which is why this has stayed
   invisible.
3. **Widen to `readonly (Partial<RowOf<E>> & { id: number })[]`.** Honest: it is
   what the implementation already accepts, and `overlay.ts:370–374` already
   promises projections are legitimate. But it is a `catalogue.md` change (I-27,
   obligation 11) and therefore the integrator's call, not the builder's.

**There is no `read(entity)` overload.** `read(entity, rowIds)`
(`overlay.ts:772`) requires ids and chunks at `MAX_BOUND_PARAMETERS - 1` = 99
(`:795`), sorting before chunking. 314 ids = **4 sequential D1 round trips** for
the edits alone; 50 = one. Nothing in the port answers "which rows have edits"
without ids.

### 2. Where a read route goes, and what it must look like

One `Hono` instance (`src/admin/api.ts:32`) mounted at `/api/admin`
(`src/index.ts:245`). Conventions, all **[READ]**:

- **Auth is a blanket middleware** (`:56–64`): everything but `/login` and
  `/logout` needs the session cookie and answers `401 {"error":"Unauthorized"}`.
  A route declared after it inherits that and writes no auth code.
- **Error shape is `c.json({ error }, 400 | 500)`** — `:120`, `:146`, `:148`,
  `:151`, `:217`, `:499`. There is **no `app.onError`** in
  `apps/shipping-calc/src` **[RUN, grep]**, so an uncaught throw falls to Hono
  4.13.1's default (`node_modules/hono/dist/hono-base.js:10–17`):
  `console.error(err)` then `c.text("Internal Server Error", 500)`.
- **Reads are `c.env.DB.prepare(…).all<…>()` inline** (`:449`) or via
  `src/config/repo.ts`. Both patterns exist; either is idiomatic.
- **Catalogue tables have no `shop_id`** — `grep -c shop_id
  packages/schema/migrations/0001_catalogue_core.sql` → **0** **[RUN]**. A
  catalogue route needs **no `ensureShop`**, unlike every route above it.
- **Two different "products" will be on screen at once.** `getActiveProducts`
  (`src/config/repo.ts:240–257`) reads the app's `product_tags` — shop-scoped,
  with its own `tags_json` / `status` / `profile_name`. That is what Coverage
  counts. It is *not* `packages/schema`'s `products`. ADR 0006's redundancy,
  now visible in one UI.

**Which file may hold the SQL.** I-27's detector is per-file: `readsCatalogue`
(`catalogue-overlay.test.ts:112–118`) AND NOT `merges` (`:120–122`, which
requires the file to import `mergeOverlay` **and** call it) AND NOT allowlisted
(`:127–136`) ⇒ failure. Ran it over the tree **[RUN]**: 40 files in scope,
exactly one match — `packages/schema/src/overlay.ts`, the one allowlist entry.
Putting `SELECT … FROM products` in `api.ts` while the merge lives in a helper
makes `api.ts` an offender. **SELECT and merge belong in the same file.**

### 3. What can honestly be tested, and what cannot

The catalogue tables are empty everywhere: A3 does not exist and, per
`blocked.md:21–23`, the catalogue, feed and overlay ledgers have **never been
applied remotely**. The suites apply all four themselves, so the read path is
fully buildable and testable — with named limits.

Available, all real: **`buildProbeSnapshot()`**
(`packages/feed/src/snapshot.fixture.ts`), measured **[RUN]** at 14 products, 28
variants, 14 options, 28 option values, 28 variant option values, 50 metafields,
23 product media, 1 variant media; statuses 9 ACTIVE / 4 ARCHIVED / 1 UNLISTED;
tags per product 2…9; `template_suffix` NULL on all 14; longest title 59 chars
(`Eastern Bluestar Plant - Amsonia tabernaemontana  - 2" Plug` — note the double
space and the `"`); `shopify_gid` non-NULL on all 14. Plus **`writeSnapshot` /
`loadFromD1`** (`feed-catalogue-seam.test.ts:364–430`), the existing precedent
for writing that snapshot into real D1 and reading it back, and
**`seedImported()` / `seedLocallyBorn()`** (`catalogue-overlay.test.ts:311–335`).

Gaps, stated rather than papered over:

- **No `collections` rows fixture.** `fixtures/shopify-collections.sample.json`
  has all 23 real collections, but nothing turns them into `CollectionRow`s —
  `buildProbeSnapshot()` has no `collections` key **[RUN]**.
- **Zero fixture rows with `shopify_gid IS NULL`;** the locally born case has one
  hand-written seeder.
- **Nothing about volume is verifiable.** Every number above is 14 rows scaled
  arithmetically to 314. Whether 314 merged rows render acceptably is unknowable
  until the operator applies the catalogue ledger and A3 runs.

### 4. Backlog item 8 is correct, and here is the measurement

- **Scope.** `ALL_TS` = `import.meta.glob("../../../*/src/**/*.ts")` +
  `.../packages/*/src/**/*.ts` (`catalogue-overlay.test.ts:82–94`) minus
  `*.test.ts` (`:96–98`). From `test/workers/` the first resolves to
  **`apps/*/src/**/*.ts`**, so a future `apps/console/src` *is* covered. On disk
  **[RUN]**: 20 non-test `.ts` under `apps/*/src`, 20 under `packages/*/src`
  (40, matching Finding 2's run), and **12 `.tpl` files, 9 of them JavaScript,
  none visible to it.**
- **No tsconfig sees `.tpl` either** **[RUN]** — all five `include` only `.ts`
  (`apps/shipping-calc/tsconfig.json:22`, `packages/ui:18`, core, schema, feed);
  `src/tpl.d.ts:10` declares `*.tpl` an opaque `string`.
- **The `value_json` single-parser rule has the same blind spot** — it runs over
  `SOURCES`, `.ts` only (`catalogue-overlay.test.ts:1498–1515`). A renderer doing
  `JSON.parse(e.value_json)` in a `.tpl` passes the entire suite. That is
  precisely the `applyEdits(rows, edits)` mutant ADR 0036 wrote the rule for.
- **One nuance the backlog's wording misses.** Since C2a, `.tpl` is not
  unchecked: `scripts/typecheck-console.sh:1–30` reads `shell.js.tpl` and
  `src/console/*.tpl` as code and typechecks the join with
  `tsc --allowJs --checkJs --lib es2022,dom` (`:158–162`). A browser-side merge
  would be **typechecked and still invisible to the merge rule**.

### 5. The pattern a catalogue tab follows

Traced end to end **[READ]**. Both data-fetching tabs share one shape:

- **State is a module-level `let`** — `let coverage = null`
  (`parts/coverage.js.tpl:3`), `let logs = []` (`prelude.js.tpl:43`). One scope,
  no import (ADR 0022).
- **Nothing fetches on mount.** Both wait for a button:
  `onclick: async () => { coverage = await api("/coverage"); render(); }`
  (`coverage.js.tpl:16–20`); `logs = await api("/logs?limit=50"); render();`
  (`logs.js.tpl:7`). `render()` (`shell.js.tpl:136–139`) calls
  `onBeforeRender()` then `$("view").replaceChildren(renderers[tab]())`.
- **Empty state is an early return** — `if (!coverage) return section;`
  (`coverage.js.tpl:25`); `"No rate requests logged yet."` (`logs.js.tpl:10–13`).
  Both strings are pinned as invariant-4 markers.
- **Copy Coverage's error handling, not Logs'.** Coverage wraps the call in
  `catch (e) { status($("covMsg"), e.message, false); }` (`:19`), putting the
  message on screen in red. Logs has **no catch** (`logs.js.tpl:7`) — a failed
  refresh is an unhandled rejection and the operator sees nothing.
- **`api()`** (`shell.js.tpl:80–110`) prefixes `mounted.apiBase`, calls
  `showLogin()` and throws on 401, throws `Expected JSON from …` on a non-JSON
  **200**, else throws `body.error || "Request failed (<status>)"`.
- **A new tab costs three entries:** `TABS` (`prelude.js.tpl:1`), `renderers`
  (`mount.js.tpl:6–19`), `CONSOLE_PARTS` (`src/console/index.ts:62–71` — frozen,
  written out, never globbed).

### 6. The stub DOM can test a list tab as-is, with three sharp edges

`test/node/stub-dom.ts` is tag-agnostic: `makeElement` (`:86–127`) gives every
node `append` / `replaceChildren` / `parentNode`, and `replaceChildren` detaches
what it replaces (`:99–104`). A table of N rows is nested nodes; `walk` (`:227`)
and `textOf` (`:216`) read them back. No new primitive is needed. Three edges:

1. **`button(node, label)` throws unless exactly one match** (`:239–247`). Fine
   for one "Load catalogue" button; breaks by design the moment a list grows a
   per-row control.
2. **`getElementById` returns the first match** (`:190–199`, `findById`
   `:173–181`). N rows carrying `id="row"` all resolve to row 1, silently.
3. **The fake API throws on anything it does not know** —
   `` throw new Error(`unstubbed admin call: ${method} ${call.url}`) ``
   (`console-harness.ts:142`) — and `adminApi(state)` is constructed *inside*
   `boot()` (`:197`) with no injection point. A catalogue tab needs **a branch in
   `console-harness.ts` plus a captured payload**, exactly as C1b-ii's adversary
   pass did for `/logs` and `/coverage`. That file's own header (`:56–70`) records
   what inventing those two cost: 55 of `renderCoverage`'s 84 lines never ran, and
   no test had ever rendered a log row.

Also: `setTimeout` is a no-op (`:214`), so `status()`'s three-second self-removal
(`shell.js.tpl:144`) never fires under test — a status line persists where a
browser would clear it.

### 7. Backlog item 1 is a **no-op for C2b-i**, and only for this batch

`console-config.test.ts:418–426` loops the imported list:

```js
for (const part of CONSOLE_PARTS) {
  expect(part.source, `${part.name} reaches around the accessors`).not.toMatch(/\b_config\b/);
}
```

It reads `CONSOLE_PARTS` from `../../src/console/index.js` (`:2`) and iterates.
**A part added to shipping-calc's own list is covered the moment it is added.**
Same for the old-name check at `:373–380`, which maps over `CONSOLE_PARTS` to
build its mutant. So item 1 — and `ui.md:310` — bites **only when a second app
appears with its own `CONSOLE_PARTS`**. If the catalogue tab is a part of
`apps/shipping-calc`, item 1 is already satisfied: say so and skip it rather than
writing ten lines that assert what a loop already asserts.

What a new part does need, split by whether the suite catches the omission:

| obligation | caught if forgotten? |
|---|---|
| `CONSOLE_PARTS` entry | **yes, loudly** — `mount.js.tpl` names `renderX`; boot throws `renderX is not defined` (`console-boot.test.ts`) |
| `TAB_MARKERS` entry (`console-harness.ts:79–86`) | **yes** — `console-boot.test.ts:68` asserts `tabsOf(doc)` equals the marker names exactly |
| re-record `console-bytes.test.ts:80` (`{bytes: 45_949, sha256: 8b2bcb…}`) and ui.md invariant 21 | **yes, by design** — the failure says what to do |
| a renderer marker in **three** hand-maintained lists: `console-characterisation.test.ts:34–41`, `console-document.test.ts:35`, `console-assembly.test.ts:25` | **no.** All three are `for (marker) expect(body).toContain(marker)` with no count assertion. A seventh renderer with no marker is silently uncharacterised |
| `console-config.test.ts:212–235` oninput count (`toHaveLength(11)`) | n/a for a read-only tab — its `owning` list is hard-coded to boxes/services/settings |
| `scripts/typecheck-console.sh` | automatic — it parses `CONSOLE_PARTS` out of `index.ts` (`:63–67`) |

### 8. The two empty states are not distinguishable today, and one is silent

- **A — tables exist, nothing imported.** Route returns `[]`. The contract
  already rules on the wording: *"treat as 'not imported', not 'catalogue is
  empty'; the live store has 314 products"* (`catalogue.md:867`). Nothing
  enforces it.
- **B — catalogue ledger unapplied.** The **live remote state right now**
  (`blocked.md:21–23`). The route's own `SELECT … FROM products` throws
  `D1_ERROR: no such table: products`.
- **C — catalogue applied, overlay not** (three of four; `blocked.md:31` calls it
  the case that bites hardest). `catalogueOverlay(db).read` throws with the full
  remedy from `overlay.ts:1205–1231`.

And the finding. Measured by evaluating the **real** `shell.js.tpl` `api()`
against the two possible 500 shapes **[RUN]**:

```
Hono default (text/plain "Internal Server Error")
  -> operator sees: "Request failed (500)"
/register pattern  (c.json({ error: msg }, 500))
  -> operator sees: "no such table: products — the catalogue migration set has not
                     been applied…"
```

`api()` swallows the JSON-parse failure on a non-ok response and falls back to
`Request failed (${res.status})` (`shell.js.tpl:96–108`). **Without a
`try/catch` returning `c.json({ error }, 500)`, every word of the migration hint
`overlay.ts` and ADR 0034 were careful to write lands in `console.error` and
nowhere the operator will look.** `/register` already does it right
(`src/admin/api.ts:498–500`).

Two asymmetries from `catalogue-overlay.test.ts:1380–1438` **[READ]**: with the
overlay ledger missing, all four methods throw and name the fourth ledger; with
the **catalogue** ledger missing, `read` returns `[]` and `forget` returns `0`
**without throwing** (`:1428–1430`). Deliberate independence — but it means the
overlay half of a read path is not what makes case B loud. Only the route's own
SELECT is.

---

## Contradictions

1. **The backlog says a `.tpl` is seen by nothing; `scripts/typecheck-console.sh`
   sees it.** Item 8's *"they are not `.ts` and no tsconfig in the tree sees
   them"* is true of tsconfigs and of I-27, and false as a general claim since
   C2a. The conclusion holds; the reason is narrower than stated (Finding 4).
2. **`catalogue.md`'s docblock invites projections; the type refuses them.**
   `overlay.ts:370–374` and `catalogue.md:186–187` both say a projection *"is a
   legitimate read"*; `RowOf<E>` makes one a compile error, measured
   (Finding 1). The prose describes the run-time behaviour correctly and the type
   does not.
3. **Obligation 11 has never been met by anything the compiler checked.**
   `catalogue.md:809`'s "read through `mergeOverlay`" is already recorded as
   *vacuous* for `packages/feed`; what this probe adds is that both suites which
   do call it cast the type away (`overlay.test.ts:85` `as never`;
   `catalogue-overlay.test.ts:242–246` `Record<string, unknown>`).
4. **Nothing else.** No case was found where this repo's assumptions about the
   console, the admin API or the overlay are wrong: invariant 9's parts check,
   the detector's scope, the `.tpl` exclusion and the missing-table throws all
   behave exactly as `catalogue.md` and `ui.md` describe. This section is short
   because C2a and C1b-ii were thorough, not because I stopped looking.

## Fixtures

**No new fixture file was written, and that is an answer rather than an
omission.** A read-path fixture would have to be either a captured route answer —
there is no route, and every database this repo can reach has the tables empty —
or catalogue rows, which already exist from reality and must not be retyped
(standing rule 2). What C2b-i should build against:

| path | shape it preserves |
|---|---|
| `packages/feed/src/snapshot.fixture.ts` → `buildProbeSnapshot()` | 14 real products / 28 variants as row types: 3 statuses including `UNLISTED`, a title with an embedded `"` and a double space, tag counts 2…9, `template_suffix` NULL throughout, real generated-column inputs |
| `docs/probes/fixtures/shopify-products.sample.json` | the 15 named edge cases and `_descriptionHtmlLength` (182…2,610) — the only honest source for payload size, since `descriptionHtml` itself is truncated to 180 |
| `docs/probes/fixtures/catalogue-shape.json` | the population the 14 rows are a sample *of*: 314 / 631 / 23, 45 empty `product_type`, 89 non-conforming handles, `seo_title` NULL 314/314 |
| `docs/probes/fixtures/shopify-collections.sample.json` | all 23 collections, 20 smart — **not yet translated to `CollectionRow`**; that translation is C2b-i's to write if it ships a collections view |
| `docs/probes/fixtures/console-admin-answers.2026-08-22.json` | the precedent for a *route-answer* fixture: captured through `SELF` in the workers pool, with `route` / `capturedAfter` / `wasStubbedAs` / `body` |
| `catalogue-overlay.test.ts:311–335` | `seedImported` / `seedLocallyBorn` — this store's real handle, GID, title and `shopify_updated_at`, including the second 21 other live products share |

## Risks for the builder

1. **The projection trap has a delayed fuse.** A route selecting `id, title` and
   casting passes every test while the overlay is empty, then throws
   `does not carry shopify_gid` the first time an operator edits a row on that
   page — in C2b-ii, a batch that did not cause it. **Select `shopify_gid` in
   every catalogue read, unconditionally, even where it is never displayed.**
2. **Keep the SELECT and the `mergeOverlay` call in one file.** The detector is
   per-file and `api.ts` passes it today (Finding 2). Splitting the read turns a
   green suite red for a reason that reads like a false positive — or tempts
   someone into the allowlist.
3. **Wrap the handler in `try/catch → c.json({ error }, 500)`,** or the migration
   remedy is invisible and the operator sees `Request failed (500)` for a
   one-line fix (Finding 8).
4. **Do not merge in the browser.** It would typecheck, pass every test including
   the `value_json` one, and skip the anchor check (Finding 4).
5. **Say "not imported", not "no products".** With the tables empty, that *is*
   day one; a bare "0 products" is indistinguishable from an emptied catalogue.
6. **Label the two "products".** Coverage counts `product_tags`; a catalogue tab
   counts `products`. They will disagree, legitimately.
7. **Add the renderer marker to all three served-document lists by hand** —
   none of them fails when you forget (Finding 7).
8. **Do not add hash routing, pagination or a table primitive on speculation**
   (`2026-08-19-c1a-admin-shell.md:663–678`). If paging is wanted anyway, note
   `overlay.read` chunks at 99 ids: a 50-row page is one D1 round trip, the whole
   catalogue is four.
9. **Nothing in this batch may write.** `put`, `forget` and row creation are
   C2b-ii; the `shopify_gid = ''` `CHECK` decision rides with the batch that can
   create a row.

## Could not establish

- **Whether a merged read of the real catalogue behaves.** Volume, merge cost and
  render time are all 14 rows scaled to 314. Blocked on the operator's apply and
  on A3.
- **Whether 603 KiB (or 96 KiB) is acceptable in the console.** No performance
  measurement attempted; the stub DOM is not a browser and says nothing about
  render time (`stub-dom.ts:20–26`).
- **What a real `catalogue_overlay` row looks like.** The table ships empty and
  has never been applied remotely; every overlay row this repo has seen was
  written by a test.
- **Whether `collections` merges cleanly at the D1 seam.** The entity is accepted
  and the DDL has the same handle/GID pair, but no fixture, seeder or test in the
  repo merges a collection row against real data.
