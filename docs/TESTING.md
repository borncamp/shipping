# Testing

```bash
npm test              # everything (166 tests)
npm run test:unit     # pure logic only, ~50ms
npm run test:workers  # D1-backed, runs in workerd
npm run test:watch
npm run typecheck
```

Two suites, split by what they need:

| Suite | Where | Covers |
|---|---|---|
| `unit` | plain node | packing engine, UPS request/response mapping, pricing, session auth, webhook HMAC, tag matching |
| `workers` | workerd + real D1 | repository, TTL cache, tag cache, quote pipeline, every HTTP route |

## Layout

```
src/**/*.test.ts        unit — colocated with the code they cover
test/workers/*.test.ts  integration
test/workers/helpers.ts schema reset, seeding, payload builders
test/workers/fetch-stub.ts  per-test control of outbound fetch
```

## Conventions worth keeping

**The schema under test is the real migration.** `helpers.ts` imports
`migrations/0001_init.sql` directly, so schema drift breaks tests instead of
hiding behind a stale fixture. Add a migration, and every workers test runs
against it automatically.

**Each workers test file gets isolated storage**, and `resetDatabase()` runs in
`beforeEach`, so rows never leak between cases.

**Outbound fetch is stubbed per test, not globally.** `installFetchStub()` swaps
`globalThis.fetch` and records every call. We deliberately do *not* use undici's
`fetchMock`: that agent is module-global, so a `.persist()`ed interceptor from
one test silently answers requests in the next. That bit us during development —
seven tests passed for the wrong reason because an earlier interceptor was still
replying.

**Clear the cache memo when resetting the database.** `cacheGet` keeps an
in-isolate memo that outlives a database reset, which would otherwise mask cache
misses. Workers tests call `clearCacheMemo()` alongside `resetDatabase()`.

## What the tests actually pin down

The packing engine is the part worth protecting, and its tests encode the
behaviour that motivated the design:

- `1 BigTree + 1 SmallTree` → one big box
- `2 BigTree + 1 SmallTree` → one big **plus one small** — the case a first-fit
  packer gets wrong by reaching for a second big box
- `4 SmallTree` → two small boxes when that beats big + small
- subset closure permits partial fills; unlisted mixes stay illegal
- weight caps force under-filling
- the greedy fallback still accounts for every unit

Pricing tests pin the calibration formula (percent → flat → floor → handling) in
the order it is applied, since getting that order wrong is silent and only shows
up as slightly wrong money.

Route tests cover the security surface directly: wrong password, forged session
cookie, unknown callback token, bad webhook HMAC, and malformed bodies.

## Adding tests

Pure logic goes in `src/` next to the code. Anything touching D1, bindings, or
HTTP goes in `test/workers/`. If a new test needs outbound HTTP, extend
`fetch-stub.ts` rather than reaching for a global mock.
