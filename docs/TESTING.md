# Testing

```bash
npm test              # everything (303 tests)
npm run test:unit     # pure logic only, ~1s
npm run test:workers  # D1-backed, runs in workerd
npm run test:watch
npm run typecheck
```

This is a seasonal business: demand arrives in a burst and there is no room to
debug in January. The suite is sized for that — every module that can fail in a
way a customer would notice has tests, and the packing engine additionally has
randomised invariant checks.

## Layout

| Suite | Where | Files |
|---|---|---|
| `unit` | plain node | `src/**/*.test.ts` |
| `workers` | workerd + real D1 | `test/workers/*.test.ts` |

```
src/packing/pack.test.ts          worked examples and edge cases
src/packing/invariants.test.ts    randomised property checks
src/packing/performance.test.ts   latency ceilings
src/ups/rating.test.ts            request building, response parsing
src/ups/hosts.test.ts             CIE vs production selection
src/carrier/pricing.test.ts       the calibration formula, incl. zone tiers
src/carrier/tiers.test.ts         state -> tier lookup and tier validation
src/carrier/rules.test.ts         the rules engine: actions, conditions, ordering, seasons
src/mcp/rpc.test.ts               JSON-RPC: versions, notifications, tool errors
src/mcp/auth.test.ts              header token parsing, and closed-by-default
src/admin/auth.test.ts            session signing, expiry, cookies
src/shopify/admin.test.ts         GraphQL client error handling
src/shopify/webhooks.test.ts      HMAC verification
src/shopify/tags.test.ts          tag matching and precedence
src/carrier/test-mode.test.ts     the Test-mode keyword canary

test/workers/register.test.ts     install flow — carrier service, profile, webhooks, backfill
test/workers/routes.test.ts       every HTTP route, including auth failures and latency
test/workers/quote.test.ts        packing -> UPS -> pricing -> fallback, incl. timeouts
test/workers/oauth.test.ts        token caching, expiry margin, failure handling
test/workers/repo.test.ts         config round-trips
test/workers/tags.test.ts         tag cache and live-lookup fallback
test/workers/cache.test.ts        TTL cache
test/workers/coverage.test.ts     coverage report + shipping-tag vocabulary
test/workers/pricing-tiers.test.ts zone tiers end to end, incl. the 0006 upgrade
test/workers/rate-presentation.test.ts what checkout shows: wording, and no delivery dates
test/workers/mcp-auth.test.ts     every refusal is a 404, and no secret in a URL
test/workers/mcp-quote.test.ts    quote == the carrier callback, for one request
test/workers/pricing-snapshot.test.ts what the app charged BEFORE the rules engine
test/workers/pricing-rules.test.ts rules end to end: box fee, seasons, priority, admin API
test/workers/migrations.test.ts   migration files survive the harness splitter
test/workers/shopify-auth.test.ts client credentials grant, token caching
test/workers/helpers.ts           schema reset, seeding, payload builders
test/workers/fetch-stub.ts        per-test control of outbound HTTP
```

`src/index.ts` and `src/admin/api.ts` are covered through `routes.test.ts` via
`SELF.fetch` rather than by direct import.

## What the tests are actually protecting

**Packing correctness.** The example tests pin the behaviour we designed for:
`2 big_tree + 1 small_tree` must come out as one big **plus one small**, not two
bigs. On top of that, `invariants.test.ts` runs ~1,000 randomised box tables and
carts through nine properties that must hold for every input — conservation (no
unit lost or duplicated), legality (contents are a subset of some permitted
combination), weight caps, no empty boxes, billable weight never below actual,
cost accounting, determinism, exact-search-never-loses-to-greedy, and
monotonicity (adding an item never reduces the box count).

**The install flow.** `register.ts` runs once and decides whether rates appear at
checkout at all. Tests cover the fresh install, idempotent re-runs, a moved
worker URL, the plan gate, a failed profile attach falling back to manual
instructions, partial failures that must not abort the rest, and tag-backfill
paging.

**The money.** Pricing tests pin the calibration formula in the exact order it is
applied (percent → flat → floor → handling). Getting that order wrong is silent
and shows up only as slightly wrong prices. `pricing.test.ts` also pins the six
reference shipments the zone tiers were signed off against, with the real UPS
published rates quoted in December 2026, so a change to the formula cannot
quietly move a price someone has already agreed to.

**What the customer reads.** The rate must carry no delivery estimate, by any
route: orders ship in a window months out, so a transit time reads as a promise.
Tests assert on the response body Shopify actually receives, and one serialises
each rate and greps it for transit wording, so a future field cannot reintroduce
an estimate by a path nobody thought to assert on.

**The snapshot comes first.** `pricing-snapshot.test.ts` was written against the
old hard-coded settings and committed before any of them were touched, so it is a
record rather than a restatement of whatever the new engine does. Literal cents,
never derived: a snapshot sharing a helper with the implementation would move
when the implementation moved, which is the one thing it must not do. The rules
engine has to reproduce all eleven with the per-box fee disabled.

**Absences are asserted, not just prices.** A rule-priced box must not reach UPS,
so the tests check for zero rating calls and zero UPS token fetches; a blocked
destination must cost no round trip either. Those are the failures that would
otherwise show up only as a bill.

**Boundaries get pinned on both sides.** The $49 free-shipping threshold is
tested at exactly the threshold and one cent below, since ">= free" versus
"> free" is a one-character difference nobody notices until a customer does.
Season windows are tested on both endpoints and in both directions, including
the wrap-around case.

**The migration files themselves are tested.** `applySchema` splits on ";" and
strips from "--", both without regard for string literals, so a migration can be
valid SQL and still be mis-applied by the harness. That bit twice, each time as a
SQLITE_ERROR across dozens of unrelated tests. `migrations.test.ts` now splits
exactly as the harness does and asserts the quotes still balance.

**The failure modes.** UPS timing out, UPS erroring, OAuth failing, the tag
lookup failing, the rate log write failing — each has a test asserting the
customer still gets a usable answer.

**The security surface.** Wrong password, forged session cookie, expired session,
unknown callback token, bad webhook HMAC, malformed bodies.

**Rate visibility.** Disabled returns nothing even for the test keyword — a kill
switch you can accidentally bypass is not a kill switch. Test mode returns nothing
for an ordinary shopper and, importantly, spends no UPS call on them.

**Coverage honesty.** The report resolves products with the same `matchTag` and
`tagPrecedence` the live rate path uses, and a test asserts a legacy `bigtree` tag
does **not** satisfy a `big_tree` rule. That is the entire premise of the
snake_case migration, and it would be easy to "helpfully" break later by adding
fuzzy matching.

## A bug these tests caught

The randomised invariant suite found a real optimality bug the example tests
missed. `enumerateSubsets` used to discard any box fill that another feasible
fill dominated, on the reasoning that under-filling a box is never worthwhile —
leftovers just need another box anyway.

That reasoning is wrong. Given loadouts `{big_tree:2, small_tree:3}` and
`{big_tree:1, plug:2}`, the only home for a plug also takes a big_tree. Forcing
that box to fill maximally stranded big_trees that belonged in the small_tree
box, and the "exact" search returned a packing **more expensive than
plain greedy**. Filling a box to its limit can consume an item that is worth more
somewhere else, so every under-fill has to stay on the table and the cost search
decides.

The fix also surfaced a second issue: with equal costs nothing preferred fewer
boxes, so the search now breaks ties on box count.

Both are exactly the kind of defect that would have quietly overcharged customers
all season without ever throwing an error.

## Conventions worth keeping

**The schema under test is the real migrations.** `helpers.ts` globs
`migrations/*.sql` and applies them in order, so schema drift breaks tests instead
of hiding behind a stale fixture, and a new migration is picked up automatically.
An explicit list would rot the moment someone forgot to add to it — which nearly
happened when migration 0002 was added.

**Each workers test file gets isolated storage**, and `resetDatabase()` runs in
`beforeEach`.

**Outbound fetch is stubbed per test, not globally.** `installFetchStub()` swaps
`globalThis.fetch` and records every call, and it routes UPS OAuth, UPS Rating,
and Shopify GraphQL by operation name. We deliberately do *not* use undici's
`fetchMock`: that agent is module-global, so a `.persist()`ed interceptor from
one test silently answers requests in the next. That bit us during development —
seven tests passed for the wrong reason because an earlier interceptor was still
replying, including tests that were supposed to be exercising the UPS fallback.

**The timeout tests use a real `AbortSignal`.** The stub honours the signal and
rejects with a genuine `AbortError` rather than faking the error shape, so the
abort wiring is actually exercised.

**Clear the cache memo when resetting the database.** `cacheGet` keeps an
in-isolate memo that outlives a database reset, which would otherwise mask cache
misses. Workers tests call `clearCacheMemo()` alongside `resetDatabase()`.

**Randomised tests are seeded.** `invariants.test.ts` uses a mulberry32 PRNG and
prints the seed in every assertion message, so a failure is reproducible rather
than a one-off mystery.

## Adding tests

Pure logic goes in `src/` next to the code. Anything touching D1, bindings, or
HTTP goes in `test/workers/`. If a new test needs outbound HTTP, extend
`fetch-stub.ts` rather than reaching for a global mock. If you change the packing
engine, the invariant suite is the safety net — do not weaken a property to make
a change pass without understanding why it now fails.
