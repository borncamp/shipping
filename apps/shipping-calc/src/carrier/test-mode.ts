import type { CarrierAddress } from "../shopify/types.js";

/**
 * Does this checkout belong to whoever is testing?
 *
 * Matched against several address fields rather than just the name, because
 * Shopify does not always populate `name` on a rate request — early in checkout,
 * or for cart-level rate estimates, it can be null. Accepting the keyword
 * anywhere in the address means there is always somewhere to type it.
 *
 * Matching is case-insensitive and substring-based, so "biggles mcgoo jr" works.
 */
export function testKeywordMatches(
  destination: CarrierAddress,
  keyword: string,
): boolean {
  const needle = keyword.trim().toLowerCase();
  if (!needle) return false;

  const fields = [
    destination.name,
    destination.company_name,
    destination.address1,
    destination.address2,
    destination.address3,
  ];

  return fields.some(
    (value) => typeof value === "string" && value.toLowerCase().includes(needle),
  );
}
