# Shipping Calculator

A Shopify carrier-service app that quotes UPS rates at checkout, packing the cart
into your real boxes first. Replaces Advanced Shipping Rules.

Runs on Cloudflare Workers + D1. Scale-to-zero, no cold start, free tier.

## How packing works

Products are classified by **Shopify tag** (`big_tree`, `small_tree`, `big_shrub`,
`small_shrub`, `plug` by default). Each box carries a list of **permitted
combinations**:

```
BIG BOX  95 x 6 x 6            SMALL BOX  30 x 8 x 8
  2 x big_tree                   2 x small_tree
  3 x small_tree
  1 x big_tree + 1 x small_tree
```

Rows are **maximal**, and any subset of a row is automatically allowed — so you
never enumerate partial fills. The flip side: a mix is only legal if some row
actually contains it. Listing `3 x small_tree` and `1 x big_tree + 1 x small_tree`
does **not** permit `1 x big_tree + 2 x small_tree`.

Given a cart, the packer enumerates every valid way to cover it and picks the
lowest-cost one, so leftovers spill into a *smaller* box rather than another big
one:

| Cart | Result |
|---|---|
| 1 big_tree + 1 small_tree | 1 big box |
| 2 big_tree + 1 small_tree | 1 big box + 1 small box |
| 4 small_tree | 2 small boxes |

Cost is proxied by `max(actual weight, dimensional weight)` plus a per-box
penalty, because that is what UPS bills. Override it per box with a cost hint
when the proxy ranks your boxes badly.

### Why tags rather than shipping profiles

Shopify splits a cart by delivery profile and **sums the charges**, sending one
rate request per profile. Items in different profiles therefore get separate
charges and can never share a box. Profiles are a *routing* mechanism — which
calculator is asked, where charges split — so they can't express "shrub vs tree"
*within* one request. Tags do that. Both layers are load-bearing; this is the same
reason ASR kept its own product groups on top of Shopify's profiles.

### Rate visibility

A three-state control on the Settings tab decides who sees our rates:

| Mode | Effect |
|---|---|
| **Disabled** | Return nothing. Shopify falls back to your store's rates — a one-click kill switch, no redeploy |
| **Test** | Return rates only when a keyword appears in the destination address, so you can test on a live store invisibly |
| **Live** | Return rates to everyone |

### Coverage

Tag-based classification fails silently: an untagged product doesn't error, it
quietly takes the unmatched-tag path and ships in the wrong box. The **Coverage**
tab lists every active product matching no rule, grouped by delivery profile, with
a per-tag census. Run it after any retagging.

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

### Zone pricing tiers

One adjustment per service cannot fit the whole country: the gap between the UPS
published rate and what Shopify Shipping bills widens with distance, so a figure
calibrated on a cross-country shipment undercharges on a local one.

**Pricing tiers** on the **Settings** tab split destinations into bands by state.
A tier supplies `percentAdjust` and `flatAdjust` for every destination in its
states, in place of the service's own:

| Tier | Charges | States |
|---|---|---|
| Near | 56% of the UPS rate | NY PA OH NJ DE MD DC CT MA VA WV MI |
| Mid  | 51% | VT NH ME RI NC SC KY IN TN IL WI |
| Far  | 48% | AL AZ AR CA CO FL GA ID IA KS LA MN MS MO MT NE NV NM ND OK OR SD TX UT WA WY |

`minPrice` and the handling fee are unaffected — a tier changes the slope of the
price and nothing else. A state in no tier (AK, HI, and anything outside the US)
falls back to the **Services** tab figure. A state can belong to at most one
tier, which the schema enforces as well as the editor.

Which tier priced a quote is recorded on every row of the rate log and shown on
the **Test Rate** screen, so calibration stays per tier.

### What the shopper reads

The rate carries **no delivery estimate**. Orders are taken now and ship in a
fixed window, so UPS transit time answers a question nobody asked and reads as a
promise. Concretely:

- `service_name` comes from `service_config.display_name`, which carries the ship
  window, e.g. `First Full Week Of April - UPS`.
- `description` comes from **Settings → line shown under the rate**, default
  `Tracking number provided`. Change it per season without a deploy.
- `min_delivery_date` / `max_delivery_date` are **never sent**. Shopify renders
  its own "N business days" line from those two fields, so sending them would
  contradict the ship window.

UPS's estimate is still parsed, kept in the rate log, and shown on the **Test
Rate** screen — it just never reaches the customer.

The fallback rate (UPS unreachable) uses the same wording so a rating failure is
invisible to the shopper. Its name is the constant `FALLBACK_SERVICE_NAME` in
[src/carrier/quote.ts](src/carrier/quote.ts); keep it in step with
`display_name` when the ship window changes.

### Plugs

Plugs do not go through the box packer or UPS at all. They are light seedlings in
trays, so a published rate for a box they don't really travel in was a poor proxy
for what shipping them costs. Instead:

```
plug subtotal  = sum(unit price x quantity) for plug-tagged lines only
plug charge    = subtotal < plugFreeThresholdCents ? plugFlatRateCents : 0
```

Defaults are $14.00 flat, free at $49.00. **Only plug lines count toward the
threshold** — $200 of trees alongside $30 of plugs still pays the flat rate,
because the threshold is about plug volume, not order value.

No pricing tier, `percentAdjust`, `flatAdjust`, `minPrice` or handling fee
touches the plug charge; there is no published rate for them to adjust. On a
mixed cart the charge is added to the finished woody price, after all of that
has been applied.

What checkout shows:

| Cart | Rate |
|---|---|
| Plugs only | `plugDisplayName`, price = plug charge (including $0) |
| Woody only | unchanged — `service_config.display_name`, UPS-derived |
| Mixed | `mixedDisplayName`, price = woody price + plug charge |

If UPS fails, the woody half falls back to the flat per-box estimate and the plug
charge is still added — it never depended on UPS. A plug-only cart never calls
UPS and never reaches the fallback.

"Plug box 10x10x6" remains in the box table but is no longer used by the plug
path. The plug tag is matched even if that box is disabled, so turning it off
cannot silently send plugs back through the packer.

### Seasonal shipping restriction

Past a point in the season the store stops shipping to Japanese beetle quarantine
states. **Settings → Seasonal shipping restriction** turns that on, and it
applies to **every cart — trees, shrubs and plugs alike**.

It is a quarantine boundary, not a transit-time one. Under the [U.S. Domestic
Japanese Beetle Harmonization Plan](https://www.nationalplantboard.org/uploads/1/3/6/7/136771235/u.s._domestic_japanese_beetle_domestic_harmonization_plan_update_dec_2024.pdf),
Category 1 states (AZ, CA, HI, ID, NV, OR, UT, WA) treat the beetle as a
quarantine pest and Category 2 states regulate it; both require a Japanese Beetle
Compliance Agreement for host material arriving from an infested state. Buffalo
is in New York — Category 3, generally infested and unregulated — so everything
shipped from here is host material from an infested origin. A tree is as much
host material as a tray of plugs, which is why the restriction ignores cart
contents.

When on, a destination outside `allowedShippingStates` gets **no shipping option
at all**. The check runs before anything else in the pipeline, so a closed
destination costs neither a UPS call nor a Shopify tag lookup.

The default list is 31 states: broadly Categories 3 and 4, where the beetle has
no regulatory significance. It excludes all eight Category 1 states and every
Category 2 state except NM and SD. It defaults to **off**, because switching it
on withholds rates across roughly twenty states — California and Texas among
them — and should be deliberate.

Category membership is revised periodically, so re-check the plan against this
list each season rather than assuming it still holds.

A state can have a pricing tier and still be closed: the restriction wins. An
empty allow-list is refused rather than saved, since it would close the store
everywhere.

## Claude connector (MCP)

The app exposes a read-only [MCP](https://modelcontextprotocol.io) endpoint at
`/mcp`, so it can be added to claude.ai as a custom connector and asked things
like "what would we charge to ship 4 redbuds to Albany, Raleigh and Dallas?".

Two tools:

| Tool | Does |
|---|---|
| `get_config` | settings, services, tiers + states, boxes + loadouts, tag vocabulary, the plug rule, the seasonal restriction |
| `quote` | prices a cart to up to 20 destinations at once, through the same pipeline as checkout |

`quote` returns the chosen boxes, billable weights, the raw UPS rate, the tier
applied and the final price — so a number can be explained, not just read. It is
the same `quoteShipment` the carrier callback runs, on the same config, which a
test pins by sending one request through both and comparing the rates.

**It is read-only.** Changing a price is still the admin UI at `/admin/`. Product
tags are Shopify's, not this app's — `product_tags` here is a webhook-fed cache,
so retagging a product means using the Shopify connector, after which the webhook
refreshes the cache.

### Setting it up

```bash
# 32+ random characters
openssl rand -hex 24 | npx wrangler secret put MCP_SECRET
./deploy.sh                      # pick up the new binding
```

Then in claude.ai: **Settings → Connectors → Add custom connector**

- URL: `https://<your-worker>.workers.dev/mcp`
- Sign-in method: **API key**
- Key: the `MCP_SECRET` value
- Send as: `Authorization: Bearer`

The secret goes in a **header, never the URL**. Cloudflare's Workers Logs record
`request.url` and a parsed `path`, and while header values whose names contain
`auth`/`key`/`secret`/`token` are redacted automatically, **path segments never
are** — a secret at `/mcp/<secret>` would be persisted in Cloudflare's log store
with no app-level fix available. `X-Api-Key` is accepted too, since that is the
other header claude.ai's "Send as" can produce.

With `MCP_SECRET` unset, every request to `/mcp` returns 404, so an installation
that does not want the connector has nothing exposed. Wrong or missing
credentials also return **404 rather than 401**, so the endpoint is not confirmed
to exist to anyone without the key.

### Rotating the secret

```bash
openssl rand -hex 24 | npx wrangler secret put MCP_SECRET
```

Takes effect immediately — the old key stops working at once, so update the
connector in claude.ai in the same sitting. Treat the key as equivalent to the
admin password: the shipping rules themselves are not secret, but the key spends
real UPS API calls on your account.

### Local development

`.dev.vars` needs `MCP_SECRET` alongside the usual secrets. Note `./deploy.sh dev`
regenerates `.dev.vars` from `REQUIRED_SECRETS`, which deliberately excludes
`MCP_SECRET` (so `setup`, `secrets` and `dev` keep working for anyone who has not
set one) — add the line back by hand when testing the endpoint locally.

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

**`register` does not change your checkout.** It creates the carrier service,
subscribes webhooks and refreshes the product cache — all invisible to customers,
so it's safe to run against a live store still using another rate app. Making
rates appear is a separate, explicit step:

```bash
./deploy.sh register --attach   # attaches to EVERY delivery profile
```

Attaching adds your rates *alongside* existing ones rather than replacing them, so
remove the old app's rate at the same time or shoppers will see both. Pair it with
**Test** rate visibility to attach safely and stay invisible until you're ready.

Since API 2026-10 a carrier service is never auto-added to a shipping profile, so
without `--attach` Shopify simply never asks us for rates. `register` reports
which profiles are currently attached, so you can always tell.

## Commands

```bash
./deploy.sh status      # what's done, what isn't
./deploy.sh             # routine deploy (migrations + worker)
./deploy.sh register    # refresh carrier service, webhooks, product cache
./deploy.sh register --attach   # make rates live at checkout (all profiles)
./deploy.sh secrets     # re-push secrets after rotating a key
./deploy.sh migrate     # apply pending migrations
./deploy.sh dev         # run locally against a local D1
./deploy.sh logs        # tail production logs

npm test                # all 516 tests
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
src/admin/      session auth, config JSON API, coverage report
src/mcp/        the Claude connector: JSON-RPC transport, auth, and two tools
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
