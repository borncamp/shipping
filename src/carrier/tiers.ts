/**
 * Destination-based pricing tiers.
 *
 * Shopify sends the destination state as a two-letter code in
 * `rate.destination.province`, and the tier it falls in decides how much of the
 * UPS published rate the customer is charged. Everything here is pure: the rows
 * come from `getPricingTiers`.
 */
import type { PricingTier, PricingTierInput } from "../config/repo.js";

/** What actually got applied to a quote, for the rate log and the test screen. */
export interface AppliedTier {
  id: number;
  name: string;
  percentAdjust: number;
  flatAdjustCents: number;
}

/**
 * A state code as stored and compared: trimmed and uppercased.
 *
 * Shopify is consistent about sending "NY", but the admin editor is typed by
 * hand and the Test Rate form is free text, so " ny " has to mean the same
 * thing as "NY" or a merchant silently gets the no-tier fallback.
 */
export function normalizeStateCode(value: unknown): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

/**
 * The tier covering `province`, or null when no tier claims it.
 *
 * Null is the ordinary answer for AK, HI and every non-US destination, and the
 * caller falls back to the service's own adjustment.
 */
export function findTierForState(
  tiers: PricingTier[],
  province: unknown,
): PricingTier | null {
  const state = normalizeStateCode(province);
  if (!state) return null;

  for (const tier of tiers) {
    for (const candidate of tier.states) {
      if (normalizeStateCode(candidate) === state) return tier;
    }
  }
  return null;
}

export function toAppliedTier(tier: PricingTier | null): AppliedTier | null {
  if (!tier) return null;
  return {
    id: tier.id,
    name: tier.name,
    percentAdjust: tier.percentAdjust,
    flatAdjustCents: tier.flatAdjustCents,
  };
}

/**
 * Reject a tier table that cannot price a shipment unambiguously.
 *
 * The schema's primary key already refuses a state in two tiers, but it would
 * refuse it as an opaque constraint failure halfway through a save. Naming both
 * tiers up front is the difference between a fixable message and a mystery.
 *
 * Returns the problems, empty when the table is sound.
 */
export function validatePricingTiers(tiers: PricingTierInput[]): string[] {
  const errors: string[] = [];
  const seenNames = new Set<string>();
  const stateOwner = new Map<string, string>();

  for (const tier of tiers) {
    const name = String(tier.name ?? "").trim();
    if (!name) {
      errors.push("Every tier needs a name.");
      continue;
    }

    const key = name.toLowerCase();
    if (seenNames.has(key)) errors.push(`Two tiers are both called "${name}".`);
    seenNames.add(key);

    if (!Number.isFinite(Number(tier.percentAdjust))) {
      errors.push(`"${name}" has a non-numeric adjustment.`);
    }

    for (const raw of tier.states ?? []) {
      const state = normalizeStateCode(raw);
      if (!state) continue;
      if (!/^[A-Z]{2}$/.test(state)) {
        errors.push(`"${name}": "${String(raw).trim()}" is not a two-letter state code.`);
        continue;
      }
      const owner = stateOwner.get(state);
      // Listing a state twice inside one tier is a typo, not a conflict: the
      // save dedupes it. Two different tiers is the ambiguity worth refusing.
      if (owner !== undefined && owner !== name) {
        errors.push(`${state} is in both "${owner}" and "${name}".`);
      } else {
        stateOwner.set(state, name);
      }
    }
  }

  return [...new Set(errors)];
}
