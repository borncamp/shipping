/**
 * Plug pricing: a flat, price-based rule instead of box packing.
 *
 * Plugs are seedlings in cell trays. Packing them into a box and asking UPS for
 * a published rate produced a number with little relation to what shipping them
 * costs, so the merchant's own rule replaces it -- a flat fee below a
 * merchandise threshold, free at or above it.
 *
 * Everything here is pure. The quote pipeline splits the cart, asks for a
 * charge, and leaves the plug charge outside the tier maths entirely: tiers
 * model how a UPS published rate drifts from the real label cost with distance,
 * and a flat fee has no published rate to drift from.
 */
import type { Settings } from "../config/repo.js";
import type { CarrierItem } from "../shopify/types.js";

export interface PlugCharge {
  /** Plug merchandise in the cart, in cents. Non-plug lines never count. */
  subtotalCents: number;
  /** What the customer is charged to ship the plugs. */
  chargeCents: number;
  /** True when the subtotal reached the free threshold. */
  freeThresholdMet: boolean;
  thresholdCents: number;
  flatRateCents: number;
}

/** Case- and whitespace-insensitive, the way tags are compared everywhere else. */
export function isPlugTag(tag: string | null, plugTag: string): boolean {
  if (!tag) return false;
  return tag.trim().toLowerCase() === plugTag.trim().toLowerCase();
}

/**
 * Plug merchandise total.
 *
 * Shopify sends `price` as the price of ONE unit in cents, so the line total is
 * price x quantity. Only plug lines are summed: $200 of trees next to $30 of
 * plugs still leaves the plug subtotal at $30, because the threshold is a
 * statement about plug volume, not order value.
 */
export function plugSubtotalCents(items: Array<{ price: number; quantity: number }>): number {
  return items.reduce(
    (total, item) =>
      total + Math.max(0, Math.round(Number(item.price) || 0)) * Math.max(0, Math.floor(Number(item.quantity) || 0)),
    0,
  );
}

export function plugCharge(
  items: Array<{ price: number; quantity: number }>,
  settings: Settings,
): PlugCharge {
  const subtotalCents = plugSubtotalCents(items);
  const thresholdCents = Math.max(0, Math.round(settings.plugFreeThresholdCents));
  const flatRateCents = Math.max(0, Math.round(settings.plugFlatRateCents));

  // At or above the threshold ships free. "$49.00 exactly is free" is the
  // boundary the merchant stated, so this is >= and not >.
  const freeThresholdMet = subtotalCents >= thresholdCents;

  return {
    subtotalCents,
    chargeCents: freeThresholdMet ? 0 : flatRateCents,
    freeThresholdMet,
    thresholdCents,
    flatRateCents,
  };
}

/** A cart split into the part UPS prices and the part the flat rule prices. */
export interface SplitCart<T> {
  plugItems: T[];
  woodyItems: T[];
}

/**
 * Partition shippable lines by whether their matched tag is the plug tag.
 *
 * Matching by the RESOLVED tag rather than the raw Shopify tags keeps the
 * existing precedence rules intact: a product carrying both `plug` and
 * `small_tree` resolves exactly as it does today and is priced as whichever one
 * precedence picks.
 */
export function splitCartByPlug<T>(
  items: Array<{ item: T; tag: string | null }>,
  plugTag: string,
): SplitCart<T> {
  const plugItems: T[] = [];
  const woodyItems: T[] = [];
  for (const { item, tag } of items) {
    if (isPlugTag(tag, plugTag)) plugItems.push(item);
    else woodyItems.push(item);
  }
  return { plugItems, woodyItems };
}

/**
 * Tag precedence with the plug tag guaranteed present.
 *
 * Precedence is derived from box loadouts, and plug pricing no longer needs a
 * box. If the merchant disables "Plug box 10x10x6" the tag would drop out of
 * precedence, `matchTag` would return null for a plug, and the item would
 * silently take the unmatched-tag path instead of being priced as a plug.
 * Appending rather than prepending means a product tagged both plug and woody
 * still resolves to the woody tag, as it does today.
 */
export function precedenceWithPlugTag(precedence: string[], plugTag: string): string[] {
  const present = precedence.some((tag) => isPlugTag(tag, plugTag));
  return present ? precedence : [...precedence, plugTag];
}

/** Plug lines from a raw Shopify payload, for the subtotal. */
export function plugLineTotals(
  items: CarrierItem[],
): Array<{ price: number; quantity: number }> {
  return items.map((item) => ({ price: item.price, quantity: item.quantity }));
}
