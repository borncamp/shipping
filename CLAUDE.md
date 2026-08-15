# Working in this repo

A self-hostable commerce engine built in batches by agents. Read this before
anything else; it is inherited by every agent in every session.

## Start here

**What this is.** A commerce engine intended to replace Shopify Grow (~$105/mo plus
apps plus a 2% penalty on non-Shopify payment gateways) with something costing
$5–25/mo, open source, documented well enough that support can be an LLM reading
the docs.

**Where we are.** `apps/shipping-calc` is live: UPS rates at checkout with real box
packing, 303 tests, running at $0/mo, already replacing a paid app. Everything else
is ahead of us.

**What to read, in order:**

| File | When |
|---|---|
| this file | always — rules and architecture |
| [docs/backlog.md](docs/backlog.md) | to find what to do next |
| [docs/blocked.md](docs/blocked.md) | what is waiting on a human |
| [docs/roadmap.md](docs/roadmap.md) | *why* the project is shaped this way |
| [docs/decisions/](docs/decisions/) | why a specific choice was made; never edited |
| [docs/probes/](docs/probes/) | what is actually true about external systems |

**How work happens.** `/batch <item>` runs one milestone end to end and stops at a
review gate. `/probe <topic>` is reconnaissance only. `/incident <symptom>` turns a
real failure into a permanent troubleshooting entry. Never deploy — that is the
operator's.

**If you are picking this up cold and something contradicts what you expect:**
trust `docs/probes/` over your own priors, and trust the code over the docs. Then
fix whichever was wrong.

## The one rule everything else follows from

**Hand off through the filesystem, never through conversation.** Context does not
survive between sessions, agents, or days. Every finding, decision, and contract is
a file in this repo. If it exists only in a chat transcript, it does not exist.

## Standing rules

Each of these is a scar from building `apps/shipping-calc`. They are not
theoretical.

1. **Verify, don't remember.** Any claim about an external API gets checked against
   current documentation or a live call before you build on it.
   *We built an entire Shopify auth implementation from memory. Shopify had
   discontinued that method months earlier. It could never have worked.*

2. **Fixtures come from reality.** Build test fixtures from `docs/probes/` output,
   not from imagination. A fixture simpler than production hides the bug you will
   actually hit.
   *Our register test fixture had one delivery profile. The store had three. Tests
   passed; checkout was never called for two-thirds of the catalogue.*

3. **Silence is a bug.** Any path that can fail quietly gets an observable
   assertion. Prefer a loud failure to a plausible default.
   *A dropped `--attach` flag made the script report success while doing nothing.*

4. **Read the evidence before diagnosing.** Logs, live state, actual payloads
   first. Hypotheses second.
   *Two confident, wrong diagnoses in a row cost more time than the bug did.*

5. **Pure core, thin adapter.** Domain logic never imports a vendor SDK. The core
   takes plain data and returns plain data; adapters translate. This is what lets
   work continue when a credential is missing — stub the adapter, finish the core.

6. **Never widen scope silently.** If you find a real problem outside the batch,
   write it to `docs/backlog.md` and keep going. Say what you did not do.

7. **Write the decision record as you go.** Not at the end, when you have forgotten
   the alternatives you rejected.

## Architecture

**Ontology-first.** The domain model borrows Shopify's vocabulary — product,
variant, option, collection, order, line item, fulfillment, inventory level,
location, customer, discount, delivery profile. It is battle-tested, and every LLM
has accurate priors about it, which makes agent output predictable.

**Shopify is an import source, not a dependency.** It appears in exactly two
places: a one-time importer, and `apps/shipping-calc`'s carrier adapter (live and
earning, stays until the storefront exists). Nothing else may import it.

**Buy, don't build:** payments → Stripe. Tax → Stripe Tax/TaxJar. Labels → Pirate
Ship/Shippo. Email → Resend/Postmark. Storage → Cloudflare R2. Search → SQL until
it hurts. Do not write these.

## Layout

```
apps/          deployable components, one Worker each, self-contained
packages/      shared substrate
docs/
  backlog.md     ordered work; each item declares what it needs
  blocked.md     what is waiting on a human — the operator's to-do list
  decisions/     append-only ADRs, dated, never edited
  probes/        dated findings from real systems
  contracts/     interfaces between components
```

## Batches

A batch is **one milestone, roughly 2,000 lines of diff including tests, ending at
a deployable state.** Run `/batch <spec>` to execute one. Inside a batch you work
unattended; you stop at the review gate.

Agents, in order: **prober** (always first) → integrator (contracts) → builder →
adversary → docs. See `.claude/agents/`.

## Blocked? Stub, don't stop

Missing credentials are expected and are never a reason to halt:

1. Define the port — the interface the core calls.
2. Ship a stub adapter that throws `NotConfigured`, plus a fake for tests.
3. Build and fully test the core against the fake.
4. Append to `docs/blocked.md`: what is needed, where to get it, which env var,
   which batch it unblocks.
5. Move to the next unblocked item in `docs/backlog.md`.

## Safety

`.claude/guard.sh` blocks destructive commands before they run. If it blocks you,
it is usually right — find another way rather than working around it. Never edit
the guard to get past it; that is the one change that must come from the operator.

It is the **real** gatekeeper, not `settings.json`. Batches run with permission
prompts bypassed (see [docs/running-batches.md](docs/running-batches.md)), which
skips the `ask` and `deny` lists entirely — but `PreToolUse` hooks fire before the
permission check and run regardless of mode. So anything that must never happen
unattended is enforced in `guard.sh`, verified by `npm run guard:test`.

**Commit at every batch boundary. Push before every deploy.** Pattern matching
reduces risk; git pushed to the remote is the only thing that makes an accident
survivable.

Deploys are always manual and always the operator's. Never run `deploy.sh` or
`wrangler deploy` yourself.

## Testing

**Verify with `npm run check`.** One command, all apps, concise output.

Prefer simple commands over pipelines. A compound command — anything with `|`,
`&&`, `>` or `;` — can never be auto-approved by a permission rule, because
`npm test | rm -rf ~` also starts with `npm`. Every pipe you write costs the
operator an approval prompt. If you need a pipeline often, put it in `scripts/`
and call it by name.

Two suites: pure logic in plain node (`src/**/*.test.ts`), D1-backed integration in
workerd (`test/workers/*.test.ts`). The schema under test comes from the real
migration files, globbed — never a hand-maintained fixture.

Outbound HTTP is stubbed per test by swapping `globalThis.fetch`, never with a
module-global mock agent. *A `.persist()`ed interceptor once made seven tests pass
for the wrong reason, including the ones meant to exercise a failure path.*

A batch does not land red. The pre-commit hook enforces it.
