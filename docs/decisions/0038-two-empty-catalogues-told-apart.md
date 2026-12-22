# 0038 — Two empty catalogues, told apart

Date: 2026-08-23
Status: accepted
Batch: C2b-i (integrator pass 1, before the build)
Supports: [docs/contracts/catalogue.md](../contracts/catalogue.md) (I-29,
obligation 13), [docs/contracts/ui.md](../contracts/ui.md) ("The Catalogue tab")
Follows: [ADR 0034](0034-a-fourth-migration-ledger.md) (four ledgers, and the
remedy text), [ADR 0021](0021-admin-shell-assembled-by-the-worker.md) (never a 200
with a blank page)
Over: [probe 2026-08-23](../probes/2026-08-23-c2b-i-read-path.md), Finding 8

## Context

A catalogue tab has two empty states, they look identical, and the dangerous one
is currently silent.

**A — the tables exist and nothing has been imported.** Normal. A3 does not
exist; obligation 4 has always said to read this as *"not imported"*, never *"no
products"*. The live store has 314 products.

**B — the catalogue ledger has not been applied.** This is the **live remote
state right now** (`blocked.md:21–23`: three of the four ledgers have never been
applied remotely). A `SELECT … FROM products` throws
`D1_ERROR: no such table: products`.

Two measurements make B worse than it looks:

1. **There is no `app.onError` in `apps/shipping-calc/src`.** An uncaught throw
   falls to Hono 4.13.1's default: `console.error(err)` then
   `c.text("Internal Server Error", 500)`. The shell's `api()` tries to parse a
   failing response as JSON, swallows the failure and throws
   `` `Request failed (${res.status})` ``. Measured against the real
   `shell.js.tpl` (probe Finding 8): the operator sees **`Request failed (500)`**
   — while the remedy `overlay.ts` and ADR 0034 were careful to write lands in
   `console.error`, where nobody is looking. `POST /register` already does the
   right thing at `src/admin/api.ts:498–500`.
2. **The overlay's loud-failure defence does not cover this case.** With the
   *overlay* ledger missing every `catalogueOverlay` method throws. With the
   *catalogue* ledger missing, `read` returns `[]` and `forget` returns `0`
   without throwing (`catalogue-overlay.test.ts:1428–1430`) — deliberate
   independence in both directions, and it means **the route's own SELECT is the
   only thing that can make B loud.**

## Decision

**1. A catalogue read route answers JSON on every path.** The handler wraps its
read in `try/catch` and returns `c.json({ error: message }, 500)`. No route in
this batch may reach Hono's default error handler.

**2. The remedy has one owner.** `packages/schema` exports its existing
`withMigrationHint(error: unknown): unknown` — the function that turns
`no such table: products` into *"the catalogue migration set has not been
applied to this database. It is the SECOND of four ledgers: npx wrangler d1
migrations apply … -c packages/schema/wrangler.jsonc"*. The app calls it and
never writes its own copy. Two spellings of one fix drift; the one in the app
would be the stale one, because the ledger count lives in `packages/schema`.

**3. The states are distinguishable in the answer, not in a log.**

| state | HTTP | body | on screen |
|---|---|---|---|
| A — nothing imported | 200 | `{"products":[]}` | "Nothing imported yet…", naming the importer. Never "no products" |
| B — catalogue ledger missing | 500 | `{"error":"no such table: products — … SECOND of four ledgers … wrangler.jsonc"}` | the remedy, in red, via the tab's own `catch` |
| C — overlay ledger missing | 500 | `{"error":"no such table: catalogue_overlay — … FOURTH, independent ledger … wrangler.overlay.jsonc"}` | same, naming the other config |

C comes free — `catalogueOverlay.read` already throws it — but only because of
decision 1. Without the `try/catch` all three of B and C collapse into
`Request failed (500)`.

**4. The tab copies Coverage's error handling, not Logs'.** Coverage wraps its
load in `catch (e) { status($("covMsg"), e.message, false); }` and the message
lands on screen in red. Logs has no `catch` at all: a failed refresh is an
unhandled rejection and the operator sees nothing (probe Finding 5). B and C are
exactly the failures the operator can fix in one command, so the message has to
reach the screen intact.

## Rejected

- **An app-wide `app.onError`.** Four lines, covers every route, and would make
  `Request failed (500)` impossible anywhere. Rejected *here* only because it
  changes the answer of eleven routes this batch is not testing, and a contract
  change is a batch of its own. Recorded in `docs/backlog.md` — it is the
  general fix, and the per-route `try/catch` is the scoped one.
- **Creating the table at run time, or catching `no such table` and answering
  `{"products":[]}`.** That is state B pretending to be state A: the operator
  would read "nothing imported yet" on a database where an import would fail,
  and ADR 0033 refuses the same degradation for the overlay.
- **A `migrationsApplied` boolean in the 200 body**, checked with a
  `sqlite_master` probe before the read. A second query, on every request, to
  answer something the first query answers by failing.

## Consequences

- The route is the loud one; the merge is not. A missing *catalogue* ledger is
  invisible to `catalogueOverlay`, so anything that reads the catalogue and
  wants to be loud must run its own SELECT and let the throw out.
- The empty-state wording is now a pinned string in the served document
  (ui.md invariant 38), not a convention. Obligation 4 has existed since A2a and
  nothing enforced it.
- Neither state can be checked against a real database until the operator
  applies the ledgers and A3 runs. Both are testable today, in workerd, by
  applying the ledgers the suite already applies and dropping the ones it does
  not — which is exactly what state B is.
