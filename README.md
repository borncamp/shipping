# Shipping Calculator

A Shopify carrier-service app that quotes UPS rates at checkout, packing the cart
into your real boxes first. Replaces Advanced Shipping Rules.

Runs on Cloudflare Workers + D1. Scale-to-zero, no cold start, free tier.

## How packing works

Each box carries a list of **permitted combinations**:

```
BIG BOX  95 x 6 x 6            SMALL BOX  30 x 8 x 8
  2 x BigTree                    2 x SmallTree
  3 x SmallTree
  1 x BigTree + 1 x SmallTree
```

Rows are **maximal**, and any subset of a row is automatically allowed — so you
never enumerate partial fills. The flip side: a mix is only legal if some row
actually contains it. Listing `3 x SmallTree` and `1 x BigTree + 1 x SmallTree`
does **not** permit `1 x BigTree + 2 x SmallTree`.

Given a cart, the packer enumerates every valid way to cover it and picks the
lowest-cost one, so leftovers spill into a *smaller* box rather than another big
one:

| Cart | Result |
|---|---|
| 1 BigTree + 1 SmallTree | 1 big box |
| 2 BigTree + 1 SmallTree | 1 big box + 1 small box |
| 4 SmallTree | 2 small boxes |

Cost is proxied by `max(actual weight, dimensional weight)` plus a per-box
penalty, because that is what UPS bills. Override it per box with a cost hint
when the proxy ranks your boxes badly.

## Pricing

You buy labels through Shopify Shipping, and there is no public API to quote what
Shopify will charge. So, like ASR, this app takes **UPS published rates** and
applies a per-service adjustment to approximate your real label cost:

```
price = UPS_total x (1 + percentAdjust) + flatAdjust   (floored at minPrice)
      + handlingFee
```

Tune `percentAdjust` on the **Services** tab. The **Test Rate** tab shows the UPS
base price next to the final price and the delta, which is how you calibrate.

## Setup

**Full step-by-step, including go-live and troubleshooting: [docs/SETUP.md](docs/SETUP.md).**
The short version:

1. **UPS** — create a free app at <https://developer.ups.com/apps> with the
   **Rating** API added. No UPS account number is needed for published rates.
2. **Cloudflare** — `npx wrangler login` (free tier is fine).
3. **Shopify** — create an app in the **Dev Dashboard**, in the same organization
   as your store, with scopes `write_shipping` and `read_products`. Leave
   "Embed app in Shopify admin" **unchecked**. Install it, then copy the client
   id and client secret.
4. Copy `.env.example` to `.env` and fill it in.

```bash
./deploy.sh setup       # run FIRST: create D1, migrate, push secrets, deploy
./deploy.sh register    # register the carrier service + webhooks with Shopify
./deploy.sh status      # what's done, what isn't
```

Then open `https://<your-worker>.workers.dev/admin/` and configure your boxes.

**Carrier-calculated shipping must be active on the store's plan** (Advanced/Plus,
or Grow with annual billing). If it isn't, `carrierServiceCreate` fails and
`register` says so explicitly.

**As of API 2026-10 a new carrier service is not auto-added to your shipping
profile.** `register` attaches it and verifies; if that fails it prints the exact
admin path to do it by hand. Rates silently never appear at checkout otherwise —
check this first if nothing shows up.

## Commands

```bash
./deploy.sh status      # what's done, what isn't
./deploy.sh             # routine deploy (migrations + worker)
./deploy.sh secrets     # re-push secrets after rotating a key
./deploy.sh migrate     # apply pending migrations
./deploy.sh dev         # run locally against a local D1
./deploy.sh logs        # tail production logs

npm test                # all 243 tests
npm run test:unit       # pure logic only, ~1s
npm run test:workers    # D1-backed integration, runs in workerd
npm run typecheck
```

See [docs/TESTING.md](docs/TESTING.md) for how the suites are split and the
conventions worth keeping.

## Layout

```
src/packing/    pure packing engine — no I/O, fully unit-tested
src/ups/        OAuth, Rating API request building and response parsing
src/shopify/    admin GraphQL client, tag cache, webhooks, registration
src/carrier/    the quote pipeline (packing -> UPS -> pricing -> fallback)
src/admin/      session auth and the config JSON API
public/         the admin UI, a single self-contained HTML file
```

## Notes

- **Shopify caches identical rate requests for 15 minutes.** When testing at real
  checkout, vary the cart or destination or you will be reading a stale answer.
- If UPS times out or errors, the app returns a flat per-box estimate so checkout
  never dead-ends. Set `fallbackMode` to `none` to fall through to your static
  Shopify rates instead. Either way it is recorded in the rate log.
- Tags come from a local cache kept fresh by `products/*` webhooks, with a live
  Admin API lookup on cache miss.
- Everything in D1 is keyed by shop, so supporting more than one store later means
  adding the authorization code grant in `src/shopify/auth.ts` plus session
  storage — not a data migration.
- Admin API tokens come from the **client credentials grant** and last 24 hours;
  the app mints and caches them itself. Legacy custom apps with a permanent
  `shpat_` token were discontinued on 1 Jan 2026.
