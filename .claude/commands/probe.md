---
description: Reconnaissance only — establish what is actually true, write no code.
argument-hint: <topic, e.g. "Google Merchant feed API" or "what our catalog actually looks like">
---

Probe: **$ARGUMENTS**

Use the **prober** agent. Read-only throughout — no application code, no config
changes, no mutations. The only thing you write is the findings file.

Answer, with evidence:

1. **What do current docs say?** Fetch them. Note the date checked. Do not rely on
   training data for an external API — it is stale in exactly the ways that matter.
2. **What is actually true in the live system?** Real shapes, counts,
   distributions, nulls, edge cases.
3. **Where do those two disagree?** And where does either contradict what this
   repo already assumes? This is the most valuable output.
4. **What fixtures should the builder use?** Extracted from real data, preserving
   real mess — the free-text field, the three profiles, the unexpected null.

Write `docs/probes/<YYYY-MM-DD>-<topic>.md` and summarise the contradictions in
your reply. If there were none, say so explicitly — that is a claim worth making
out loud, not a section to omit.

Quantify everything. "Most products have tags" is useless. "248 of 314 active
products, 47 distinct tags, top tag `flowering` at 152" is something to build on.
