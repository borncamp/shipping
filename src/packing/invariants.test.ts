import { describe, expect, it } from "vitest";
import { pack } from "./pack.js";
import type { BoxSpec, CartUnit, Loadout, PackResult } from "./types.js";

/**
 * Randomised invariant tests.
 *
 * The example-based tests in pack.test.ts pin down the behaviour we designed
 * for. These check the properties that must hold for *every* input, because in
 * season a wrong answer costs real money and there is no time to debug it.
 *
 * The generator is seeded, so a failure is reproducible: the seed is printed in
 * the assertion message.
 */

/** Deterministic PRNG (mulberry32) so failures can be replayed. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TAGS = ["big_tree", "small_tree", "big_shrub", "plug"];

function randomBoxes(random: () => number): BoxSpec[] {
  const count = 1 + Math.floor(random() * 3);

  return Array.from({ length: count }, (_, index) => {
    const loadoutCount = 1 + Math.floor(random() * 3);
    const loadouts: Loadout[] = Array.from({ length: loadoutCount }, (_, li) => {
      const tagCount = 1 + Math.floor(random() * 2);
      const items: Record<string, number> = {};
      for (let t = 0; t < tagCount; t++) {
        const tag = TAGS[Math.floor(random() * TAGS.length)]!;
        items[tag] = 1 + Math.floor(random() * 3);
      }
      return { id: `b${index}-l${li}`, items };
    });

    const capped = random() < 0.3;
    return {
      id: `box-${index}`,
      name: `Box ${index}`,
      lengthIn: 12 + Math.floor(random() * 84),
      widthIn: 6 + Math.floor(random() * 12),
      heightIn: 6 + Math.floor(random() * 12),
      tareWeightLb: Math.floor(random() * 3),
      maxWeightLb: capped ? 5 + Math.floor(random() * 60) : null,
      costHintCents: random() < 0.2 ? Math.floor(random() * 5000) : null,
      loadouts,
    };
  });
}

function randomCart(random: () => number): CartUnit[] {
  const lines = 1 + Math.floor(random() * 4);
  const units: CartUnit[] = [];

  for (let line = 0; line < lines; line++) {
    const tag = TAGS[Math.floor(random() * TAGS.length)]!;
    const quantity = 1 + Math.floor(random() * 6);
    const weightLb = Math.round(random() * 200) / 10;
    for (let n = 0; n < quantity; n++) {
      units.push({ ref: `${line}-${n}`, tag, weightLb });
    }
  }
  return units;
}

/** Every property the packer must satisfy, checked together. */
function checkInvariants(boxes: BoxSpec[], units: CartUnit[], result: PackResult, seed: number) {
  const context = `seed ${seed}`;

  // 1. Conservation: every unit is either packed or reported unmatched, exactly once.
  const packedRefs = result.boxes.flatMap((b) => b.contents.map((u) => u.ref));
  const unmatchedRefs = result.unmatched.map((u) => u.ref);
  const allRefs = [...packedRefs, ...unmatchedRefs].sort();

  expect(new Set(allRefs).size, `${context}: a unit was duplicated`).toBe(allRefs.length);
  expect(allRefs, `${context}: units were lost`).toEqual(
    units.map((u) => u.ref).sort(),
  );

  for (const packed of result.boxes) {
    const counts: Record<string, number> = {};
    for (const unit of packed.contents) counts[unit.tag] = (counts[unit.tag] ?? 0) + 1;

    // 2. Legality: contents are a subset of at least one permitted combination.
    const legal = packed.box.loadouts.some((loadout) =>
      Object.entries(counts).every(([tag, n]) => (loadout.items[tag] ?? 0) >= n),
    );
    expect(legal, `${context}: illegal contents ${JSON.stringify(counts)}`).toBe(true);

    // 3. No empty boxes -- an empty package would still be rated and charged.
    expect(packed.contents.length, `${context}: empty box emitted`).toBeGreaterThan(0);

    // 4. Weight cap respected, including tare.
    if (packed.box.maxWeightLb !== null) {
      expect(packed.weightLb, `${context}: over weight cap`).toBeLessThanOrEqual(
        packed.box.maxWeightLb + 1e-6,
      );
    }

    // 5. Reported weight matches contents plus tare.
    const expected =
      packed.box.tareWeightLb + packed.contents.reduce((sum, u) => sum + u.weightLb, 0);
    expect(packed.weightLb, `${context}: weight mismatch`).toBeCloseTo(expected, 1);

    // 6. Billable weight is never below actual -- UPS bills the greater of the two.
    expect(packed.billableWeightLb, `${context}: billable below actual`).toBeGreaterThanOrEqual(
      packed.weightLb - 1e-6,
    );

    // 7. The box used is one that was offered.
    expect(boxes.some((b) => b.id === packed.box.id), `${context}: unknown box`).toBe(true);
  }

  // 8. Total cost is the sum of the parts.
  const summed = result.boxes.reduce((total, b) => total + b.costCents, 0);
  expect(result.totalCostCents, `${context}: cost mismatch`).toBe(summed);

  // 9. Costs are never negative.
  expect(result.totalCostCents, `${context}: negative cost`).toBeGreaterThanOrEqual(0);
}

describe("packing invariants over random configurations", () => {
  it("holds for 400 random box tables and carts", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const random = rng(seed);
      const boxes = randomBoxes(random);
      const units = randomCart(random);

      const result = pack(boxes, units);
      checkInvariants(boxes, units, result, seed);
    }
  });

  it("holds when the search is forced onto the greedy fallback", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed + 10_000);
      const boxes = randomBoxes(random);
      const units = randomCart(random);

      const result = pack(boxes, units, { nodeBudget: 0 });
      checkInvariants(boxes, units, result, seed + 10_000);
    }
  });

  it("is deterministic: the same input always gives the same packing", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const build = () => {
        const random = rng(seed);
        return { boxes: randomBoxes(random), units: randomCart(random) };
      };

      const a = build();
      const b = build();
      const first = pack(a.boxes, a.units);
      const second = pack(b.boxes, b.units);

      expect(
        second.boxes.map((x) => [x.box.id, x.contents.map((u) => u.ref)]),
        `seed ${seed}: packing was not deterministic`,
      ).toEqual(first.boxes.map((x) => [x.box.id, x.contents.map((u) => u.ref)]));
      expect(second.totalCostCents).toBe(first.totalCostCents);
    }
  });

  it("never costs more than the greedy fallback for the same input", () => {
    // The exact search is only worth its complexity if it actually wins.
    for (let seed = 1; seed <= 200; seed++) {
      const build = () => {
        const random = rng(seed + 20_000);
        return { boxes: randomBoxes(random), units: randomCart(random) };
      };

      const a = build();
      const b = build();
      const exact = pack(a.boxes, a.units);
      const greedy = pack(b.boxes, b.units, { nodeBudget: 0 });

      if (exact.unmatched.length !== greedy.unmatched.length) continue;
      expect(
        exact.totalCostCents,
        `seed ${seed + 20_000}: exact search lost to greedy`,
      ).toBeLessThanOrEqual(greedy.totalCostCents);
    }
  });

  it("adding an item never reduces the number of boxes", () => {
    // Monotonicity: a bigger cart cannot ship in fewer boxes. A violation would
    // mean the search is returning a non-optimal or invalid packing.
    for (let seed = 1; seed <= 150; seed++) {
      const random = rng(seed + 30_000);
      const boxes = randomBoxes(random);
      const units = randomCart(random);
      if (units.length === 0) continue;

      const smaller = pack(boxes, units.slice(0, -1));
      const larger = pack(boxes, units);

      if (smaller.unmatched.length > 0 || larger.unmatched.length > 0) continue;
      expect(
        larger.boxes.length,
        `seed ${seed + 30_000}: adding an item reduced the box count`,
      ).toBeGreaterThanOrEqual(smaller.boxes.length);
    }
  });
});
