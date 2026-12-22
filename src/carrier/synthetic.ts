/**
 * Building a carrier-service request that Shopify did not send.
 *
 * The admin Test Rate screen and the MCP `quote` tool both ask "what would
 * checkout charge for this cart to this address" without a real checkout. Both
 * need the payload to be shaped exactly as Shopify shapes it, because the whole
 * value of the answer is that it went through the same pipeline.
 *
 * A line may name a `tag` or a `productId`:
 *
 *   tag       -- a pseudo-product is synthesised and the tag pre-resolved, so no
 *                product has to exist. This is how you price a hypothetical.
 *   productId -- a real Shopify product id, whose tags are resolved the way the
 *                callback resolves them, from the local cache and then Shopify.
 */
import { type CarrierItem, type CarrierRateRequest } from "../shopify/types.js";
import type { Settings } from "../config/repo.js";

/** Shopify sends weights in grams; humans and this app's UI think in pounds. */
export const GRAMS_PER_LB = 453.59237;

export interface SyntheticItem {
  /** A shipping tag, for pricing a hypothetical product. */
  tag?: string;
  /** A real Shopify product id, to use that product's actual tags. */
  productId?: string | number;
  quantity: number;
  weightLb: number;
  /** Line price in cents. Does not affect rating; carried for realism. */
  priceCents?: number;
}

export interface SyntheticAddress {
  state?: string;
  zip?: string;
  city?: string;
  address1?: string;
  country?: string;
  /** A company name makes UPS treat the address as commercial. */
  company?: string;
  residential?: boolean;
}

export interface SyntheticRequest {
  payload: CarrierRateRequest;
  /** Tags to pre-resolve, so tag-named lines need no real product. */
  presetTags: Map<string, string[]>;
}

/**
 * Turn a cart and one destination into a request plus its preset tags.
 *
 * The origin falls back to the stored override. It is deliberately not defaulted
 * to a hardcoded address: a silent default would make these quotes disagree with
 * checkout the day the warehouse moves, and `quoteShipment` already reports an
 * incomplete origin with the fix named.
 */
export function buildSyntheticRequest(
  items: SyntheticItem[],
  destination: SyntheticAddress,
  settings: Settings,
  origin?: SyntheticAddress,
  currency = "USD",
): SyntheticRequest {
  const presetTags = new Map<string, string[]>();

  const carrierItems: CarrierItem[] = items.map((item, index) => {
    // A tag-named line gets a pseudo-product id that nothing else can collide
    // with; a product-named line keeps its real id so the normal tag lookup runs.
    const productId =
      item.productId !== undefined && item.productId !== null
        ? String(item.productId)
        : `synthetic-${index}`;

    if (item.tag) presetTags.set(productId, [item.tag]);

    const label = item.tag ?? `product ${productId}`;
    return {
      name: `${label} (quote)`,
      sku: item.tag ?? null,
      quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)),
      grams: Math.round(Math.max(0, Number(item.weightLb) || 0) * GRAMS_PER_LB),
      price: Math.round(Number(item.priceCents) || 0),
      vendor: null,
      requires_shipping: true,
      taxable: true,
      fulfillment_service: null,
      properties: null,
      // CarrierItem types this as a number because that is what Shopify sends.
      // A synthetic id is a string, and nothing downstream does arithmetic on it.
      product_id: productId as unknown as number,
      variant_id: index,
    };
  });

  return {
    payload: {
      rate: {
        origin: {
          country: origin?.country ?? settings.origin.country ?? "US",
          postal_code: origin?.zip ?? settings.origin.postalCode ?? "",
          province: origin?.state ?? settings.origin.province ?? "",
          city: origin?.city ?? settings.origin.city ?? "",
          address1: origin?.address1 ?? settings.origin.address1 ?? "",
        },
        destination: {
          country: destination.country ?? "US",
          postal_code: destination.zip ?? "",
          province: destination.state ?? "",
          city: destination.city ?? "",
          address1: destination.address1 ?? "",
          // Only a company name forces commercial treatment. `residential: true`
          // is the default behaviour, so it needs no company to be absent.
          company_name:
            destination.company ?? (destination.residential === false ? "Commercial" : null),
        },
        items: carrierItems,
        currency,
      },
    },
    presetTags,
  };
}
