# Setup and go-live guide

Everything that still needs a human. Steps 1–4 are one-time account setup, 5–7
get it running, 8–11 get it correct, 12 is cutover.

Budget about an hour for 1–7, then a few days of calibration in step 10 while
ASR keeps running alongside.

---

## 1. Confirm carrier-calculated shipping is active

**Do this first — everything else is wasted if it isn't on.**

The Carrier Service API is plan-gated. You need one of:

- Shopify **Advanced** or **Plus**, or
- **Grow** or **Shopify** with **annual** billing, or
- monthly billing plus the carrier-calculated-shipping add-on (~$20/mo)

You're on Grow with annual billing, so this should already be active. Confirm at
**Settings → Plan**. If it isn't, `carrierServiceCreate` fails and step 7 tells
you so explicitly.

> A Shopify **development store** always has this enabled, which is the cheapest
> way to test the whole flow before touching the real store.

---

## 2. Create the UPS API app

1. Go to <https://developer.ups.com/apps> and sign in (create a free UPS.com
   account if needed).
2. **Add App**. For "I need API credentials because", pick
   *"I want to integrate UPS technology into my business"*.
3. Add the **Rating** API to the app.
4. Copy the **Client ID** and **Client Secret**.

You do **not** need a UPS account number. We use published rates, because you
buy labels through Shopify Shipping and approximate that cost with a formula
(see step 10). Linking a UPS account would give you *your* negotiated rates,
which are not the rates you actually pay.

---

## 3. Create the Cloudflare account

```bash
npx wrangler login
```

Free tier is plenty: 100,000 requests/day against roughly 1,000 rate calls a
year. A card on file is not required for the free plan.

---

## 4. Create the Shopify app in the Dev Dashboard

> **This changed on 1 Jan 2026.** Legacy custom apps created from
> *Settings → Apps and sales channels → Develop apps* can no longer be created,
> and the "copy your Admin API access token" button is gone with them. Apps are
> now created in the **Dev Dashboard** and must obtain a token through OAuth.
>
> For a single store you own, that means the **client credentials grant** — a
> server-to-server exchange with no browser redirect. The app mints a fresh
> 24-hour token as needed and caches it. Nothing for you to do beyond supplying
> the client id and secret.

1. Go to the **Dev Dashboard** and create an app **in the same organization as
   your store**. Client credentials is rejected outright if the app and the store
   belong to different organizations.

2. **Scopes** — enable exactly:
   - `write_shipping` (register the carrier service)
   - `read_products` (read product tags)

3. **URLs** — this app is not embedded, so:

   | Field | Value |
   |---|---|
   | App URL | `https://<your-worker>.workers.dev/admin/` |
   | Embed app in Shopify admin | **unchecked** |
   | Preferences URL | leave blank |

   The App URL is cosmetic here — client credentials never redirects, so it only
   controls where clicking the app in your admin sends you. You won't know the
   worker URL until step 6, so put anything valid now and come back and fix it.

   **Leave the embed box unchecked.** The config UI is a standalone
   password-protected page, not an App Bridge app. If it's embedded, Shopify
   frames it and expects session tokens, and the page breaks.

4. **Install the app on your store.** From the app, select **Home** in the left
   panel, scroll down, and choose **Install app**, then pick your store.

   Client credentials only works on a store the app is actually installed on — an
   uninstalled app returns `400 Oauth error app_not_installed`, even though the
   credentials themselves are valid.

   There is no "Distribution" step to complete for a single store you own.

5. From the app's **client credentials** settings, copy:
   - **Client ID** → `SHOPIFY_CLIENT_ID`
   - **Client secret** → `SHOPIFY_CLIENT_SECRET`

The client secret does double duty: it mints Admin API tokens *and* it's the key
Shopify signs webhooks with, so the app uses it for both.

---

## 5. Fill in `.env`

```bash
cp .env.example .env
```

Fill every field. Generate the session secret with:

```bash
openssl rand -hex 32
```

`.env` is gitignored. Shell exports override it if you'd rather not have secrets
on disk.

---

## 6. Deploy

```bash
./deploy.sh status      # see what's done and what isn't
./deploy.sh setup       # run this FIRST, before any other deploy command
```

`setup` creates the D1 database, writes its id into `wrangler.jsonc`, applies
migrations, pushes all seven secrets, and deploys. It prints your worker URL and
caches it in `.worker-url` for later commands.

**Run `setup` before anything else.** `./deploy.sh` on its own is the *routine*
deploy and assumes the database already exists; it will stop and tell you to run
setup if it doesn't. Re-runs after the first time are just `./deploy.sh`.

`setup` is safe to re-run — if an earlier attempt created the database and then
failed, it finds the existing one and carries on.

Use `./deploy.sh status` any time you're unsure where things stand. It reports
your Cloudflare login, whether the database exists, which secrets are missing,
whether the worker is responding, and whether Shopify registration has happened.

---

## 7. Register with Shopify

```bash
./deploy.sh register
```

Deploy has to happen first — this registers a live callback URL that Shopify
probes immediately. The command is idempotent; re-run it any time.

**This does not change your checkout.** It does three things, all invisible to
customers:

1. Creates (or updates) the carrier service.
2. Subscribes the `products/*` and `app/uninstalled` webhooks.
3. Backfills the product tag cache.

Since API 2026-10, registering a carrier service does *not* add it to a shipping
profile, so it is safe to run against a live store that is still using another
rate app.

### Going live

Making rates appear at checkout is a separate, explicit step:

```bash
./deploy.sh register --attach
```

**Attaching adds your rates alongside existing ones, it does not replace them.**
If ASR (or any other rate app) is still attached to the same profile, customers
will see both sets and pick whichever is cheaper. Remove the old rate from the
profile at the same time you attach — or attach by hand to one zone first to
watch it behave before rolling it out.

Do not attach until you have entered your real boxes and calibrated prices.

### If `--attach` reports "NOT attached"

As of Shopify API 2026-10, creating a carrier service no longer adds it to a
shipping profile automatically, and the mutation for doing it programmatically
is mid-migration on Shopify's side. **This is the single most likely reason for
"no rates at checkout".** The fallback is 30 seconds of clicking:

> Shopify admin → **Settings → Shipping and delivery** → your profile →
> **Manage rates** → **Add rate** → **"Use carrier or app to calculate rates"** →
> select **UPS Calculated (Shipping Calc)** → Save.

Do this for each shipping zone that should offer UPS.

---

## 8. Tag your products

Open `https://<your-worker>.workers.dev/admin/` and sign in with
`ADMIN_PASSWORD`.

Packing rules key off **Shopify product tags**. The shipped vocabulary is:

```
big_tree   small_tree   big_shrub   small_shrub   plug
```

Add or remove entries under **Shipping tags** on the Boxes tab. The convention is
snake_case; matching is case-insensitive but otherwise exact, so `big_tree` does
**not** match a legacy `bigtree` tag.

Tag every product you sell with exactly one of these, in Shopify. The bulk editor
on the products list handles this in one pass.

### Why tags and not shipping profiles

Shopify splits a cart by delivery profile and **sums the charges**, sending one
rate request per profile. Two products in different profiles therefore get two
separate shipping charges and can never share a box. So profiles are a *routing*
mechanism — they decide which calculator is asked and where charges split — and
cannot express "this is a shrub, that is a tree" *within* one request.

That is also why ASR kept its own product groups on top of Shopify's profiles.
Same two layers, same reason. Splitting a profile by size would double-charge
anyone ordering a shrub alongside a tree.

---

## 9. Check coverage

The **Coverage** tab lists every **active** product that matches no rule. Those
products don't error — they fall through to the "items with no configured tag"
behaviour on Settings and ship in the wrong box at the wrong price, silently.
Drafts and archived products are excluded.

It also shows a per-tag census (`big_tree — 29 products`), which doubles as a
progress bar while retagging, and groups uncovered products by delivery profile so
you can see which gaps matter.

Run it after any bulk retag. Refresh the underlying cache first with:

```bash
./deploy.sh register
```

Aim for zero uncovered before going live.

---

## 10. Enter your real boxes

The **Boxes** tab ships with a worked example, not your boxes. Replace it.

For each box set the interior dimensions, tare weight (box + dunnage), and the
max weight, then list the **permitted combinations** — the maximal loads:

```
BIG BOX  95 x 6 x 6            SMALL BOX  30 x 8 x 8
  2 x big_tree                   2 x small_tree
  3 x small_tree
  1 x big_tree + 1 x small_tree
```

Two rules to keep in mind:

- **Subsets are automatic.** Listing `3 x small_tree` also permits 1 or 2 of them.
  Never list partial fills.
- **Mixes are not inferred.** `1 x big_tree + 2 x small_tree` is only legal if some
  row contains it. If you want a mix, list it.

Tags are chosen from a dropdown of your configured vocabulary, with the number of
active products carrying each one. A tag showing `0` means nothing is tagged yet,
so rules using it will never fire — the admin warns about this, and about
redundant rows.

---

## 11. Sanity-check the packing

On the **Test Rate** tab, build a few carts and confirm the box breakdown is what
you'd actually pack by hand. Do this *before* worrying about prices — a wrong box
count makes every price wrong.

Note the app picks the **cheapest valid** combination, so a leftover item lands in
a smaller box rather than a second big one.

---

## 12. Calibrate the prices

**Make sure the Settings tab shows UPS environment = Production** (it is the
default; you only need to check if someone changed it). The CIE test
environment returns synthetic rates, so calibrating against it is meaningless.

Then, for each service you offer:

1. Test Rate a representative cart. Note the **UPS base** column.
2. Buy (or price) the same shipment as a real Shopify Shipping label.
3. Set **Adjust %** on the Services tab so the checkout price lands on the real
   label cost. If Shopify charges you 65% of the UPS published rate, that's `-35`.
4. Re-run Test Rate and confirm the **Delta** column matches.

Do this for at least Ground and one air service — the discount ratio is usually
different per service. The **Logs** tab keeps a record of every real quote, so you
can keep tuning against live traffic.

Use **Handling fee** (Settings) if you want to add packaging cost on top, and
**Min** (Services) to floor cheap short-haul quotes.

---

## 13. Test at real checkout, invisibly

Set **Rate visibility** on the Settings tab to **Test**, with a keyword (default
`Biggles McGoo`). In Test mode the app returns rates **only** when that keyword
appears in the destination name, company, or street address. Every other shopper
sees exactly what they saw before, so you can test on a live store.

Then add a real tagged product to the cart, check out using the keyword as the
name, and compare against ASR's rate on the same screen.

> **Shopify caches identical rate requests for 15 minutes.** Change the cart or
> the address between attempts, or you'll be staring at a stale answer and think
> nothing changed.

The keyword is matched against several address fields because Shopify does not
always populate `name` on a rate request.

Then drill the failure path: set `upsEnv` to a broken value or block UPS, and
confirm you get the flat fallback estimate rather than an empty checkout.

---

## 14. Cut over

Keep ASR running in parallel until you're happy with a week or so of quotes in the
Logs tab. When you're confident:

1. Set **Rate visibility** to **Live** on the Settings tab.
2. Remove the ASR rate from each shipping profile **in the same sitting**.

Order matters: attaching adds rates *alongside* existing ones rather than
replacing them, so between those two steps shoppers see both sets and pick the
cheaper. Don't leave that window open.

### The kill switch

If anything looks wrong at any point, set **Rate visibility** to **Disabled**.
The app then returns nothing and Shopify falls straight back to your store's own
rates. No redeploy, no Shopify admin surgery. Disabled beats everything, including
the test keyword.

---

# Troubleshooting

### No shipping rates appear at checkout

In order of likelihood:

1. **Rate visibility is Disabled or Test.** Check the Settings tab first — in Test
   mode only addresses containing the keyword get rates. This is the most common
   cause by far, because it's deliberate.
2. **The carrier service isn't attached to your shipping profile.** Run
   `./deploy.sh register` — it now reports which profiles are attached rather than
   guessing. If the list is empty, `./deploy.sh register --attach`.
3. **It's attached to some profiles but not the one your product is in.** Shopify
   picks the profile from the cart's products, so a rate on the General profile is
   never consulted for a product living in `plugs`. `--attach` covers all profiles.
4. **You're seeing the 15-minute cache.** Vary the cart or address.
5. **Carrier-calculated shipping isn't on the plan.** See step 1.
6. The destination isn't inside any shipping zone that has the rate attached.
7. Every cart item is untagged and `unmatchedTagBehavior` is `error`. Check the
   **Coverage** tab.

Shopify falls back to your static rates when our endpoint errors, so "the old
prices appear" usually means our endpoint returned nothing.

### Rates appear but are wrong

Check the **Logs** tab for that request. It records the packing, the raw UPS
response, and the final prices, so you can tell whether the problem is the box
count (fix step 8) or the price (fix step 10).

### A product is shipping in the wrong box

Check the **Coverage** tab. If the product is listed as uncovered, no rule matched
it and it took the `unmatchedTagBehavior` path — almost always a missing or
misspelled tag. Remember `bigtree` does not match a `big_tree` rule.

If it *is* covered, the tag matched but the box rules are wrong: use **Test Rate**
with that tag to see which combination the packer chose.

### Coverage says 0 products for a tag I've definitely applied

The report reads a local cache, not Shopify live. Refresh it:

```bash
./deploy.sh register
```

Tag edits arrive by webhook and are usually current, but a bulk edit through the
Shopify admin can outrun them.

### Product tags aren't picked up

Tags come from a cache kept fresh by webhooks. If a webhook was missed, the app
falls back to a live lookup, so this is usually self-healing. To force a full
refresh, re-run `./deploy.sh register`.

### `carrierServiceCreate returned no carrier service`

The plan gate from step 1.

### Webhooks return 401

`SHOPIFY_CLIENT_SECRET` must be the Dev Dashboard app's **client secret** —
Shopify signs webhooks with it. Re-copy it from step 4, then
`./deploy.sh secrets`.

### `Shopify client credentials grant failed (401)`

In order of likelihood:

1. **The app and the store are in different Shopify organizations.** Client
   credentials only works within one organization; there is no workaround short
   of recreating the app in the right one.
2. The app isn't installed on the store.
3. `SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET` are wrong or swapped. Re-copy
   both and run `./deploy.sh secrets`.

### The app UI shows a blank frame inside Shopify admin

"Embed app in Shopify admin" is checked in the Dev Dashboard. Uncheck it — the
config UI is a standalone page, reached at
`https://<your-worker>.workers.dev/admin/`, not an embedded App Bridge app.

### Everything returns the flat fallback price

UPS is failing. The Logs tab shows the exact UPS error. Common causes: wrong
client id/secret, or the Rating API not added to the UPS app.

### `UPS rating failed (401): 250002: Invalid Authentication Information`

Misleading message. It is almost never your client id and secret — if those were
wrong you would get `UPS OAuth failed`, not `UPS rating failed`. Getting this far
means UPS **issued a token and then refused to rate with it**, which is an
entitlement problem.

1. **The Rating API is not added to your app.** OAuth and Rating are separate
   products. Go to <https://developer.ups.com/apps>, open your app, and add
   **Rating** (keep **Authorization (OAuth)** too). If the product list looks
   incomplete, save, refresh the page, and add again — the list is known to
   populate late. **Then wait several minutes**; newly added products do not take
   effect immediately.
2. **You are on CIE with production credentials.** CIE needs CIE-specific
   credentials. Production is the default; only relevant if someone changed it.

Do not use CIE unless UPS has issued you CIE-specific credentials — it returns
fabricated rates, which is worse than an error because nothing looks broken.

---

# Operations

```bash
./deploy.sh status      # what's done, what isn't
./deploy.sh             # deploy code changes
./deploy.sh secrets     # after rotating a key
./deploy.sh logs        # live tail of production logs
./deploy.sh dev         # run locally against a local D1
```

### `Invalid property: databaseId => Invalid uuid [code: 7400]`

You ran a deploy command before `./deploy.sh setup`, so `wrangler.jsonc` still had
the placeholder instead of a real database id. The script now catches this and
tells you to run setup. If you see the raw Cloudflare error, you are on an old
copy of `deploy.sh`.

### Toolchain versions

`wrangler` and `@cloudflare/vitest-pool-workers` are pinned to exact versions that
are known to work together (4.72.0 and 0.12.21). Do **not** run
`npm install wrangler@4` — it resolves to a newer wrangler that requires
`@cloudflare/workers-types` v5, which conflicts with the test pool and fails with
`ERESOLVE`. Upgrading means moving both pins together and re-running `npm test`.

**Cost:** $0/month at this volume. Cloudflare's free tier covers 100k requests a
day and 5GB of D1 storage; a seasonal ~1,000 calls a year is nowhere near it.

**Backups:** the config is small and lives in D1. To snapshot it:

```bash
npx wrangler d1 export shipping-calc --remote --output backup.sql
```

Worth doing once after step 8, so your box table survives a mistake.
