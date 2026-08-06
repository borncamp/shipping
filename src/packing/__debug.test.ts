import { describe, it } from "vitest";
import { pack } from "./pack.js";
import type { BoxSpec, CartUnit, Loadout } from "./types.js";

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
const TAGS = ["BigTree", "SmallTree", "Shrub", "Sapling"];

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
    for (let n = 0; n < quantity; n++) units.push({ ref: `${line}-${n}`, tag, weightLb });
  }
  return units;
}

describe("debug", () => {
  it("dumps seed 20167", () => {
    const random = rng(20167);
    const boxes = randomBoxes(random);
    const units = randomCart(random);

    const exact = pack(boxes, units);
    const greedy = pack(boxes, units, { nodeBudget: 0 });

    console.log("BOXES:", JSON.stringify(boxes, null, 1));
    const counts: Record<string, number> = {};
    for (const u of units) counts[u.tag] = (counts[u.tag] ?? 0) + 1;
    console.log("CART counts:", counts);
    console.log("CART weights:", units.map((u) => `${u.tag}:${u.weightLb}`).join(" "));

    const show = (label: string, r: typeof exact) =>
      console.log(
        label,
        r.totalCostCents,
        "unmatched", r.unmatched.length,
        JSON.stringify(
          r.boxes.map((b) => ({
            box: b.box.id,
            lo: b.loadoutId,
            c: b.contents.map((u) => u.tag),
            w: b.weightLb,
            bill: b.billableWeightLb,
            cost: b.costCents,
          })),
        ),
      );
    show("EXACT ", exact);
    show("GREEDY", greedy);
  });
});
