import { describe, expect, it } from "vitest";
import { expandUnits, pack } from "./pack.js";
import type { BoxSpec, CartUnit } from "./types.js";

/**
 * Latency guards.
 *
 * Shopify gives a carrier callback 10 seconds total, with no retries, and that
 * budget also has to cover a D1 read and a UPS round trip. Packing is the only
 * part whose cost grows with the cart, so it gets an explicit ceiling. These
 * thresholds are deliberately far above measured times (single-digit ms) so they
 * catch a complexity regression, not CI jitter.
 */

const BOXES: BoxSpec[] = [
  {
    id: "big",
    name: "Big Box",
    lengthIn: 95,
    widthIn: 6,
    heightIn: 6,
    tareWeightLb: 2,
    maxWeightLb: 150,
    costHintCents: null,
    loadouts: [
      { id: "big-a", items: { BigTree: 2 } },
      { id: "big-b", items: { SmallTree: 3 } },
      { id: "big-c", items: { BigTree: 1, SmallTree: 1 } },
    ],
  },
  {
    id: "small",
    name: "Small Box",
    lengthIn: 30,
    widthIn: 8,
    heightIn: 8,
    tareWeightLb: 1,
    maxWeightLb: 150,
    costHintCents: null,
    loadouts: [{ id: "small-a", items: { SmallTree: 2 } }],
  },
  {
    id: "mixed",
    name: "Mixed Box",
    lengthIn: 48,
    widthIn: 12,
    heightIn: 12,
    tareWeightLb: 3,
    maxWeightLb: 70,
    costHintCents: null,
    loadouts: [
      { id: "mixed-a", items: { Shrub: 4 } },
      { id: "mixed-b", items: { Shrub: 2, SmallTree: 2 } },
      { id: "mixed-c", items: { BigTree: 1, Shrub: 1 } },
    ],
  },
];

function cart(spec: Record<string, number>): CartUnit[] {
  const weights: Record<string, number> = { BigTree: 5, SmallTree: 3, Shrub: 8 };
  return expandUnits(
    Object.entries(spec).map(([tag, quantity]) => ({
      ref: tag,
      tag,
      quantity,
      weightLb: weights[tag] ?? 1,
    })),
  );
}

function time(fn: () => unknown): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

describe("packing performance", () => {
  it("solves a typical cart in single-digit milliseconds", () => {
    // The overwhelmingly common case: a handful of trees.
    const elapsed = time(() => pack(BOXES, cart({ BigTree: 2, SmallTree: 3 })));
    expect(elapsed).toBeLessThan(50);
  });

  it("solves a large retail order well inside budget", () => {
    let result: ReturnType<typeof pack> | null = null;
    const elapsed = time(() => {
      result = pack(BOXES, cart({ BigTree: 10, SmallTree: 15, Shrub: 8 }));
    });

    expect(elapsed).toBeLessThan(500);
    expect(result!.exact).toBe(true);
  });

  it("bounds a wholesale-sized cart rather than running away", () => {
    let result: ReturnType<typeof pack> | null = null;
    const elapsed = time(() => {
      result = pack(BOXES, cart({ BigTree: 40, SmallTree: 60, Shrub: 30 }));
    });

    // Whether it finishes exactly or falls back to greedy, it must return fast
    // and account for every unit.
    expect(elapsed).toBeLessThan(2000);
    const packed = result!.boxes.reduce((n, b) => n + b.contents.length, 0);
    expect(packed + result!.unmatched.length).toBe(130);
  });

  it("respects the node budget as a hard stop", () => {
    let result: ReturnType<typeof pack> | null = null;
    const elapsed = time(() => {
      result = pack(BOXES, cart({ BigTree: 60, SmallTree: 90, Shrub: 60 }), {
        nodeBudget: 5000,
      });
    });

    expect(elapsed).toBeLessThan(2000);
    expect(result!.nodesExplored).toBeLessThanOrEqual(5001);
  });

  it("stays fast as the loadout table grows", () => {
    // A merchant with many product types and many permitted combinations.
    const wide: BoxSpec = {
      ...BOXES[0]!,
      id: "wide",
      loadouts: Array.from({ length: 20 }, (_, i) => ({
        id: `wide-${i}`,
        items: { BigTree: (i % 3) + 1, SmallTree: (i % 4) + 1 },
      })),
    };

    const elapsed = time(() => pack([wide, ...BOXES], cart({ BigTree: 8, SmallTree: 12 })));
    expect(elapsed).toBeLessThan(1000);
  });

  it("is not quadratic in cart size", () => {
    const small = time(() => pack(BOXES, cart({ BigTree: 5, SmallTree: 5 })));
    const large = time(() => pack(BOXES, cart({ BigTree: 20, SmallTree: 20 })));

    // Memoisation is on the remaining-count vector, so growth should be mild.
    // A blow-up here means the memo key or the pruning regressed.
    expect(large).toBeLessThan(Math.max(small, 1) * 200 + 500);
  });
});
