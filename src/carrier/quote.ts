import type { PricingTier, Settings, ServiceConfig } from "../config/repo.js";
import { tagPrecedence } from "../config/repo.js";
import { pack } from "../packing/pack.js";
import type { BoxSpec, CartUnit, PackResult } from "../packing/types.js";
import type { AdminClient } from "../shopify/admin.js";
import { matchTag, resolveProductTags } from "../shopify/tags.js";
import type {
  CarrierAddress,
  CarrierRate,
  CarrierRateRequest,
} from "../shopify/types.js";
import { getUpsToken } from "../ups/oauth.js";
import {
  buildRateRequest,
  fetchUpsRates,
  type UpsAddress,
  type UpsPackage,
  type UpsRate,
} from "../ups/rating.js";
import {
  isPlugTag,
  plugCharge as computePlugCharge,
  precedenceWithPlugTag,
  splitCartByPlug,
  type PlugCharge,
} from "./plugs.js";
import { stateRestrictionBlock } from "./restrictions.js";
import { type AppliedTier, findTierForState, toAppliedTier } from "./tiers.js";

const GRAMS_PER_LB = 453.59237;

/**
 * What the fallback rate is called at checkout.
 *
 * Mirrors service_config.display_name for the enabled service, which carries the
 * ship window. It is a constant rather than a lookup because the fallback fires
 * when the configured services could not be priced at all; see the note in the
 * README about keeping the two in step each season.
 */
const FALLBACK_SERVICE_NAME = "First Full Week Of April - UPS";

export interface QuoteDeps {
  db: D1Database;
  shopId: number;
  settings: Settings;
  boxes: BoxSpec[];
  services: ServiceConfig[];
  /**
   * Destination pricing tiers. Omitted means "no tiers configured", which
   * prices every destination off the service's own adjustment.
   */
  tiers?: PricingTier[];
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
  /** The tier that priced this quote, or null when none covered the state. */
  appliedTier: AppliedTier | null;
  /**
   * The flat plug rule's working, reported separately from the UPS/box
   * breakdown because it is computed separately -- no packing, no UPS, no tier.
   */
  plug: PlugCharge & { hasPlugs: boolean; hasWoody: boolean };
  /**
   * Why the whole destination was refused, or null. Shop-wide and seasonal:
   * not about what is in the cart.
   */
  stateBlocked: string | null;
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

  // Before anything else, including the tag lookup: past a point in the season
  // the store ships nowhere outside its allowed states, whatever the cart holds.
  // A closed destination therefore costs neither a Shopify nor a UPS round trip.
  const stateBlocked = stateRestrictionBlock(payload.rate.destination.province, settings);
  if (stateBlocked) {
    return {
      rates: [],
      packing: emptyPacking([]),
      packages: [],
      upsRates: [],
      fallbackUsed: false,
      appliedTier: null,
      plug: { ...computePlugCharge([], settings), hasPlugs: false, hasWoody: false },
      stateBlocked,
      warnings,
      error: stateBlocked,
      durationMs: Date.now() - startedAt,
    };
  }

  const shippableItems = payload.rate.items.filter((item) => item.requires_shipping);
  const precedence = precedenceWithPlugTag(tagPrecedence(boxes), settings.plugTag);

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

  // --- split plugs out of the cart ------------------------------------------
  // Plugs are priced by the flat rule, so they leave the packing input here and
  // never reach UPS. Everything below this point sees woody stock only.
  const tagged = shippableItems.map((item) => ({
    item,
    tag: matchTag(tagsByProduct.get(item.product_id === null ? "" : String(item.product_id)) ?? [], precedence),
  }));
  const { plugItems, woodyItems } = splitCartByPlug(tagged, settings.plugTag);

  const plug = {
    ...computePlugCharge(plugItems, settings),
    hasPlugs: plugItems.length > 0,
    hasWoody: woodyItems.length > 0,
  };

  // A plug-only cart short-circuits: no packing, no UPS call, no fallback. The
  // charge is already known and nothing UPS could say would change it.
  if (plug.hasPlugs && !plug.hasWoody) {
    return {
      rates: [
        {
          service_name: settings.plugDisplayName,
          service_code: "PLUGS",
          total_price: String(plug.chargeCents),
          currency: payload.rate.currency,
          description: settings.rateDescription || undefined,
        },
      ],
      packing: emptyPacking([]),
      packages: [],
      upsRates: [],
      fallbackUsed: false,
      appliedTier: null,
      plug,
      stateBlocked: null,
      warnings,
      durationMs: Date.now() - startedAt,
    };
  }

  // --- expand to units ------------------------------------------------------
  const units: CartUnit[] = [];
  const untagged: CartUnit[] = [];

  for (const [index, entry] of tagged.entries()) {
    const { item, tag } = entry;
    if (isPlugTag(tag, settings.plugTag)) continue;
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
        appliedTier: null,
        plug,
        stateBlocked: null,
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
      appliedTier: null,
      plug,
      stateBlocked: null,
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
      // The woody items fell back, but the plug charge is known regardless --
      // it never depended on UPS, so a UPS outage must not drop it.
      rates: withPlugCharge(fallback, plug, settings),
      packing,
      packages,
      upsRates: [],
      fallbackUsed: fallback.length > 0,
      // The flat per-box fallback is not a UPS rate, so no tier priced it.
      appliedTier: null,
      plug,
      stateBlocked: null,
      warnings,
      error: error ?? "UPS returned no rates",
      durationMs: Date.now() - startedAt,
    };
  }

  // Which pricing band this destination falls in. Resolved from the same
  // province Shopify sent, so the tier a quote was priced with is the tier the
  // rate log names.
  const tier = findTierForState(deps.tiers ?? [], payload.rate.destination.province);

  return {
    rates: withPlugCharge(
      applyPricing(upsRates, services, settings, payload.rate.currency, tier),
      plug,
      settings,
    ),
    packing,
    packages,
    upsRates,
    fallbackUsed: false,
    appliedTier: toAppliedTier(tier),
    plug,
    stateBlocked: null,
    warnings,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Add the plug charge to each woody rate, for a mixed cart.
 *
 * Added AFTER `applyPricing` has finished, which is what keeps the plug charge
 * clear of the tier, percentAdjust, flatAdjust, minPrice floor and handling fee
 * -- all of those have already been applied to the woody half by the time this
 * runs, and none of them touch the sum.
 *
 * A woody-only cart passes straight through, so nothing about today's behaviour
 * changes for it, including the rate name.
 */
function withPlugCharge(
  rates: CarrierRate[],
  plug: { hasPlugs: boolean; chargeCents: number },
  settings: Settings,
): CarrierRate[] {
  if (!plug.hasPlugs) return rates;

  return rates.map((rate) => ({
    ...rate,
    service_name: settings.mixedDisplayName,
    total_price: String(Math.max(0, Number(rate.total_price) + plug.chargeCents)),
  }));
}

/**
 * Turn UPS published rates into checkout prices.
 *
 * This is the ASR-style adjustment: UPS published rate scaled by percentAdjust
 * to approximate what Shopify Shipping actually bills for the label, plus any
 * flat adjustment and handling fee.
 *
 * `tier` is the destination's pricing band. When one covers the destination it
 * supplies percentAdjust and flatAdjustCents in place of the service's own,
 * because how far a parcel travels moves the published-rate-to-label ratio far
 * more than which service carries it. The floor (`minPriceCents`) and the
 * handling fee are unchanged either way: those answer "what is this worth to
 * ship at all", which a tier has nothing to say about.
 *
 * The tier is applied to every priced service rather than to Ground alone.
 * Ground is the only service enabled today, so this is the same behaviour now
 * and the right one when another is turned on -- a per-service opt-out can be
 * added if one ever needs its own slope.
 */
export function applyPricing(
  upsRates: UpsRate[],
  services: ServiceConfig[],
  settings: Settings,
  currency: string,
  tier: PricingTier | null = null,
): CarrierRate[] {
  const byCode = new Map(services.map((s) => [s.upsServiceCode, s]));
  const passthrough = services.length === 0;

  const rates: Array<CarrierRate & { sortOrder: number }> = [];

  for (const upsRate of upsRates) {
    const config = byCode.get(upsRate.serviceCode);
    if (!passthrough && (!config || !config.enabled)) continue;

    const percentAdjust = tier ? tier.percentAdjust : (config?.percentAdjust ?? 0);
    const flatAdjustCents = tier ? tier.flatAdjustCents : (config?.flatAdjustCents ?? 0);

    const baseCents = Math.round(upsRate.totalCharges * 100);
    let cents = Math.round(baseCents * (1 + percentAdjust));
    cents += flatAdjustCents;
    cents = Math.max(cents, config?.minPriceCents ?? 0);
    cents += settings.handlingFeeCents;
    cents = Math.max(0, cents);

    rates.push({
      service_name: config?.displayName || upsRate.serviceName,
      service_code: `UPS_${upsRate.serviceCode}`,
      total_price: String(cents),
      currency,
      description: settings.rateDescription || undefined,
      // No min/max_delivery_date on purpose. Shopify renders its own estimate
      // from those two fields ("1 business day"), which would contradict a ship
      // window months out. UPS's own estimate still arrives on `upsRates` and is
      // kept in the rate log, so calibration and the Test Rate screen can see
      // transit times without the customer being shown them.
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
      // Reads the same as a priced rate. When UPS is unreachable the shopper
      // should not be able to tell -- a line that says "Shipping / Estimated
      // shipping" next to the usual wording advertises that something broke.
      service_name: FALLBACK_SERVICE_NAME,
      service_code: "FALLBACK",
      total_price: String(Math.max(0, cents)),
      currency,
      description: settings.rateDescription || undefined,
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
