/**
 * The shipping tools, and nothing about the wire protocol.
 *
 * v1 is read-only. Everything goes through the same repo functions and the same
 * `quoteShipment` pipeline the carrier callback uses -- a quote here is not an
 * approximation of what checkout would say, it is the same code on the same
 * config, which is the entire point of the tool.
 */
import { loadQuoteConfig, loadQuoteDeps, type QuoteShop } from "../carrier/deps.js";
import { quoteShipment } from "../carrier/quote.js";
import {
  buildSyntheticRequest,
  type SyntheticAddress,
  type SyntheticItem,
} from "../carrier/synthetic.js";
import { getShippingTags, type PricingRule } from "../config/repo.js";
import type { Env } from "../env.js";
import { normalizeStateCode } from "../carrier/tiers.js";
import { UPS_SERVICE_NAMES } from "../ups/services.js";
import type { ToolDefinition } from "./rpc.js";

/**
 * Each destination is one UPS round trip against a 6s budget. Uncapped, a long
 * list would run for minutes and trip UPS rate limiting.
 */
export const MAX_DESTINATIONS = 20;

/** How many UPS calls to have in flight at once. */
const QUOTE_CONCURRENCY = 4;

const MONEY_NOTE =
  "All money is in integer CENTS, never dollars. percent_adjust is a FRACTION, " +
  "not a percentage: -0.44 means the customer is charged 56% of the UPS published rate.";

/**
 * The shop is resolved lazily, per tool call.
 *
 * Two reasons. `tools/list` is what a client calls on every connection and it
 * needs no shop at all, so it should touch D1 zero times. And a missing shop is
 * a condition to report in a tool result the model can read -- "the app is not
 * installed" -- not a 500 from the transport.
 */
export type ResolveShop = () => Promise<QuoteShop>;

export function buildTools(env: Env, resolveShop: ResolveShop): ToolDefinition[] {
  return [
    {
      name: "get_config",
      description:
        "Read the shipping app's full configuration: settings, UPS services, " +
        "destination pricing tiers with their states, boxes with their permitted " +
        "content combinations, and the shipping tag vocabulary. Call this first — " +
        "without it you are guessing at what exists. " +
        MONEY_NOTE +
        " This tool is read-only; to change a price, use the admin UI at /admin/.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => getConfig(env, await resolveShop()),
    },
    {
      name: "quote",
      description:
        "Price a cart to one or more destinations, through the exact pipeline the " +
        "Shopify checkout callback uses: packing into boxes, live UPS published " +
        "rates, then the destination's pricing tier. Returns the chosen boxes, " +
        "billable weights, the raw UPS rate, the tier applied and the final price, " +
        "so you can see why a number is what it is. " +
        "Each item names EITHER a `tag` (prices a hypothetical product — no real " +
        "product needed) OR a `productId` (uses that Shopify product's real tags). " +
        "Note product tags live in SHOPIFY, not in this app: to change which box a " +
        "product ships in, retag it with the Shopify connector. " +
        "Plug-tagged items are priced by a flat rule instead: they skip packing and UPS, " +
        "After that pipeline, the pricing rules run: the result lists every rule that " +
        "fired under `rulesApplied`, in order, with the amount each one moved. A " +
        "matching block rule returns no rates at all and names itself in `blockedBy`. " +
        `At most ${MAX_DESTINATIONS} destinations per call, since each is a real ` +
        "UPS API request. Changes nothing. " +
        MONEY_NOTE,
      inputSchema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            minItems: 1,
            description: "The cart. Each line names a tag or a productId.",
            items: {
              type: "object",
              properties: {
                tag: {
                  type: "string",
                  description:
                    "A shipping tag, e.g. small_tree. Use get_config to see the vocabulary.",
                },
                productId: {
                  type: "string",
                  description: "A real Shopify numeric product id, as a string.",
                },
                quantity: { type: "integer", minimum: 1 },
                weightLb: {
                  type: "number",
                  minimum: 0,
                  description:
                    "Weight of ONE unit in pounds. Large boxes are usually " +
                    "dimensional-weight bound, so small changes here may not move the price.",
                },
                priceCents: {
                  type: "integer",
                  minimum: 0,
                  description:
                    "Unit price in cents. Ignored for trees and shrubs, whose price does " +
                    "not affect shipping — but REQUIRED for plug lines, because the plug " +
                    "charge is decided by plug merchandise value. Omitting it on a plug " +
                    "line reports a zero subtotal and therefore the flat rate.",
                },
              },
              required: ["quantity", "weightLb"],
            },
          },
          destinations: {
            type: "array",
            minItems: 1,
            maxItems: MAX_DESTINATIONS,
            items: {
              type: "object",
              properties: {
                state: { type: "string", description: "Two-letter code, e.g. NY." },
                zip: { type: "string" },
                city: {
                  type: "string",
                  description:
                    "Required: the quote pipeline rejects an address with no city, " +
                    "exactly as it would at checkout. UPS rates off the postal code, " +
                    "so the city need only be the real one for that zip.",
                },
                address1: { type: "string" },
                residential: {
                  type: "boolean",
                  description: "Defaults to residential, which carries a UPS surcharge.",
                },
              },
              required: ["state", "zip", "city"],
            },
          },
          origin: {
            type: "object",
            description:
              "Optional. Defaults to the stored origin override. If that is blank " +
              "the quote fails with an incomplete-origin error naming the fix.",
            properties: {
              state: { type: "string" },
              zip: { type: "string" },
              city: { type: "string" },
              address1: { type: "string" },
            },
          },
        },
        required: ["items", "destinations"],
      },
      handler: async (args) => quoteTool(env, await resolveShop(), args),
    },
  ];
}

// --- get_config -------------------------------------------------------------

/**
 * Built from an explicit allow-list rather than by dumping rows.
 *
 * `shops.callback_token` authorises the carrier callback and `kv_cache` holds the
 * UPS bearer token; neither is configuration and neither may ever leave here. A
 * row dump would leak both the first time someone added a column.
 */
async function getConfig(env: Env, shop: QuoteShop) {
  const [config, shippingTags] = await Promise.all([
    loadQuoteConfig(env.DB, shop.id),
    getShippingTags(env.DB, shop.id),
  ]);

  const { origin, ...settings } = config.settings;

  return {
    shopDomain: shop.shopDomain,
    settings: {
      ...settings,
      origin,
      originIsBlank: !origin?.postalCode,
    },
    services: config.services.map((service) => ({
      ...service,
      upsServiceName: UPS_SERVICE_NAMES[service.upsServiceCode] ?? null,
    })),
    pricingTiers: config.tiers,
    statesWithNoTier: statesWithNoTier(config.tiers),
    // Everything that adjusts a price after packing, UPS and the tier.
    pricingRules: config.rules.map((rule) => ({
      ...rule,
      summary: describeRule(rule),
    })),
    rulesHowItWorks: [
      "Rules run after packing, UPS and the destination tier, in priority order " +
        "(lower first). They never change packing, the UPS call or the tier.",
      "scope decides what a rule acts on: `tag` a shipping tag, `box` a box name " +
        "or * for every UPS-priced box, `order` the whole cart.",
      "A box with upsPriced false is kept out of the UPS request and priced only " +
        "by rules -- that is how the plug box works.",
      "Every match condition is optional; all the present ones must hold. Date " +
        "windows are MM-DD, recurring yearly, read in America/New_York, and a " +
        "window whose start is after its end wraps the new year.",
      "A matching `block` rule returns no rates at all for the whole cart.",
    ],
    boxes: config.boxes.map((box) => ({
      name: box.name,
      lengthIn: box.lengthIn,
      widthIn: box.widthIn,
      heightIn: box.heightIn,
      tareWeightLb: box.tareWeightLb,
      maxWeightLb: box.maxWeightLb,
      // False means a rule prices this box and UPS never sees it.
      upsPriced: box.upsPriced !== false,
      loadouts: box.loadouts.map((loadout) => loadout.items),
    })),
    shippingTags,
    notes: [
      "percent_adjust is a fraction: -0.44 charges 56% of the UPS published rate.",
      "A tier replaces the service's percentAdjust and flatAdjustCents for its states. " +
        "minPriceCents and the handling fee always come from the service and settings.",
      "A state in no tier falls back to the service's own percentAdjust.",
      "Product tags live in Shopify; this app caches them via webhook.",
      "Pricing rules, not settings, carry the plug rate, the seasonal block and " +
        "any per-box fee. See pricingRules.",
      "This connector is read-only. Change prices in the admin UI at /admin/.",
    ],
  };
}

const US_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID",
  "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO",
  "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA",
  "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
];

function statesWithNoTier(tiers: Array<{ states: string[] }>): string[] {
  const covered = new Set(tiers.flatMap((tier) => tier.states.map(normalizeStateCode)));
  return US_STATES.filter((state) => !covered.has(state));
}

/** A rule in one readable line, so the model needn't decode the columns. */
function describeRule(rule: PricingRule): string {
  const scope =
    rule.scope === "order" ? "whole order" : `${rule.scope} ${rule.scopeValue ?? ""}`.trim();
  const when: string[] = [];
  if (rule.statesIn) when.push(`states in ${rule.statesIn.join("/")}`);
  if (rule.statesNotIn) when.push(`states NOT in ${rule.statesNotIn.length} listed`);
  if (rule.tiersIn) when.push(`tier in ${rule.tiersIn.join("/")}`);
  if (rule.activeFrom && rule.activeTo) when.push(`${rule.activeFrom} to ${rule.activeTo}`);
  if (rule.subtotalMinCents !== null) when.push(`subtotal >= ${rule.subtotalMinCents}c`);
  if (rule.subtotalMaxCents !== null) when.push(`subtotal <= ${rule.subtotalMaxCents}c`);

  const value =
    rule.action === "percent"
      ? `${(rule.actionValue * 100).toFixed(0)}%`
      : `${Math.round(rule.actionValue)}c`;
  const action = ["free", "block"].includes(rule.action) ? rule.action : `${rule.action} ${value}`;

  return `[p${rule.priority}]${rule.enabled ? "" : " (disabled)"} ${scope}: ${action}` +
    (when.length > 0 ? ` when ${when.join(", ")}` : "");
}

// --- quote --------------------------------------------------------------------

async function quoteTool(env: Env, shop: QuoteShop, args: Record<string, unknown>) {
  const items = parseItems(args.items);
  const destinations = parseDestinations(args.destinations);
  const origin = args.origin ? (args.origin as SyntheticAddress) : undefined;

  const config = await loadQuoteConfig(env.DB, shop.id);

  // One deps object for the whole call: the config and the Shopify token are the
  // same for every destination, so there is no reason to re-resolve them per row.
  // `liveTagLookup` stays on so a productId resolves exactly as it would at
  // checkout; a tag-only cart never reaches the lookup anyway.
  const rows = await mapWithConcurrency(destinations, QUOTE_CONCURRENCY, async (destination) => {
    const { payload, presetTags } = buildSyntheticRequest(
      items,
      destination,
      config.settings,
      origin,
    );
    const result = await quoteShipment(
      await loadQuoteDeps(env, shop, { config, presetTags }),
      payload,
    );

    const upsGround = result.upsRates.find((rate) => rate.serviceCode === "03");

    return {
      destination: {
        state: destination.state,
        zip: destination.zip,
        city: destination.city ?? null,
      },
      tierApplied: result.appliedTier?.name ?? null,
      tierPercentAdjust: result.appliedTier?.percentAdjust ?? null,
      upsPublishedRate: upsGround ? upsGround.totalCharges : null,
      // The rules that fired, in the order they ran, each with what it moved.
      // Kept apart from the UPS figures above because rules run after that
      // pipeline and never feed back into it.
      rulesApplied: result.rules.applied.map((rule) => ({
        name: rule.name,
        scope: rule.scopeValue ? `${rule.scope}:${rule.scopeValue}` : rule.scope,
        action: rule.action,
        changedBy: rule.deltaCents,
        from: rule.amountBeforeCents,
        to: rule.amountAfterCents,
      })),
      blockedBy: result.rules.blockedBy?.name ?? null,
      blockReason: result.rules.blockedBy?.reason ?? null,
      rates: result.rates.map((rate) => ({
        serviceName: rate.service_name,
        serviceCode: rate.service_code,
        priceCents: Number(rate.total_price),
        description: rate.description ?? null,
      })),
      boxes: result.packing.boxes.map((box) => ({
        name: box.box.name,
        contents: box.contents.map((unit) => unit.tag),
        weightLb: round2(box.weightLb),
        billableWeightLb: round2(box.billableWeightLb),
        // False means a rule priced this box and UPS never saw it.
        upsPriced: box.box.upsPriced !== false,
      })),
      unmatched: result.packing.unmatched.map((unit) => unit.tag),
      fallbackUsed: result.fallbackUsed,
      warnings: result.warnings,
      error: result.error ?? null,
      durationMs: result.durationMs,
    };
  });

  return {
    quotes: rows,
    // Said once rather than per row, since it is a property of the whole call.
    note:
      "Prices come from the same pipeline as checkout. No rate_log row is written " +
      "for these quotes, so they do not pollute the calibration record.",
  };
}

function parseItems(raw: unknown): SyntheticItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("items must be a non-empty array");
  }

  return raw.map((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const tag = typeof item.tag === "string" ? item.tag.trim() : "";
    const productId =
      item.productId === undefined || item.productId === null
        ? ""
        : String(item.productId).trim();

    if (!tag && !productId) {
      throw new Error(`items[${index}] must name either a tag or a productId`);
    }
    if (tag && productId) {
      throw new Error(
        `items[${index}] names both a tag and a productId; pick one — a tag prices a ` +
          `hypothetical, a productId uses that product's real Shopify tags`,
      );
    }

    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity < 1) {
      throw new Error(`items[${index}].quantity must be a positive integer`);
    }

    const weightLb = Number(item.weightLb);
    if (!Number.isFinite(weightLb) || weightLb < 0) {
      throw new Error(`items[${index}].weightLb must be a number of pounds, zero or more`);
    }

    return {
      ...(tag ? { tag } : {}),
      ...(productId ? { productId } : {}),
      quantity: Math.floor(quantity),
      weightLb,
      ...(item.priceCents === undefined ? {} : { priceCents: Number(item.priceCents) }),
    };
  });
}

function parseDestinations(raw: unknown): SyntheticAddress[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("destinations must be a non-empty array");
  }
  if (raw.length > MAX_DESTINATIONS) {
    throw new Error(
      `${raw.length} destinations requested but at most ${MAX_DESTINATIONS} are allowed — ` +
        `each one is a real UPS API call. Split the list across several calls.`,
    );
  }

  return raw.map((entry, index) => {
    const destination = (entry ?? {}) as Record<string, unknown>;
    const state = normalizeStateCode(destination.state);
    if (!/^[A-Z]{2}$/.test(state)) {
      throw new Error(
        `destinations[${index}].state must be a two-letter code, got ` +
          `${JSON.stringify(destination.state)}`,
      );
    }

    const zip = typeof destination.zip === "string" ? destination.zip.trim() : "";
    if (!zip) throw new Error(`destinations[${index}].zip is required`);

    // The quote pipeline's own pre-flight check rejects an address with no city,
    // for the destination as well as the origin. Requiring it here means the tool
    // says so plainly instead of returning a fallback rate with a buried reason.
    const city = typeof destination.city === "string" ? destination.city.trim() : "";
    if (!city) {
      throw new Error(
        `destinations[${index}].city is required — the quote pipeline rejects an ` +
          `address with no city, the same as it would at checkout`,
      );
    }

    return {
      state,
      zip,
      city,
      ...(typeof destination.address1 === "string"
        ? { address1: destination.address1 }
        : {}),
      ...(typeof destination.residential === "boolean"
        ? { residential: destination.residential }
        : {}),
    };
  });
}

/**
 * Run `worker` over `values`, at most `limit` at a time, preserving input order.
 *
 * Plain Promise.all would fire every UPS request at once, which is how you get
 * rate limited; a serial loop would take `destinations x 6s` in the worst case.
 */
async function mapWithConcurrency<T, R>(
  values: T[],
  limit: number,
  worker: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;

  const runners = Array.from({ length: Math.min(limit, values.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await worker(values[index]!);
    }
  });

  await Promise.all(runners);
  return results;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
