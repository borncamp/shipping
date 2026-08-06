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

## 4. Create the Shopify custom app

1. Shopify admin → **Settings → Apps and sales channels → Develop apps →
   Create an app**.
2. **Configure Admin API scopes** — enable exactly:
   - `write_shipping` (register the carrier service)
   - `read_products` (read product tags)
3. **Install app**.
4. Copy two different values:
   - **Admin API access token** (`shpat_…`) → `SHOPIFY_ADMIN_TOKEN`
   - **API secret key** → `SHOPIFY_WEBHOOK_SECRET`

> These are not the same value. The access token authenticates *our* calls to
> Shopify; the secret key verifies *Shopify's* webhooks to us. Mixing them up
> makes webhooks silently 401 and product tags go stale.

The access token is shown **once**. If you lose it, uninstall and reinstall the
app to get a new one.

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
./deploy.sh setup
```

This creates the D1 database, writes its id into `wrangler.jsonc`, applies
migrations, pushes all seven secrets, and deploys. It prints your worker URL.

Re-runs later are just `./deploy.sh`.

---

## 7. Register with Shopify

```bash
./deploy.sh register
```

Deploy has to happen first — this registers a live callback URL that Shopify
probes immediately. The command is idempotent; re-run it any time.

It does four things:

1. Creates (or updates) the carrier service.
2. **Attaches it to your shipping profile.**
3. Subscribes the `products/*` and `app/uninstalled` webhooks.
4. Backfills the product tag cache.

### If step 2 reports "NOT attached"

As of Shopify API 2026-10, creating a carrier service no longer adds it to a
shipping profile automatically, and the mutation for doing it programmatically
is mid-migration on Shopify's side. **This is the single most likely reason for
"no rates at checkout".** The fallback is 30 seconds of clicking:

> Shopify admin → **Settings → Shipping and delivery** → your profile →
> **Manage rates** → **Add rate** → **"Use carrier or app to calculate rates"** →
> select **UPS Calculated (Shipping Calc)** → Save.

Do this for each shipping zone that should offer UPS.

---

## 8. Enter your real boxes

Open `https://<your-worker>.workers.dev/admin/` and sign in with
`ADMIN_PASSWORD`.

The **Boxes** tab ships with a worked example, not your boxes. Replace it.

For each box set the interior dimensions, tare weight (box + dunnage), and the
max weight, then list the **permitted combinations** — the maximal loads:

```
BIG BOX  95 x 6 x 6            SMALL BOX  30 x 8 x 8
  2 x BigTree                    2 x SmallTree
  3 x SmallTree
  1 x BigTree + 1 x SmallTree
```

Two rules to keep in mind:

- **Subsets are automatic.** Listing `3 x SmallTree` also permits 1 or 2 of them.
  Never list partial fills.
- **Mixes are not inferred.** `1 x BigTree + 2 x SmallTree` is only legal if some
  row contains it. If you want a mix, list it.

The tags must match your Shopify product tags exactly (matching is
case-insensitive). The admin UI warns about redundant rows and tags with no home.

---

## 9. Sanity-check the packing

On the **Test Rate** tab, build a few carts and confirm the box breakdown is what
you'd actually pack by hand. Do this *before* worrying about prices — a wrong box
count makes every price wrong.

Note the app picks the **cheapest valid** combination, so a leftover item lands in
a smaller box rather than a second big one.

---

## 10. Calibrate the prices

**Switch `upsEnv` to `production` on the Settings tab first.** The CIE test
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

## 11. Test at real checkout

Add a real tagged product to the cart and go to checkout.

> **Shopify caches identical rate requests for 15 minutes.** Change the cart or
> destination between attempts, or you'll be staring at a stale answer and think
> nothing changed.

Cross-check against ASR's number for the same cart.

Then drill the failure path: set `upsEnv` to a broken value or block UPS, and
confirm you get the flat fallback estimate rather than an empty checkout.

---

## 12. Cut over

Keep ASR installed and running in parallel until you're happy with a week or so
of quotes in the Logs tab. When you're confident, remove the ASR rate from your
shipping profile, then uninstall it.

---

# Troubleshooting

### No shipping rates appear at checkout

In order of likelihood:

1. **The carrier service isn't attached to your shipping profile.** See step 7.
2. **You're seeing the 15-minute cache.** Vary the cart or address.
3. **Carrier-calculated shipping isn't on the plan.** See step 1.
4. The destination isn't inside any shipping zone that has the rate attached.
5. Every cart item is untagged and `unmatchedTagBehavior` is `error`. Check the
   Logs tab.

Shopify falls back to your static rates when our endpoint errors, so "the old
prices appear" usually means our endpoint returned nothing.

### Rates appear but are wrong

Check the **Logs** tab for that request. It records the packing, the raw UPS
response, and the final prices, so you can tell whether the problem is the box
count (fix step 8) or the price (fix step 10).

### Product tags aren't picked up

Tags come from a cache kept fresh by webhooks. If a webhook was missed, the app
falls back to a live lookup, so this is usually self-healing. To force a full
refresh, re-run `./deploy.sh register`.

### `carrierServiceCreate returned no carrier service`

The plan gate from step 1.

### Webhooks return 401

`SHOPIFY_WEBHOOK_SECRET` is the app's **API secret key**, not the Admin API
access token. See step 4, then `./deploy.sh secrets`.

### Everything returns the flat fallback price

UPS is failing. The Logs tab shows the exact UPS error. Common causes: wrong
client id/secret, the Rating API not added to the UPS app, or `upsEnv` pointing
at production with CIE-only credentials.

---

# Operations

```bash
./deploy.sh             # deploy code changes
./deploy.sh secrets     # after rotating a key
./deploy.sh logs        # live tail of production logs
./deploy.sh dev         # run locally against a local D1
```

**Cost:** $0/month at this volume. Cloudflare's free tier covers 100k requests a
day and 5GB of D1 storage; a seasonal ~1,000 calls a year is nowhere near it.

**Backups:** the config is small and lives in D1. To snapshot it:

```bash
npx wrangler d1 export shipping-calc --remote --output backup.sql
```

Worth doing once after step 8, so your box table survives a mistake.
