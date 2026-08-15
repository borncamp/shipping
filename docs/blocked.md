# Blocked — needs a human

Your to-do list. Agents append here when they hit a credential or decision they
cannot supply, then move to the next unblocked backlog item. Nothing stops because
of this list — but items on it stay stubbed until you clear them.

Clear several at once when it suits you rather than being interrupted per key.

---

## Now

*(nothing yet — the factory was just built)*

---

## Coming, in likely order of demand

Not blocking anything today. Listed so you can get ahead of them, and because one
has real lead time.

### Google Merchant Center — blocks B2
Merchant Center account plus Content API credentials.
Env: `GOOGLE_MERCHANT_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON`.
Free. Needs a verified and claimed website.

### Pirate Ship or Shippo — blocks B4
Account and API key. Pirate Ship is free and still gives discounted USPS/UPS rates,
so it is the default choice unless the API turns out to be inadequate — worth a
probe before committing.
Env: `LABEL_PROVIDER_API_KEY`.

### Transactional email — blocks order notifications
Resend, Postmark or SendGrid free tier. Needs a domain with DNS access for SPF and
DKIM, which is the slow part.
Env: `EMAIL_API_KEY`, `EMAIL_FROM`.

### Stripe — blocks D3
**Start this early.** Business verification takes days and is the one item here
with real lead time. Everything else can be obtained the morning you need it.
Env: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.

### Cloudflare Workers Paid — blocks Tier B onward
$5/mo. The free tier caps CPU at **10ms per invocation**, which storefront
rendering and packing search will exceed, and allows only 5 cron triggers — not
enough for feed sync plus importer plus reconciliation.

---

## Decisions needed from you

*(none open)*
