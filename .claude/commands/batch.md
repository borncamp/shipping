---
description: Run one full batch — probe, contract, build, break, document — stopping at the review gate.
argument-hint: <spec, or blank to take the next unblocked backlog item>
---

Run a batch: **$ARGUMENTS**

If no spec was given, take the top item from `docs/backlog.md` whose `needs:` are
all satisfied. Never skip ahead for novelty. If everything is blocked, show
`docs/blocked.md` and stop.

## Before starting

Confirm the tree is clean and committed. If it isn't, stop and say so — a batch
must start from a known state so its diff is reviewable.

State the plan in three lines: what this batch delivers, what it explicitly does
not, and roughly how large you expect the diff to be. If you expect more than
~2,000 lines including tests, **split it and do the first half**. Oversized
batches are the main way this process fails, because they become unreviewable.

## Sequence

1. **prober** — reconnaissance into `docs/probes/`. Always. If a current probe
   already covers this exact ground, say so and reuse it rather than re-running.
2. **integrator** — contract in `docs/contracts/` plus failing tests.
3. *Pause.* Show me the contract. One-paragraph summary; I skim and confirm.
4. **builder** — pure core, then adapter. Tests green.
5. **adversary** — attack it. Every test it writes must first fail. Fix what breaks.
6. **integrator** — verify the seam end to end.
7. **docs** — operator docs, troubleshooting, manifest. Doc checks green.
8. Commit with a message naming the batch. Do not push, do not deploy.
9. Run `/review`.

## Rules

- Missing credentials never stop you: stub the port, fake it for tests, record it
  in `docs/blocked.md`, continue.
- Real problems found outside this batch go to `docs/backlog.md`, not into the diff.
- Never deploy. That is mine.
- Write the decision record as you go, not at the end.
