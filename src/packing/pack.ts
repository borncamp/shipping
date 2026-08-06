import {
  type BoxSpec,
  type CartUnit,
  type Loadout,
  type PackOptions,
  type PackResult,
  type PackedBox,
  DEFAULT_PACK_OPTIONS,
  dimWeightLb,
} from "./types.js";

/**
 * Cost-minimizing packer.
 *
 * Given a cart and a set of boxes with permitted-combination tables, find the
 * cheapest multiset of (box, contents) assignments that covers every unit.
 *
 * The important property, and the reason this is a search rather than a
 * first-fit loop: leftover items must be able to spill into a *different, smaller*
 * box. With `big: [2 BigTree, 1 BigTree + 1 SmallTree]` and `small: [2 SmallTree]`,
 * a cart of 2 BigTree + 1 SmallTree has to come out as one big + one small, not
 * two bigs. No fixed box ordering gets that right in general.
 */

interface Placement {
  boxIndex: number;
  loadoutId: string;
  /** counts indexed by tag index */
  counts: number[];
  costCents: number;
}

interface SearchNode {
  costCents: number;
  /** Tie-breaker: at equal cost, fewer packages is always better to ship. */
  boxCount: number;
  placements: Placement[];
}

export function pack(
  boxes: BoxSpec[],
  units: CartUnit[],
  options: Partial<PackOptions> = {},
): PackResult {
  const opts: PackOptions = { ...DEFAULT_PACK_OPTIONS, ...options };
  const usableBoxes = boxes.filter((b) => b.loadouts.some((l) => totalQty(l) > 0));

  // Any tag with no home in any loadout can't be packed. The caller decides what
  // that means (own_box / ignore / error) via settings.unmatched_tag_behavior.
  const packableTags = new Set<string>();
  for (const box of usableBoxes) {
    for (const loadout of box.loadouts) {
      for (const tag of Object.keys(loadout.items)) packableTags.add(tag);
    }
  }

  const unmatched = units.filter((u) => !packableTags.has(u.tag));
  const packable = units.filter((u) => packableTags.has(u.tag));

  if (packable.length === 0) {
    return { boxes: [], unmatched, totalCostCents: 0, exact: true, nodesExplored: 0 };
  }

  // Canonical tag ordering. State is a count vector over these tags.
  const tags = [...new Set(packable.map((u) => u.tag))].sort();
  const tagIndex = new Map(tags.map((t, i) => [t, i]));

  // Units of the same tag are interchangeable for feasibility. For the weight cap
  // we use the HEAVIEST unit of each tag during the search, which is conservative:
  // whatever actual units we later assign weigh no more than what we checked.
  const unitsByTag: CartUnit[][] = tags.map(() => []);
  for (const u of packable) unitsByTag[tagIndex.get(u.tag)!]!.push(u);
  for (const list of unitsByTag) list.sort((a, b) => b.weightLb - a.weightLb);
  const maxUnitWeight = unitsByTag.map((list) => (list[0]?.weightLb ?? 0));

  const initial = tags.map((_, i) => unitsByTag[i]!.length);

  // Precompute every distinct placement available to each box, keyed by the
  // capped-fill it produces. Built lazily per state because the cap depends on
  // what remains.
  const boxDim = usableBoxes.map((b) => dimWeightLb(b, opts.dimDivisor));

  // How many (box, loadout) pairs can accept each tag. The search branches on the
  // scarcest tag first, which prunes hard.
  const optionCount = tags.map(() => 0);
  for (const box of usableBoxes) {
    for (const loadout of box.loadouts) {
      for (const tag of Object.keys(loadout.items)) {
        const i = tagIndex.get(tag);
        if (i !== undefined) optionCount[i]!++;
      }
    }
  }

  let nodesExplored = 0;
  let budgetExhausted = false;
  const memo = new Map<string, SearchNode | null>();

  function placementsFor(remaining: number[], pivot: number): Placement[] {
    const out: Placement[] = [];
    const seen = new Set<string>();

    for (let bi = 0; bi < usableBoxes.length; bi++) {
      const box = usableBoxes[bi]!;
      for (const loadout of box.loadouts) {
        const pivotTag = tags[pivot]!;
        if (!(pivotTag in loadout.items)) continue;

        // Cap the loadout by what's actually left in the cart.
        const capped = tags.map((t, i) => {
          const allowed = loadout.items[t] ?? 0;
          return Math.min(allowed, remaining[i]!);
        });
        if (capped[pivot]! === 0) continue;

        for (const counts of enumerateSubsets(capped, pivot, box, maxUnitWeight)) {
          const key = `${bi}|${counts.join(",")}`;
          if (seen.has(key)) continue;
          seen.add(key);

          let contentLb = 0;
          for (let i = 0; i < counts.length; i++) contentLb += counts[i]! * maxUnitWeight[i]!;
          out.push({
            boxIndex: bi,
            loadoutId: loadout.id,
            counts,
            costCents: boxCostCents(box, boxDim[bi]!, contentLb, opts),
          });
        }
      }
    }
    return out;
  }

  function solve(remaining: number[]): SearchNode | null {
    if (remaining.every((c) => c === 0)) return { costCents: 0, boxCount: 0, placements: [] };

    const key = remaining.join(",");
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    if (nodesExplored >= opts.nodeBudget) {
      budgetExhausted = true;
      return null;
    }
    nodesExplored++;

    // Branch on the scarcest remaining tag.
    let pivot = -1;
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i]! === 0) continue;
      if (pivot === -1 || optionCount[i]! < optionCount[pivot]!) pivot = i;
    }
    if (pivot === -1) return { costCents: 0, boxCount: 0, placements: [] };

    let best: SearchNode | null = null;

    for (const placement of placementsFor(remaining, pivot)) {
      const next = remaining.slice();
      for (let i = 0; i < next.length; i++) next[i]! -= placement.counts[i]!;

      const sub = solve(next);
      if (sub === null) continue;

      const cost = placement.costCents + sub.costCents;
      const boxCount = sub.boxCount + 1;
      const better =
        best === null ||
        cost < best.costCents ||
        (cost === best.costCents && boxCount < best.boxCount);

      if (better) {
        best = { costCents: cost, boxCount, placements: [placement, ...sub.placements] };
      }
    }

    memo.set(key, best);
    return best;
  }

  let solution = solve(initial);

  // Either the budget ran out mid-search, or the loadout table genuinely can't
  // cover this cart (a weight cap blocking every option, say). Greedy is a
  // best-effort answer in both cases.
  if (solution === null || budgetExhausted) {
    const greedy = greedyPack(usableBoxes, boxDim, tags, initial, maxUnitWeight, opts);
    if (greedy !== null) {
      return {
        ...materialize(greedy, usableBoxes, tags, unitsByTag, opts, boxDim),
        unmatched,
        exact: false,
        nodesExplored,
      };
    }
  }

  if (solution === null) {
    // Nothing can hold these. Treat them the same as tags with no home.
    return {
      boxes: [],
      unmatched: [...unmatched, ...packable],
      totalCostCents: 0,
      exact: true,
      nodesExplored,
    };
  }

  return {
    ...materialize(solution, usableBoxes, tags, unitsByTag, opts, boxDim),
    unmatched,
    exact: !budgetExhausted,
    nodesExplored,
  };
}

/**
 * All feasible sub-multisets of `capped` that include at least one pivot unit.
 *
 * Deliberately does NOT drop under-filled subsets. It is tempting to keep only
 * maximal fills on the reasoning that leftovers just need another box, but that
 * is wrong: filling a box to its limit can consume an item that is worth more
 * in a different box.
 *
 * Concretely, with loadouts {BigTree:2, SmallTree:3} and {BigTree:1, Sapling:2},
 * the only home for a Sapling also takes a BigTree. Forcing that box to be full
 * strands BigTrees that belong in the SmallTree box, and the packing comes out
 * more expensive than a naive greedy fill. Every under-fill has to stay on the
 * table; the cost search discards the bad ones.
 */
function enumerateSubsets(
  capped: number[],
  pivot: number,
  box: BoxSpec,
  maxUnitWeight: number[],
): number[][] {
  const combos = capped.reduce((acc, c) => acc * (c + 1), 1);

  // Pathological loadout: skip enumeration and shrink the maximal fill until it fits.
  if (combos > 512) {
    const counts = capped.slice();
    while (!fitsWeight(counts, box, maxUnitWeight)) {
      let heaviest = -1;
      for (let i = 0; i < counts.length; i++) {
        if (i === pivot || counts[i]! === 0) continue;
        if (heaviest === -1 || maxUnitWeight[i]! > maxUnitWeight[heaviest]!) heaviest = i;
      }
      if (heaviest === -1) {
        if (counts[pivot]! <= 1) return [];
        counts[pivot]!--;
      } else {
        counts[heaviest]!--;
      }
    }
    return counts[pivot]! > 0 ? [counts] : [];
  }

  const feasible: number[][] = [];
  const counts = new Array<number>(capped.length).fill(0);

  const walk = (i: number): void => {
    if (i === capped.length) {
      if (counts[pivot]! === 0) return;
      if (!fitsWeight(counts, box, maxUnitWeight)) return;
      feasible.push(counts.slice());
      return;
    }
    for (let c = 0; c <= capped[i]!; c++) {
      counts[i] = c;
      walk(i + 1);
    }
    counts[i] = 0;
  };
  walk(0);

  return feasible;
}

function fitsWeight(counts: number[], box: BoxSpec, maxUnitWeight: number[]): boolean {
  if (box.maxWeightLb === null) return true;
  let lb = box.tareWeightLb;
  for (let i = 0; i < counts.length; i++) lb += counts[i]! * maxUnitWeight[i]!;
  return lb <= box.maxWeightLb;
}

function boxCostCents(
  box: BoxSpec,
  dimLb: number,
  contentLb: number,
  opts: PackOptions,
): number {
  if (box.costHintCents !== null) return box.costHintCents;
  const billable = Math.max(contentLb + box.tareWeightLb, dimLb);
  return Math.round((billable + opts.perBoxPenaltyLb) * opts.centsPerLb);
}

/** Repeatedly take the placement with the best cost-per-unit-removed. */
function greedyPack(
  boxes: BoxSpec[],
  boxDim: number[],
  tags: string[],
  initial: number[],
  maxUnitWeight: number[],
  opts: PackOptions,
): SearchNode | null {
  const remaining = initial.slice();
  const placements: Placement[] = [];
  let total = 0;

  while (remaining.some((c) => c > 0)) {
    let best: Placement | null = null;
    let bestRatio = Infinity;

    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]!;
      for (const loadout of box.loadouts) {
        const capped = tags.map((t, i) => Math.min(loadout.items[t] ?? 0, remaining[i]!));
        const counts = capped.slice();
        while (counts.some((c) => c > 0) && !fitsWeight(counts, box, maxUnitWeight)) {
          let heaviest = -1;
          for (let i = 0; i < counts.length; i++) {
            if (counts[i]! === 0) continue;
            if (heaviest === -1 || maxUnitWeight[i]! > maxUnitWeight[heaviest]!) heaviest = i;
          }
          counts[heaviest!]!--;
        }

        const removed = counts.reduce((a, b) => a + b, 0);
        if (removed === 0) continue;

        let contentLb = 0;
        for (let i = 0; i < counts.length; i++) contentLb += counts[i]! * maxUnitWeight[i]!;
        const cost = boxCostCents(box, boxDim[bi]!, contentLb, opts);
        const ratio = cost / removed;
        if (ratio < bestRatio) {
          bestRatio = ratio;
          best = { boxIndex: bi, loadoutId: loadout.id, counts, costCents: cost };
        }
      }
    }

    if (best === null) return null;
    for (let i = 0; i < remaining.length; i++) remaining[i]! -= best.counts[i]!;
    total += best.costCents;
    placements.push(best);
  }

  return { costCents: total, boxCount: placements.length, placements };
}

/**
 * Turn abstract tag counts back into concrete units. Heaviest units go first so
 * that the weight cap, which the search checked against the heaviest unit per
 * tag, still holds.
 */
function materialize(
  solution: SearchNode,
  boxes: BoxSpec[],
  tags: string[],
  unitsByTag: CartUnit[][],
  opts: PackOptions,
  boxDim: number[],
): { boxes: PackedBox[]; totalCostCents: number } {
  const pools = unitsByTag.map((list) => list.slice());
  const packed: PackedBox[] = [];
  let total = 0;

  for (const placement of solution.placements) {
    const box = boxes[placement.boxIndex]!;
    const contents: CartUnit[] = [];
    for (let i = 0; i < placement.counts.length; i++) {
      for (let n = 0; n < placement.counts[i]!; n++) {
        const unit = pools[i]!.shift();
        if (unit) contents.push(unit);
      }
    }

    const weightLb =
      box.tareWeightLb + contents.reduce((sum, u) => sum + u.weightLb, 0);
    const billableWeightLb = Math.max(weightLb, boxDim[placement.boxIndex]!);
    const costCents =
      box.costHintCents !== null
        ? box.costHintCents
        : Math.round((billableWeightLb + opts.perBoxPenaltyLb) * opts.centsPerLb);

    packed.push({
      box,
      loadoutId: placement.loadoutId,
      contents,
      weightLb: round2(weightLb),
      billableWeightLb: round2(billableWeightLb),
      costCents,
    });
    total += costCents;
  }

  // Deterministic output: biggest boxes first, then by name.
  packed.sort(
    (a, b) =>
      b.billableWeightLb - a.billableWeightLb || a.box.name.localeCompare(b.box.name),
  );

  return { boxes: packed, totalCostCents: total };
}

function totalQty(loadout: Loadout): number {
  return Object.values(loadout.items).reduce((a, b) => a + b, 0);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Expand Shopify line-item quantities into one CartUnit per physical item. */
export function expandUnits(
  lines: Array<{ ref: string; tag: string; quantity: number; weightLb: number }>,
): CartUnit[] {
  const units: CartUnit[] = [];
  for (const line of lines) {
    for (let i = 0; i < line.quantity; i++) {
      units.push({ ref: `${line.ref}#${i + 1}`, tag: line.tag, weightLb: line.weightLb });
    }
  }
  return units;
}
