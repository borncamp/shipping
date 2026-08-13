import { describe, expect, it } from "vitest";
import { expandUnits, pack } from "./pack.js";
import type { BoxSpec, CartUnit } from "./types.js";

/**
 * The reference configuration, mirroring how it reads in the admin UI:
 *
 *   permit_in_big_box(2 big_tree, 3 small_tree, 1 big_tree + 1 small_tree)
 *   permit_in_small_box(2 small_tree)
 */
const BIG: BoxSpec = {
  id: "big",
  name: "Big Box",
  lengthIn: 95,
  widthIn: 6,
  heightIn: 6, // dim weight 24.6 lb
  tareWeightLb: 2,
  maxWeightLb: null,
  costHintCents: null,
  loadouts: [
    { id: "big-a", items: { big_tree: 2 } },
    { id: "big-b", items: { small_tree: 3 } },
    { id: "big-c", items: { big_tree: 1, small_tree: 1 } },
  ],
};

const SMALL: BoxSpec = {
  id: "small",
  name: "Small Box",
  lengthIn: 30,
  widthIn: 8,
  heightIn: 8, // dim weight 13.8 lb
  tareWeightLb: 1,
  maxWeightLb: null,
  costHintCents: null,
  loadouts: [{ id: "small-a", items: { small_tree: 2 } }],
};

const BOXES = [BIG, SMALL];

function cart(spec: Record<string, number>): CartUnit[] {
  const weights: Record<string, number> = { big_tree: 5, small_tree: 3, Mulch: 20 };
  return expandUnits(
    Object.entries(spec).map(([tag, quantity]) => ({
      ref: tag,
      tag,
      quantity,
      weightLb: weights[tag] ?? 1,
    })),
  );
}

/** Multiset of box names, order-insensitive, for readable assertions. */
function boxNames(result: ReturnType<typeof pack>): string[] {
  return result.boxes.map((b) => b.box.name).sort();
}

function contentsOf(result: ReturnType<typeof pack>, boxName: string): string[][] {
  return result.boxes
    .filter((b) => b.box.name === boxName)
    .map((b) => b.contents.map((u) => u.tag).sort());
}

describe("packing: the worked examples", () => {
  it("puts 1 big_tree + 1 small_tree in a single big box", () => {
    const result = pack(BOXES, cart({ big_tree: 1, small_tree: 1 }));

    expect(boxNames(result)).toEqual(["Big Box"]);
    expect(contentsOf(result, "Big Box")[0]).toEqual(["big_tree", "small_tree"]);
    expect(result.exact).toBe(true);
  });

  it("splits 2 big_tree + 1 small_tree into one big and one SMALL box", () => {
    // The regression that matters. A naive first-fit fills big{big_tree,small_tree}
    // then needs a second BIG box for the leftover big_tree. The cost search
    // instead picks big{2 big_tree} + small{1 small_tree}.
    const result = pack(BOXES, cart({ big_tree: 2, small_tree: 1 }));

    expect(boxNames(result)).toEqual(["Big Box", "Small Box"]);
    expect(contentsOf(result, "Big Box")[0]).toEqual(["big_tree", "big_tree"]);
    expect(contentsOf(result, "Small Box")[0]).toEqual(["small_tree"]);
  });

  it("uses two small boxes for 4 small_tree when that beats big + small", () => {
    // big{3} + small{1} = 2960 + 1881; small{2} + small{2} = 1881 x 2.
    const result = pack(BOXES, cart({ small_tree: 4 }));

    expect(boxNames(result)).toEqual(["Small Box", "Small Box"]);
    expect(result.totalCostCents).toBe(1881 * 2);
  });
});

describe("packing: subset closure", () => {
  it("allows a partial fill without it being listed", () => {
    // No loadout says "1 small_tree", but it is a subset of small{2 small_tree}.
    const result = pack(BOXES, cart({ small_tree: 1 }));
    expect(boxNames(result)).toEqual(["Small Box"]);
  });

  it("allows a single big_tree, a subset of big{2 big_tree}", () => {
    const result = pack(BOXES, cart({ big_tree: 1 }));
    expect(boxNames(result)).toEqual(["Big Box"]);
    expect(contentsOf(result, "Big Box")[0]).toEqual(["big_tree"]);
  });

  it("refuses a mix that no loadout contains", () => {
    // big{1 big_tree + 2 small_tree} is not a subset of any listed row, so this
    // cart cannot be one box even though the pieces individually fit.
    const result = pack(BOXES, cart({ big_tree: 1, small_tree: 2 }));

    expect(result.boxes).toHaveLength(2);
    for (const box of result.boxes) {
      const tags = box.contents.map((u) => u.tag);
      const big = tags.filter((t) => t === "big_tree").length;
      const small = tags.filter((t) => t === "small_tree").length;
      expect(big === 1 && small === 2).toBe(false);
    }
  });
});

describe("packing: weight caps", () => {
  it("under-fills a box when the cap forces it", () => {
    const capped: BoxSpec = { ...SMALL, maxWeightLb: 5 }; // tare 1 + one 3lb tree = 4
    const result = pack([capped], cart({ small_tree: 2 }));

    expect(result.boxes).toHaveLength(2);
    for (const box of result.boxes) {
      expect(box.contents).toHaveLength(1);
      expect(box.weightLb).toBeLessThanOrEqual(5);
    }
  });

  it("never emits a package heavier than the cap", () => {
    const capped: BoxSpec = { ...BIG, maxWeightLb: 8 }; // tare 2 + one 5lb big_tree = 7
    const result = pack([capped], cart({ big_tree: 3 }));

    expect(result.boxes).toHaveLength(3);
    for (const box of result.boxes) {
      expect(box.weightLb).toBeLessThanOrEqual(8);
    }
  });
});

describe("packing: unmatched tags", () => {
  it("reports tags with no home rather than silently dropping them", () => {
    const result = pack(BOXES, cart({ big_tree: 1, Mulch: 2 }));

    expect(result.unmatched.map((u) => u.tag)).toEqual(["Mulch", "Mulch"]);
    expect(boxNames(result)).toEqual(["Big Box"]);
  });

  it("returns an empty packing when nothing is packable", () => {
    const result = pack(BOXES, cart({ Mulch: 1 }));

    expect(result.boxes).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
    expect(result.totalCostCents).toBe(0);
  });
});

describe("packing: cost model", () => {
  it("bills on dimensional weight when it exceeds actual", () => {
    const result = pack(BOXES, cart({ big_tree: 2 }));
    const box = result.boxes[0]!;

    expect(box.weightLb).toBe(12); // 2 + 5 + 5
    expect(box.billableWeightLb).toBeCloseTo(24.6, 1); // 95*6*6/139
  });

  it("honours costHintCents over the dim-weight proxy", () => {
    const hinted: BoxSpec = { ...SMALL, costHintCents: 100 };
    // The small box is now far cheaper than the proxy would suggest, so 4
    // small_tree should go into small boxes rather than a big one.
    const result = pack([BIG, hinted], cart({ small_tree: 4 }));

    expect(boxNames(result)).toEqual(["Small Box", "Small Box"]);
    expect(result.totalCostCents).toBe(200);
  });
});

describe("packing: robustness", () => {
  it("is deterministic across repeated runs", () => {
    const runs = Array.from({ length: 5 }, () =>
      pack(BOXES, cart({ big_tree: 3, small_tree: 5 })),
    );
    const first = JSON.stringify(boxNames(runs[0]!));
    for (const run of runs) expect(JSON.stringify(boxNames(run))).toBe(first);
  });

  it("still returns a valid packing when the node budget is exhausted", () => {
    const result = pack(BOXES, cart({ big_tree: 8, small_tree: 12 }), { nodeBudget: 1 });

    expect(result.exact).toBe(false);
    expect(result.boxes.length).toBeGreaterThan(0);
    // Greedy or not, every unit must be accounted for.
    const packedCount = result.boxes.reduce((n, b) => n + b.contents.length, 0);
    expect(packedCount + result.unmatched.length).toBe(20);
  });

  it("packs every unit exactly once", () => {
    const result = pack(BOXES, cart({ big_tree: 4, small_tree: 7 }));

    const refs = result.boxes.flatMap((b) => b.contents.map((u) => u.ref));
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs.length).toBe(11);
  });

  it("handles an empty cart", () => {
    const result = pack(BOXES, []);
    expect(result.boxes).toEqual([]);
    expect(result.totalCostCents).toBe(0);
  });
});

describe("packing: degenerate configuration", () => {
  it("treats everything as unmatched when there are no boxes", () => {
    const result = pack([], cart({ big_tree: 2 }));

    expect(result.boxes).toEqual([]);
    expect(result.unmatched).toHaveLength(2);
  });

  it("ignores a box that has no permitted combinations", () => {
    const empty: BoxSpec = { ...SMALL, id: "empty", name: "Empty Box", loadouts: [] };
    const result = pack([empty, BIG], cart({ big_tree: 1 }));

    expect(boxNames(result)).toEqual(["Big Box"]);
  });

  it("ignores a loadout whose quantities are all zero", () => {
    const odd: BoxSpec = {
      ...SMALL,
      loadouts: [{ id: "zero", items: { small_tree: 0 } }, { id: "ok", items: { small_tree: 2 } }],
    };
    const result = pack([odd], cart({ small_tree: 1 }));

    expect(result.boxes).toHaveLength(1);
    expect(result.unmatched).toEqual([]);
  });

  it("marks items unmatched when a weight cap makes every box infeasible", () => {
    const tiny: BoxSpec = { ...BIG, maxWeightLb: 1 }; // tare alone is 2 lb
    const result = pack([tiny], cart({ big_tree: 1 }));

    expect(result.boxes).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
  });
});

describe("packing: cost optimality", () => {
  it("finds the cheaper split that a greedy fill would miss", () => {
    // Greedy takes the big box first because it removes the most units, leaving
    // one small_tree to ride in a second big box. The optimum is big{2 big_tree}
    // plus one cheap small box.
    const exact = pack(BOXES, cart({ big_tree: 2, small_tree: 1 }));
    const greedy = pack(BOXES, cart({ big_tree: 2, small_tree: 1 }), { nodeBudget: 0 });

    expect(exact.exact).toBe(true);
    expect(greedy.exact).toBe(false);
    expect(exact.totalCostCents).toBeLessThanOrEqual(greedy.totalCostCents);
    expect(boxNames(exact)).toEqual(["Big Box", "Small Box"]);
  });

  it("includes tare weight in the packed weight", () => {
    const result = pack([SMALL], cart({ small_tree: 2 }));
    // 1 lb tare + two 3 lb trees.
    expect(result.boxes[0]!.weightLb).toBe(7);
  });

  it("prefers the box with the cheaper cost hint when both fit", () => {
    const cheap: BoxSpec = { ...SMALL, id: "cheap", name: "Cheap Box", costHintCents: 50 };
    const pricey: BoxSpec = { ...SMALL, id: "pricey", name: "Pricey Box", costHintCents: 5000 };

    const result = pack([pricey, cheap], cart({ small_tree: 2 }));
    expect(boxNames(result)).toEqual(["Cheap Box"]);
  });

  it("handles a zero cost hint without dividing by it", () => {
    const free: BoxSpec = { ...SMALL, costHintCents: 0 };
    const result = pack([free], cart({ small_tree: 4 }));

    expect(result.totalCostCents).toBe(0);
    expect(result.boxes).toHaveLength(2);
  });
});

describe("packing: scale", () => {
  it("solves a realistically large cart quickly and exactly", () => {
    const started = Date.now();
    const result = pack(BOXES, cart({ big_tree: 6, small_tree: 9 }));
    const elapsed = Date.now() - started;

    expect(result.exact).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    const packed = result.boxes.reduce((n, b) => n + b.contents.length, 0);
    expect(packed).toBe(15);
  });

  it("degrades gracefully rather than hanging on a very large cart", () => {
    const result = pack(BOXES, cart({ big_tree: 40, small_tree: 60 }));

    const packed = result.boxes.reduce((n, b) => n + b.contents.length, 0);
    expect(packed + result.unmatched.length).toBe(100);
  });

  it("never places more of a tag in a box than a combination permits", () => {
    const result = pack(BOXES, cart({ big_tree: 5, small_tree: 7 }));

    for (const box of result.boxes) {
      const counts: Record<string, number> = {};
      for (const unit of box.contents) counts[unit.tag] = (counts[unit.tag] ?? 0) + 1;

      const legal = box.box.loadouts.some((loadout) =>
        Object.entries(counts).every(([tag, n]) => (loadout.items[tag] ?? 0) >= n),
      );
      expect(legal).toBe(true);
    }
  });
});
