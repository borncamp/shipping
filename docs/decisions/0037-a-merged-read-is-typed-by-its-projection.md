# 0037 — A merged read is typed by its projection

Date: 2026-08-23
Status: accepted
Batch: C2b-i (integrator pass 1, before the build)
Supports: [docs/contracts/catalogue.md](../contracts/catalogue.md) (I-27,
obligation 11, obligation 13)
Follows: [ADR 0033](0033-local-edits-are-an-overlay-not-a-write.md) (the overlay),
[ADR 0036](0036-what-the-c2a-adversary-pass-changed.md) (the anchor throw a
projection provokes)
Over: [probe 2026-08-23](../probes/2026-08-23-c2b-i-read-path.md), Finding 1

## Context

C2b-i is the **first typed consumer of `mergeOverlay`**. Every existing call site
casts the type away — `overlay.test.ts:85` returns `never`, and the workers suite
re-declares the port with `Array<Record<string, unknown>>` — so the parameter
type `readonly RowOf<E>[]` has never been asserted against by anything the
compiler checked, and the collision was invisible.

Measured with `tsc --strict` against the real signature (probe Finding 1): a
`Pick<ProductRow, …>` and a `Record<string, unknown>` are both compile errors,
*missing 16 and 21 properties*. Measured at run time against the real function:
the merge needs **`id` always** and **`shopify_gid` on any row carrying an
edit**, nothing else — a merged row happily gains a column the projection
omitted, and `overlay.ts:370–374` already says in prose that a projection "is a
legitimate read". **The prose and the implementation agree; the type is the odd
one out.**

The price of not projecting, measured over the 14 real products in
`packages/feed/src/snapshot.fixture.ts` and scaled to the live 314: whole rows
**603 KiB**, the list projection **96 KiB**. **6.3×**, and `description_html`
(mean 1,253 bytes) on the wire for a tab that shows a title. D1 imposes no
result-set limit, so this is a UI and parse cost, not a platform one.

## Decision — widen the signature, and make the anchor a compile error

```ts
export function mergeOverlay<
  E extends OverlayEntity,
  R extends Partial<RowOf<E>> & Pick<RowOf<E>, "id" | "shopify_gid">,
>(entity: E, rows: readonly R[], edits: readonly OverlayRow[]): Merged<R>[]
```

The body does not change: it is `Record<string, unknown>` throughout and has
always accepted this.

Verified with `tsc --strict` over the real tree, five ways, before this ADR was
written (mutant applied and reverted in one step; the tree is unchanged):

| call | result |
|---|---|
| `Pick<ProductRow, "id"\|"shopify_gid"\|"handle"\|"title"\|"status">[]` | accepted; `merged[0].title` is `string` |
| `ProductRow[]` | accepted, unchanged — `R` infers as `ProductRow`, `merged[0].description_html` still `string` |
| `Pick<ProductRow, "id"\|"title">[]` — no `shopify_gid` | **rejected** |
| `Record<string, unknown>[]` | **rejected** |
| `merged[0].description_html` off the projection above | **rejected** — the merged type does not claim a column the read did not select |
| `packages/schema` and `apps/shipping-calc` full `tsc --noEmit` | exit 0 both — every existing caller still compiles |

Row three is the reason this is worth a contract change rather than a cast.
Probe risk 1: a route that selects `id, title` and casts passes every test while
the overlay is empty, then throws *"the row passed in does not carry
shopify_gid, so the anchor cannot be checked"* the first time an operator edits
a row on that page — **in C2b-ii, a batch that did not cause it.** Requiring
`shopify_gid` in the type moves that failure from a delayed run-time throw in
someone else's batch to a compile error in this one. `id` and `shopify_gid`
exist on all three of `ProductRow`, `VariantRow`, `CollectionRow`, so the
constraint is expressible once for every entity.

## Alternatives, priced

- **Select whole rows.** No contract change and it typechecks today. 603 KiB for
  a list of titles, and it teaches the next consumer that `SELECT *` is the way
  to be safe. Rejected on cost, not correctness.
- **Cast at the seam** (`as unknown as ProductRow[]`). One line, works at run
  time, and **discards the only compile-time guard this design has** — including
  the `shopify_gid` guard above, which is the one that matters. It is also what
  every existing call site does, which is exactly why the collision survived two
  batches unnoticed. Rejected: the first typed consumer sets the precedent, and
  a cast is a precedent for casting.
- **`Merged<Partial<RowOf<E>>>` as the return type** rather than a second type
  parameter. Loses the per-call knowledge of which columns were selected, so
  every field read off a merged row becomes `| undefined`. Rejected.

## Consequences

- The merged type **understates**: a merged row may carry a column `R` does not
  declare (an edit to `description_html` on a row that never selected it). That
  is the safe direction — a consumer reading a column it did not select is a
  compile error, and the run-time value is still there for the one that casts
  deliberately.
- `CatalogueSnapshot` is still `ProductRow[]` and not `Merged<ProductRow>[]`.
  Unchanged by this ADR; it is B2's, per the backlog.
- **Every catalogue read selects `shopify_gid`, displayed or not.** Now a rule
  the compiler holds rather than a sentence in a failure-mode table.
