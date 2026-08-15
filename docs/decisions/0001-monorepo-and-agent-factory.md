# 0001 — Monorepo, ontology-first, and the agent factory

Date: 2026-08-15
Status: accepted

## Context

`apps/shipping-calc` shipped: UPS rates at checkout with real box packing, 303
tests, running at $0/month, replacing a paid app. The question was whether that
generalises into a self-hostable commerce suite replacing Shopify Grow.

## Decisions

### Restructure the existing repo rather than create a new one

`borncamp/shipping` already existed, configured and pushed. Moved with `git mv` so
history follows the files. The GitHub repo can be renamed later; GitHub redirects
the old URL, so the remote keeps working. No new repo, no lost history.

### Ontology-first, not adapter-first

**Rejected:** strangler fig, where every component wraps Shopify behind an adapter
and Shopify stays the system of record.

**Why rejected:** every significant failure while building the shipping calculator
was a Shopify-boundary failure — an auth model assumed from memory that Shopify had
discontinued, a test fixture with one delivery profile against a reality of three, a
silently dropped CLI flag. An adapter in every component multiplies exactly the
thing that goes wrong, permanently.

**Chosen:** borrow Shopify's domain vocabulary — product, variant, option,
collection, order, fulfillment, inventory level, delivery profile — because it is
battle-tested and because LLMs have accurate priors about it, which makes agent
output more predictable. Own the storage and runtime. Shopify becomes an import
source, appearing in exactly two places: a one-time importer, and the shipping
calculator's live carrier adapter.

**Cost, accepted knowingly:** a clean engine is not useful at 20% built, whereas
strangler components were individually useful. Mitigated by import-first — get the
real catalogue into the canonical model early so read-side components are useful
against real data long before a storefront exists.

### One Worker per component, one shared D1

Separate Workers so one component failing cannot take down another, and so deploys
stay small enough to review. Shared D1 with per-component table prefixes, because
components genuinely need each other's data: the label printer will consume the
exact packing decision the calculator already writes to `rate_log`.

### The agent factory, with roles rather than one agent per component

Five roles — prober, builder, adversary, integrator, docs — because the failure
modes differ and a fresh session with a different brief catches what the original
could not see. The prober runs first, always; most lost time on the shipping build
came from building against an imagined system.

Work happens in **batches**: one milestone, ~2,000 lines of diff including tests,
ending deployable. Agents run unattended inside a batch and stop at the review gate.
Three hours of review is the control loop — over it, the next batch gets cut smaller.

### Agents hand off through the filesystem

Context does not survive between sessions, agents or days. Probes, contracts,
decisions and blockers are files. If it exists only in a chat transcript, it does
not exist.

### Safety in four layers

Denylist, a `PreToolUse` guard that fails closed, disposable worktrees, and git
pushed to the remote. Layers 1–3 reduce probability; **only the fourth makes an
accident survivable**, which is why the factory enforces commit-at-batch-boundary
and push-before-deploy.

Verified: the guard blocks `rm -rf` on absolute and home paths, force pushes,
`reset --hard`, `git clean`, remote D1 writes and resource deletion, while allowing
`rm -rf node_modules`, migrations and read-only SQL. 16 of 16 cases correct.

## Consequences

- `packages/core` extraction (backlog A1) is the go/no-go. If it comes out clean and
  the 303 shipping tests still pass, the ~40% reuse claim is real. If it comes out
  tangled, stop and reconsider.
- Workers Paid ($5/mo) becomes necessary before Tier B: the free tier caps CPU at
  10ms per invocation and allows only 5 cron triggers.
- Support-by-LLM remains untested. Backlog X3 settles it cheaply, before Tier C.
