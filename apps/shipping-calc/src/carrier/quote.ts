import type { Settings, ServiceConfig } from "../config/repo.js";
import { tagPrecedence } from "../config/repo.js";
import { pack } from "../packing/pack.js";
import type { BoxSpec, CartUnit, PackResult } from "../packing/types.js";
import type { AdminClient } from "../shopify/admin.js";
import { matchTag, resolveProductTags } from "../shopify/tags.js";
import {
  type CarrierAddress,
  type CarrierRate,
  type CarrierRateRequest,
  toCarrierDate,
} from "../shopify/types.js";
import { getUpsToken } from "../ups/oauth.js";
import {
  buildRateRequest,
  fetchUpsRates,
  type UpsAddress,
  type UpsPackage,
  type UpsRate,
} from "../ups/rating.js";

const GRAMS_PER_LB = 453.59237;

export interface QuoteDeps {
  db: D1Database;
  shopId: number;
  settings: Settings;
  boxes: BoxSpec[];
  services: ServiceConfig[];
  adminClient: AdminClient | null;
  upsClientId: string;
  upsClientSecret: string;
  /**
   * Pre-resolved product tags, keyed by product id. Lets the admin Test Rate
   * screen quote a hypothetical cart of tags without real products existing.
   */
  presetTags?: Map<string, string[]>;
  /** Budget for the UPS call. Shopify's overall limit is 10s. */
  upsTimeoutMs?: number;
}

export interface QuoteResult {
  rates: CarrierRate[];
  packing: PackResult;
  packages: UpsPackage[];
  upsRates: UpsRate[];
  fallbackUsed: boolean;
  warnings: string[];
  error?: string;
  durationMs: number;
}

export async function quoteShipment(
  deps: QuoteDeps,
  payload: CarrierRateRequest,
): Promise<QuoteResult> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  const { settings, boxes, services } = deps;

  const shippableItems = payload.rate.items.filter((item) => item.requires_shipping);
  const precedence = tagPrecedence(boxes);

  // --- resolve tags ---------------------------------------------------------
  const productIds = shippableItems
    .map((item) => (item.product_id === null ? null : String(item.product_id)))
    .filter((id): id is string => id !== null);

  const tagsByProduct = new Map<string, string[]>(deps.presetTags ?? []);
  try {
    const needed = productIds.filter((id) => !tagsByProduct.has(id));
    const looked = await resolveProductTags(
      deps.db,
      deps.shopId,
      needed,
      deps.adminClient,
    );
    for (const [id, tags] of looked) tagsByProduct.set(id, tags);
  } catch (error) {
    // A tag lookup failure shouldn't take checkout down; items fall through to
    // the unmatched path, which the merchant configures.
    warnings.push(`Tag lookup failed: ${(error as Error).message}`);
  }

  // --- expand to units ------------------------------------------------------
  const units: CartUnit[] = [];
  const untagged: CartUnit[] = [];

  for (const [index, item] of shippableItems.entries()) {
    const productId = item.product_id === null ? "" : String(item.product_id);
    const productTags = tagsByProduct.get(productId) ?? [];
    const tag = matchTag(productTags, precedence);
    const weightLb = Math.max(0, item.grams) / GRAMS_PER_LB;

    for (let n = 0; n < Math.max(0, item.quantity); n++) {
      const unit: CartUnit = {
        ref: `${item.variant_id ?? item.sku ?? index}#${n + 1}`,
        tag: tag ?? `__untagged:${item.name}`,
        weightLb,
      };
      if (tag) units.push(unit);
      else untagged.push(unit);
    }
  }

  if (untagged.length > 0) {
    warnings.push(
      `${untagged.length} item(s) carry no configured tag; applying "${settings.unmatchedTagBehavior}".`,
    );
    if (settings.unmatchedTagBehavior === "error") {
      return {
        rates: [],
        packing: emptyPacking(untagged),
        packages: [],
        upsRates: [],
        fallbackUsed: false,
        warnings,
        error: "Cart contains items with no configured packing tag",
        durationMs: Date.now() - startedAt,
      };
    }
  }

  // --- pack -----------------------------------------------------------------
  const packing = pack(boxes, units);
  if (!packing.exact) {
    warnings.push("Packing search hit its node budget; used the greedy fallback.");
  }

  const packages: UpsPackage[] = packing.boxes.map((packed) => ({
    lengthIn: packed.box.lengthIn,
    widthIn: packed.box.widthIn,
    heightIn: packed.box.heightIn,
    weightLb: packed.weightLb,
  }));

  // Items the loadout table can't place, plus items with no configured tag.
  const strays = [...packing.unmatched, ...untagged];
  if (strays.length > 0 && settings.unmatchedTagBehavior === "own_box") {
    const fallbackBox = smallestBox(boxes);
    if (fallbackBox) {
      for (const stray of strays) {
        packages.push({
          lengthIn: fallbackBox.lengthIn,
          widthIn: fallbackBox.widthIn,
          heightIn: fallbackBox.heightIn,
          weightLb: fallbackBox.tareWeightLb + stray.weightLb,
        });
      }
      warnings.push(
        `${strays.length} item(s) shipped in their own "${fallbackBox.name}" as a fallback.`,
      );
    } else {
      warnings.push("No box available for unmatched items; they were omitted.");
    }
  }

  if (packages.length === 0) {
    return {
      rates: [],
      packing,
      packages,
      upsRates: [],
      fallbackUsed: false,
      warnings,
      error: "Nothing to ship after packing",
      durationMs: Date.now() - startedAt,
    };
  }

  // --- rate with UPS --------------------------------------------------------
  const origin = mergeOrigin(payload.rate.origin, settings);
  const destination = toUpsAddress(payload.rate.destination, settings.residentialDefault);

  let upsRates: UpsRate[] = [];
  // Catch a blank address before spending a UPS round trip on it. UPS answers
  // with "111535: Invalid Origin Postal Code and City", which does not say where
  // the address was supposed to come from.
  let error: string | undefined =
    addressProblem(origin, "Origin") ?? addressProblem(destination, "Destination");

  if (!error) try {
    const token = await getUpsToken(
      deps.db,
      settings.upsEnv,
      deps.upsClientId,
      deps.upsClientSecret,
    );
    const request = buildRateRequest({
      shipper: origin,
      shipFrom: origin,
      shipTo: destination,
      packages,
      customerClassification: settings.customerClassification,
    });
    upsRates = await fetchUpsRates(
      settings.upsEnv,
      token,
      request,
      deps.upsTimeoutMs ?? 6000,
    );
  } catch (upsError) {
    error = (upsError as Error).message;
  }

  if (error || upsRates.length === 0) {
    const fallback = buildFallbackRates(packages.length, settings, payload.rate.currency);
    return {
      rates: fallback,
      packing,
      packages,
      upsRates: [],
      fallbackUsed: fallback.length > 0,
      warnings,
      error: error ?? "UPS returned no rates",
      durationMs: Date.now() - startedAt,
    };
  }

  return {
    rates: applyPricing(upsRates, services, settings, payload.rate.currency),
    packing,
    packages,
    upsRates,
    fallbackUsed: false,
    warnings,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Turn UPS published rates into checkout prices.
 *
 * This is the ASR-style adjustment: UPS published rate scaled by percentAdjust
 * to approximate what Shopify Shipping actually bills for the label, plus any
 * flat adjustment and handling fee.
 */
export function applyPricing(
  upsRates: UpsRate[],
  services: ServiceConfig[],
  settings: Settings,
  currency: string,
): CarrierRate[] {
  const byCode = new Map(services.map((s) => [s.upsServiceCode, s]));
  const passthrough = services.length === 0;

  const rates: Array<CarrierRate & { sortOrder: number }> = [];

  for (const upsRate of upsRates) {
    const config = byCode.get(upsRate.serviceCode);
    if (!passthrough && (!config || !config.enabled)) continue;

    const baseCents = Math.round(upsRate.totalCharges * 100);
    let cents = Math.round(baseCents * (1 + (config?.percentAdjust ?? 0)));
    cents += config?.flatAdjustCents ?? 0;
    cents = Math.max(cents, config?.minPriceCents ?? 0);
    cents += settings.handlingFeeCents;
    cents = Math.max(0, cents);

    rates.push({
      service_name: config?.displayName || upsRate.serviceName,
      service_code: `UPS_${upsRate.serviceCode}`,
      total_price: String(cents),
      currency,
      description: upsRate.businessDaysInTransit
        ? `${upsRate.businessDaysInTransit} business day${upsRate.businessDaysInTransit === 1 ? "" : "s"} in transit`
        : undefined,
      min_delivery_date: upsRate.estimatedArrival
        ? toCarrierDate(upsRate.estimatedArrival)
        : undefined,
      max_delivery_date: upsRate.estimatedArrival
        ? toCarrierDate(upsRate.estimatedArrival)
        : undefined,
      sortOrder: config?.sortOrder ?? 999,
    });
  }

  rates.sort(
    (a, b) => a.sortOrder - b.sortOrder || Number(a.total_price) - Number(b.total_price),
  );
  return rates.map(({ sortOrder: _sortOrder, ...rate }) => rate);
}

/**
 * When UPS is unreachable, returning nothing means the customer sees no shipping
 * option at all. A flat per-box estimate keeps checkout alive; the merchant can
 * switch this off and fall through to Shopify's static rates instead.
 */
function buildFallbackRates(
  boxCount: number,
  settings: Settings,
  currency: string,
): CarrierRate[] {
  if (settings.fallbackMode === "none") return [];
  const cents = boxCount * settings.fallbackCentsPerBox + settings.handlingFeeCents;
  return [
    {
      service_name: "Shipping",
      service_code: "FALLBACK",
      total_price: String(Math.max(0, cents)),
      currency,
      description: "Estimated shipping",
    },
  ];
}

/**
 * First non-blank value.
 *
 * Deliberately not `??`: an empty string is not nullish, so `??` would let a
 * blank override field win over the real address Shopify sent. A merchant who
 * opened Settings, typed in an origin field and cleared it again would poison
 * every checkout quote with an empty origin.
 */
function pick(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function mergeOrigin(origin: CarrierAddress, settings: Settings): UpsAddress {
  const override = settings.origin;
  return {
    name: pick(override.name, origin.name, "Shipper"),
    addressLines: [
      pick(override.address1, origin.address1),
      pick(override.address2, origin.address2),
    ].filter(Boolean),
    city: pick(override.city, origin.city),
    stateProvinceCode: pick(override.province, origin.province),
    postalCode: pick(override.postalCode, origin.postal_code),
    countryCode: pick(override.country, origin.country, "US"),
    residential: false,
  };
}

/** Null when the address is usable, otherwise a message naming what's missing. */
function addressProblem(address: UpsAddress, label: string): string | undefined {
  const missing: string[] = [];
  if (!address.postalCode) missing.push("postal code");
  if (!address.city) missing.push("city");
  if (!address.stateProvinceCode) missing.push("state");
  if (!address.countryCode) missing.push("country");
  if (missing.length === 0) return undefined;

  const where =
    label === "Origin"
      ? ' Set it under Settings -> "Origin override", or fill it in on the Test Rate form.'
      : "";
  return `${label} address is incomplete (missing ${missing.join(", ")}).${where}`;
}

function toUpsAddress(address: CarrierAddress, residentialDefault: boolean): UpsAddress {
  // Shopify doesn't tell us residential vs commercial, so assume residential
  // unless a company name is present.
  const residential = address.company_name ? false : residentialDefault;
  return {
    name: address.name ?? "Recipient",
    addressLines: [address.address1 ?? "", address.address2 ?? ""].filter(Boolean),
    city: address.city ?? "",
    stateProvinceCode: address.province ?? "",
    postalCode: address.postal_code ?? "",
    countryCode: address.country ?? "US",
    residential,
  };
}

function smallestBox(boxes: BoxSpec[]): BoxSpec | null {
  let best: BoxSpec | null = null;
  let bestVolume = Infinity;
  for (const box of boxes) {
    const volume = box.lengthIn * box.widthIn * box.heightIn;
    if (volume < bestVolume) {
      bestVolume = volume;
      best = box;
    }
  }
  return best;
}

function emptyPacking(unmatched: CartUnit[]): PackResult {
  return { boxes: [], unmatched, totalCostCents: 0, exact: true, nodesExplored: 0 };
}
