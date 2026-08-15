---
description: Turn a real failure into a permanent troubleshooting entry and, where possible, a test.
argument-hint: <the error or symptom, e.g. "no rates at checkout" or "UPS 250002">
---

Incident: **$ARGUMENTS**

Something actually broke. Turn it into something that never costs this much again.

## 1. Establish what happened

Read the evidence *before* forming a hypothesis — logs, live state, actual
payloads. This project has a bad track record of confident wrong diagnoses made
before looking, and each one cost more than the underlying bug.

## 2. Find the real cause

Distinguish what the error *says* from what it *means*. The three most expensive
failures here all had misleading messages:

- `250002: Invalid Authentication Information` — credentials were fine; the app
  lacked the Rating entitlement.
- `Invalid uuid [code: 7400]` — nothing to do with uuids; setup had never been run.
- A success message from a script that had silently done nothing.

## 3. Write the troubleshooting entry

Into the component's `docs/` troubleshooting section, symptom-first, because that
is what a user arrives with. Lead with what it actually means, then ordered causes
with fixes. Never invent entries for failures that did not happen.

## 4. Write a test if one is possible

Would a test have caught this? If so, write it — and confirm it fails against the
original code before the fix. If a test could *not* have caught it, say why: that
is usually a sign the failure was silent, and the fix is an observable assertion
rather than a test.

## 5. Record it

Append to `docs/decisions/` if the fix changed a design choice. Add to
`docs/backlog.md` if it revealed work worth doing.

Then say plainly: what broke, what it actually was, what now stops it recurring,
and what class of bug this belongs to. If the same class shows up twice, the
standing rules in `CLAUDE.md` need a new entry — say that too.
