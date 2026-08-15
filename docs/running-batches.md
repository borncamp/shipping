# Running batches unattended

## The problem

Permission prompts and autonomy are in tension. A prefix rule like `Bash(npm:*)`
cannot auto-approve a compound command, because `npm test | rm -rf ~` also starts
with `npm`. Agents write pipes and redirects constantly, so in normal permission
mode a batch stops every few minutes for approval — which defeats the point.

Widening the allowlist cannot fix this. It is structural.

## The resolution

`PreToolUse` hooks fire **before** the permission check and **still run when
permissions are bypassed**. Exit 2 blocks the call. So `.claude/guard.sh` keeps
working with prompts turned off entirely.

That makes the guard the real gatekeeper and the permission lists a convenience
layer. **Anything that must never happen unattended lives in `guard.sh`, not in
`settings.json`** — the `ask` and `deny` lists are skipped in bypass mode.

## Running a batch

```bash
cd /Users/melon/shipping
./agent
```

then:

```
/batch A1
```

No prompts. The guard still blocks destructive and operator-only commands, and
the pre-commit hook still refuses to land a red batch.

`./agent` runs the guard's own test suite before starting and **refuses to launch
in bypass mode if the guard is missing or failing** — that combination is the one
configuration this project should never run in.

It has to be a launcher rather than a setting. Permission mode cannot be escalated
from checked-in project settings, and that restriction is correct: otherwise
cloning any repository would grant it unrestricted execution. Bypassing prompts is
a decision the operator makes on their own machine, not something a file in the
repo can decide for them.

## What the guard enforces

Verified by `npm run guard:test` — 41 cases, run it after any change.

| Blocked | |
|---|---|
| Recursive deletes | except `node_modules`, `dist`, `.wrangler`, `coverage` by relative path |
| Destructive commands on absolute or `~` paths | `rm`, `mv`, `dd`, `truncate`, `shred` |
| Irreversible git | force push, `reset --hard`, `clean`, `branch -D` |
| Cloud resource deletion | `wrangler delete`, `d1 delete`, `r2 bucket delete` |
| Remote database writes | `DROP`/`DELETE`/`UPDATE`/`INSERT`/`ALTER` via `--remote` |
| Secret reads | printing `.env` or `.dev.vars` |
| **Operator-only** | **`deploy.sh`, `wrangler deploy`, `wrangler secret put`, `npm publish`, `sudo`** |
| Remote code execution | `curl ... \| sh` |

Deploys are blocked for agents by design. You deploy from your own terminal,
where the guard does not apply — it only intercepts Claude Code's Bash tool.

## What it does not protect against

Be clear-eyed. The guard is a pattern matcher, and a sufficiently creative command
evades it. It does **not** stop:

- reading secrets by other means — `node -e` reading `.env`, for instance
- arbitrary network requests, so exfiltration is possible in principle
- installing a malicious npm package
- writing files anywhere the process can reach

**Git, committed and pushed, is the only real guarantee.** That is why the factory
commits at every batch boundary. The honest position: bypass mode is reasonable
*for this repo*, because the worst realistic case is recoverable from GitHub and
the credentials involved are a UPS rating key and a Shopify token, both revocable.
It would not be a reasonable default for a repo holding customer data or payment
credentials.

When Tier D brings Stripe into the picture, revisit this. The calculus changes.

## Keeping it frictionless

Even in bypass mode, prefer simple commands — it keeps the guard's job easy and
the transcript readable:

```bash
npm run check        # typecheck + tests, all apps
npm run guard:test   # the guard's own suite
```

If you need a pipeline repeatedly, put it in `scripts/` and call it by name.
