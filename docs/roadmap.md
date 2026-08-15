# Roadmap

Why this project exists and where it is going. Read this after `CLAUDE.md` if you
need the reasoning behind a decision rather than the rule itself.

For *what to do next*, see [backlog.md](backlog.md). For *why a specific choice was
made*, see [decisions/](decisions/).

---

## The goal

Replace Shopify Grow with a self-hostable commerce engine.

| | Shopify Grow | Target |
|---|---|---|
| Platform | ~$105/mo | $0 → ~$5/mo (Cloudflare Workers Paid) |
| Apps | ASR and others, paid | $0 |
| Images | included | R2 — 10GB free, **no egress fees** |
| Payments | 2.9% + 30¢, **plus 2% if not Shopify Payments** | Stripe 2.9% + 30¢ |

Realistic full-suite target: **$5–25/mo**. Open source, with documentation good
enough that customer support can be an LLM reading it.

The wedge is proven: `apps/shipping-calc` replaced a paid app, runs at $0/month,
and handles a real store's checkout with 303 tests.

## The two bets

**1. Ontology-first beats adapter-first.**

The rejected alternative was strangler fig — every component wrapping Shopify,
with Shopify as system of record. It was rejected because *every* significant
failure while building the shipping calculator was a Shopify-boundary failure: an
auth model assumed from memory that Shopify had discontinued months earlier, a
test fixture with one delivery profile against a reality of three, a silently
dropped CLI flag. An adapter per component multiplies precisely that, forever.

So: borrow Shopify's **vocabulary** — product, variant, option, collection, order,
line item, fulfillment, inventory level, location, customer, discount, delivery
profile — because it is battle-tested and because LLMs have accurate priors about
it, which makes agent output far more predictable. Own the storage and the runtime.

Shopify survives in exactly two places: a one-time importer, and the shipping
calculator's live carrier adapter.

**The accepted cost:** a clean engine is not useful at 20% built, whereas strangler
components were individually useful. Mitigated by import-first — get the real
catalogue into the canonical model early, so read-side components are useful
against real data long before a storefront exists.

**2. The agent factory is the actual product.**

Building a commerce engine by hand is a multi-year slog. Building a repeatable way
for agents to produce components is what makes the scope survivable. Hence
`.claude/agents/`, `/batch`, and the batch discipline in `CLAUDE.md`.

The factory has to justify itself: compare batch 3 against batch 1 for review time
and rework. If there is no improvement, it is ceremony — delete it rather than
defend it.

## Sequencing

| Tier | What | Gate |
|---|---|---|
| **A** | Substrate (`packages/core`), canonical schema, Shopify importer | A1 is the go/no-go for the whole plan |
| **B** | Read-side: product feed, inventory views, reporting | Useful against imported data; zero blast radius |
| **C** | Write-side: catalog editing, orders, fulfilment, admin console | |
| **D** | Storefront, checkout, payments, tax, cutover | Not until B and C have run a full season |

**Seasonal constraint:** the business runs Jan–May. That is the deadline, and the
off-season is the only safe build window. **No Tier D work during Jan–May.**

## Buy, don't build

The suite is only credible if it refuses the genuinely hard, cheaply bought things:

| Concern | Use |
|---|---|
| Payments | Stripe — never touch card data, keep PCI scope out |
| Sales tax | Stripe Tax / TaxJar — nexus and rates are a full-time job |
| Shipping labels | Pirate Ship / Shippo — free, still discounted USPS/UPS rates |
| Email | Resend / Postmark / SendGrid free tier — never run a mail server |
| Storage | Cloudflare R2 — free egress is the point |
| Search | SQL until it hurts |

## Infrastructure

Cloudflare Workers, one Worker per component, one shared D1 with per-component
table prefixes. Components genuinely need each other's data — the label printer
will consume the exact packing decision the calculator writes to `rate_log`.

**Move to Workers Paid ($5/mo) before Tier B.** The binding constraint on the free
tier is not requests but **10ms CPU per invocation**, which storefront rendering
and packing search will exceed. Free also caps cron triggers at 5, which will not
cover feed sync plus importer plus reconciliation.

## Documentation strategy

Support is meant to be an LLM reading the docs, so accuracy is load-bearing.

**Docs describing current state drift. Docs recording history don't.** Lean on the
second kind:

| Kind | Drifts? | Treatment |
|---|---|---|
| Decision records | No | Dated, append-only, never edited |
| Troubleshooting | Barely | One entry per real incident, via `/incident` |
| How-to / reference | Constantly | Small surface, mechanically checked |

Three mechanical checks (backlog X1): runnable examples executed in CI; a reference
linter asserting every path, env var, flag and endpoint named in docs exists in
code; doc coverage asserting every public surface is documented.

**One manifest, three outputs.** Each component publishes a manifest; from it,
generate the architecture diagram, `llms.txt`, and a control-tower page. They
cannot disagree because they share a source.

## Known risks

- **The factory is unproven.** Kill it if batches don't get faster.
- **No useful output until critical mass.** The real cost of dropping strangler.
- **Tier D is a different animal.** Payments, tax and checkout carry legal and
  financial consequences no test suite substitutes for. A genuine
  stop-and-reconsider, not a milestone.
- **Support-by-LLM is untested.** Backlog X3 settles it in an afternoon: take the
  questions this build already generated — "no rates at checkout", UPS `250002`,
  `app_not_installed`, `Invalid uuid` — and see whether a model answers them from
  the docs alone. Do it before Tier C, while course-correcting is cheap.
- **Self-hosting moves risk onto you.** Shopify's $105 buys uptime and someone to
  call. The rate-visibility kill switch pattern from the shipping calculator
  should be standard in every component.
