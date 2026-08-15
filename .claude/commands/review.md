---
description: Generate the review packet for the batch just completed.
---

Produce the review packet for the current batch, so it can be understood without
digging through a diff. Write it to `docs/reviews/<YYYY-MM-DD>-<batch>.md` and
print it.

Aim for something readable in well under an hour. If the batch genuinely needs
more than that to explain, say so plainly — that is a signal the batch was too big
and the next one gets cut smaller.

```markdown
# Review: <batch name>
Date: <date>   Diff: <N files, +X/-Y>   Tests: <before> → <after>

## What this delivers
Two or three sentences. What can be done now that couldn't before.

## Decisions
What was chosen, what was rejected, and why. The rejected options matter most —
they stop the next person relitigating a settled question.

## What I was wrong about
Where the probe contradicted an initial assumption, or where the adversary broke
something the builder thought was fine.

**If this section is empty on a batch that touched an external boundary, say so
explicitly and treat it as suspicious.** It usually means reconnaissance was thin,
not that the assumptions were right.

## Test evidence
Counts, and at least one test that would have failed before this batch. Name it.

## Demo
One command I can run to see it work. It must actually work.

## Risks and omissions
What I did not do, what I am unsure about, what I deferred to the backlog.

## Blocked
Anything new in docs/blocked.md, and what it needs from me.
```

Be honest in "Risks and omissions". A packet that claims everything is fine is
less useful than one that names the two things worth watching — and it is the
section I will actually rely on.
