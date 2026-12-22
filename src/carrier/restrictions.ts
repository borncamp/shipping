/**
 * Where the store will ship at all, this time of year.
 *
 * Past a point in the season the store stops shipping to the far west and the
 * deep south: the excluded list is the western half plus the deep south, which
 * is a transit-time and heat boundary rather than anything about a particular
 * product. A tree in a 72-inch carton spends the same days in a truck as a tray
 * of plugs, so this gates every cart equally -- it is deliberately NOT a
 * plug-specific rule.
 *
 * Withholding rates, rather than charging more, is the intended behaviour: an
 * empty rate list sends Shopify to the store's own options, and if there are
 * none the customer cannot check out, which is the point.
 */
import type { Settings } from "../config/repo.js";
import { normalizeStateCode } from "./tiers.js";

/**
 * Why this destination is closed, or null when it is open.
 *
 * Returns a sentence rather than a boolean because the customer sees no rates at
 * all, and both the rate log and the quote tool need to be able to explain why
 * checkout looked empty.
 */
export function stateRestrictionBlock(
  destinationProvince: unknown,
  settings: Settings,
): string | null {
  if (!settings.stateRestrictionEnabled) return null;

  const state = normalizeStateCode(destinationProvince);
  const allowed = new Set(settings.allowedShippingStates.map(normalizeStateCode));
  if (state && allowed.has(state)) return null;

  return (
    `The seasonal shipping restriction is on and ${state || "an address with no state"} ` +
    `is outside the current shipping area, so nothing can ship there right now. ` +
    `Currently shipping to: ${[...allowed].sort().join(", ")}.`
  );
}
