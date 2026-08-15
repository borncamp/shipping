# Backlog

Ordered. `/batch` takes the top item whose `needs:` are all satisfied. Items are
never reordered for novelty — if everything is blocked, that is information.

`needs:` lists credentials, decisions, or prior batches. Anything needing a human
also appears in [blocked.md](blocked.md).

---

## Tier A — substrate and canonical model

### A1. Extract `packages/core`
**needs:** nothing
Pull the reusable substrate out of `apps/shipping-calc`: Shopify admin client and
client-credentials auth (`src/shopify/auth.ts`, `admin.ts`), webhook HMAC
verification, the TTL cache, admin session auth, and the test harness
(`fetch-stub.ts`, migration-globbing `helpers.ts`). Refactor the shipping app onto
it.

**This is the go/no-go for the whole plan.** If core comes out clean and all 303
shipping tests still pass, the reuse claim is real. If it comes out tangled, stop
and reconsider — the components are less alike than they look.

### A2. Canonical schema
**needs:** A1
Product, variant, option, collection, order, line item, fulfillment, inventory
level, location, customer. Shopify's ontology, our storage. Migrations plus the
types the domain cores will use. No adapters yet.

### A3. Shopify importer
**needs:** A2 (Shopify credentials already exist)
One-time bulk import into the canonical schema. Re-runnable and idempotent — it
will be run many times during development. Ends with the real catalogue in our own
database, which is what makes Tier B useful.

---

## Tier B — read-side components

### B1. Product feed core
**needs:** A2
Build and diff feed items from a canonical catalogue snapshot. Pure — no Google,
no Shopify. Reconciliation logic (what changed since last sync) lives here.

### B2. Google Merchant adapter
**needs:** B1, Google Merchant Center account + API credentials → **blocked**
Thin adapter plus a Cron Trigger. Stub the port and fake it for tests until the
credentials exist.

### B3. Label selection core
**needs:** A2
Given an order and its packing decision, decide packages, service and addresses.
Reads the packing the shipping calculator already writes to `rate_log` — the first
real cross-component contract, so the integrator matters here.

### B4. Pirate Ship / Shippo adapter
**needs:** B3, carrier account → **blocked**

---

## Tier C — write-side

### C1. Admin console shell (`packages/ui`)
**needs:** A1
Extract the tab shell, tables and forms from the shipping admin UI. Single
self-contained HTML, no build step — that decision has held up well.

### C2. Catalog editing · C3. Orders · C4. Inventory
**needs:** A2, C1

---

## Tier D — storefront and checkout

Nothing here starts until B and C have run a full season. **No Tier D work
during Jan–May.**

### D1. Storefront rendering · D2. Cart · D3. Checkout + Stripe · D4. Tax · D5. Cutover
**needs:** Tier C complete, Stripe account (start verification early — it takes
days), a deliberate decision to proceed

---

## Cross-cutting

### X1. Doc checks
**needs:** A1
Runnable examples executed in CI; reference linter (every path, env var, flag and
endpoint named in docs must exist); doc coverage. Wire into the pre-commit hook.

### X2. Component manifest + control tower
**needs:** three or four components existing
Manifest per component generates the architecture diagram, `llms.txt` and a
control-tower page. Manifests get written from A1 onward; the portal comes later.

### X3. Support-by-LLM experiment
**needs:** nothing
Take the questions this build already generated — "no rates at checkout", UPS
`250002`, `app_not_installed`, `Invalid uuid` — and test whether a model answers
them correctly from the docs alone. One afternoon. It de-risks a load-bearing
assumption while it is still cheap to change course.

---

## Found along the way

Real problems found outside the current batch land here rather than in its diff.

- Shipping calc: 248 active products still uncovered; retagging to `big_tree` etc.
  is pending on the operator, not on code.
- `apps/shipping-calc` is pinned to `wrangler@4.72.0` and
  `@cloudflare/vitest-pool-workers@0.12.21`, which must move together. Revisit when
  the pool supports Vitest 4 without the `SELF` → `exports` rewrite.
