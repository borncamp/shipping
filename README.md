# Commerce

A self-hostable commerce engine, built incrementally by AI agents.

The goal is to replace Shopify Grow (~$105/mo plus apps plus the 2% penalty on
non-Shopify payment gateways) with something that costs roughly $5–25/mo, runs on
Cloudflare Workers, and is documented well enough that support can be an LLM
reading the docs.

## Status

| Component | State | Notes |
|---|---|---|
| [`apps/shipping-calc`](apps/shipping-calc) | **Live** | UPS rates at checkout with real box packing. 303 tests. Replaced a paid app; runs at $0/mo |
| `packages/core` | Next | Substrate extracted from the shipping app — auth, HTTP clients, webhooks, cache, admin session, test harness |
| Everything else | Planned | See [docs/backlog.md](docs/backlog.md) |

## How this is built

Two ideas do most of the work.

**Ontology-first.** The domain model borrows Shopify's vocabulary — product,
variant, option, collection, order, fulfillment, inventory level, delivery profile
— because it's battle-tested and because LLMs already know it deeply, which makes
agent output far more predictable. But storage and runtime are ours. Shopify is an
**import source, not a dependency**.

**Pure core, thin adapter.** Every component splits into domain logic that needs
no credentials and an adapter that does. The shipping calculator is the proof: a
1,031-line packing engine that has never heard of Shopify, behind a 498-line UPS
adapter. This is what lets work continue when an API key is missing — stub the
adapter, finish the core.

## The agent factory

Components are built in **batches**: one milestone, roughly 2,000 lines of diff
including tests, ending at a deployable state. Agents run unattended inside a
batch and stop at the review gate.

- [`CLAUDE.md`](CLAUDE.md) — standing rules every agent inherits
- [`.claude/agents/`](.claude/agents) — prober, builder, adversary, integrator, docs
- [`.claude/commands/`](.claude/commands) — `/batch`, `/probe`, `/review`, `/incident`
- [`docs/backlog.md`](docs/backlog.md) — ordered work, with what each item needs
- [`docs/blocked.md`](docs/blocked.md) — what's waiting on a human

Agents hand off through the filesystem, never through conversation. If a finding
only exists in a chat transcript, it does not exist.

## Layout

```
apps/          deployable components, one Worker each
packages/      shared substrate (core, ui)
docs/
  backlog.md     ordered work queue
  blocked.md     what needs a human
  decisions/     append-only ADRs — never edited
  probes/        dated findings from real systems
  contracts/     interfaces between components
.claude/       agent definitions, commands, permissions, hooks
```

## Working on it

Each app is self-contained — `cd` into it and use its own scripts:

```bash
cd apps/shipping-calc
npm test
./deploy.sh status
```

Full setup and operations for the shipping calculator:
[apps/shipping-calc/docs/SETUP.md](apps/shipping-calc/docs/SETUP.md).
