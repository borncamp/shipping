/**
 * Pure types for the packing engine.
 *
 * Nothing in src/packing/ may import fetch, D1, or any Workers global. The engine
 * is the most valuable part of this app and stays portable and unit-testable.
 */

/**
 * One PERMITTED COMBINATION of box contents, e.g. `{ BigTree: 2 }` or
 * `{ BigTree: 1, SmallTree: 1 }`.
 *
 * Loadouts are MAXIMAL. The packer automatically allows any subset of a listed
 * loadout, so you never enumerate partial fills. The flip side: a mix is only
 * legal if some loadout actually contains it. Listing `{ SmallTree: 3 }` and
 * `{ BigTree: 1, SmallTree: 1 }` does NOT permit `{ BigTree: 1, SmallTree: 2 }`.
 */
export interface Loadout {
  id: string;
  label?: string;
  /** tag -> maximum quantity of that tag in this combination */
  items: Readonly<Record<string, number>>;
}

export interface BoxSpec {
  id: string;
  name: string;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  /** Box + dunnage. Added to the weight of every package using this box. */
  tareWeightLb: number;
  /** Hard cap. null means only the loadout table constrains this box. */
  maxWeightLb: number | null;
  /**
   * Overrides the dimensional-weight cost proxy. Set this to roughly what this
   * box costs to ship, in cents, when the proxy ranks your boxes badly.
   */
  costHintCents: number | null;
  loadouts: Loadout[];
  /**
   * False when a pricing rule sets this box's price instead of UPS.
   *
   * Such a box is kept out of the UPS request: UPS prices a shipment as one
   * total across all packages, so leaving it in would fold its cost into that
   * total and then charge it again by rule.
   */
  upsPriced?: boolean;
}

/** One physical item to be packed. Cart quantities are expanded into one unit each. */
export interface CartUnit {
  /** Stable identifier for reporting; not used by the search. */
  ref: string;
  tag: string;
  weightLb: number;
}

export interface PackedBox {
  box: BoxSpec;
  /** The loadout whose subset these contents are. */
  loadoutId: string;
  contents: CartUnit[];
  /** Contents + tare. */
  weightLb: number;
  /** What UPS will actually bill on: max(actual, dimensional). */
  billableWeightLb: number;
  costCents: number;
}

export interface PackResult {
  boxes: PackedBox[];
  /** Units whose tag appears in no loadout of any enabled box. */
  unmatched: CartUnit[];
  totalCostCents: number;
  /** false when the node budget was exhausted and the greedy fallback ran. */
  exact: boolean;
  nodesExplored: number;
}

export interface PackOptions {
  /**
   * Search node cap. Exceeding it abandons the exact search and falls back to
   * greedy, with `exact: false` on the result.
   */
  nodeBudget: number;
  /**
   * Added to every box's billable weight so that, all else equal, fewer boxes
   * wins. Expressed in pounds.
   */
  perBoxPenaltyLb: number;
  /** Converts the lb-based cost proxy into the same cents unit as costHintCents. */
  centsPerLb: number;
  /** UPS dimensional divisor for domestic shipments. */
  dimDivisor: number;
}

export const DEFAULT_PACK_OPTIONS: PackOptions = {
  nodeBudget: 200_000,
  perBoxPenaltyLb: 5,
  centsPerLb: 100,
  dimDivisor: 139,
};

export function dimWeightLb(box: BoxSpec, dimDivisor: number): number {
  return (box.lengthIn * box.widthIn * box.heightIn) / dimDivisor;
}
