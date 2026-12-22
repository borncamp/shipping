/**
 * Data-driven pricing rules, evaluated after the UPS pipeline.
 *
 * The app used to carry a separate setting, code branch and admin field for
 * each pricing idea -- a plug flat rate, a free-shipping threshold, a seasonal
 * state block, a handling fee -- so every new idea cost a migration and a
 * deploy. These are the same ideas as rows.
 *
 * Rules never touch packing, UPS or the destination tier. They run on the
 * amounts that pipeline produced, which is what keeps "did the tier change?"
 * and "did a rule change?" separable when a price looks wrong.
 */
import type { PricingRule } from "../config/repo.js";

/** One priced thing a rule can act on. */
export interface Bucket {
  /** "woody" for the UPS-priced boxes, or `box:<name>` for a fixed-price box. */
  key: string;
  amountCents: number;
  /** Merchandise value of the lines in this bucket, for subtotal conditions. */
  subtotalCents: number;
  /** Item count in this bucket, for flat_per_item. */
  itemCount: number;
  /** Boxes in this bucket, for flat_per_box. */
  boxCount: number;
  /** Shipping tags present in this bucket, for tag-scoped rules. */
  tags?: string[];
}

export interface RuleContext {
  /** Destination state, already normalised to a two-letter code. */
  state: string;
  /** Destination pricing tier name, or null when none covers the state. */
  tierName: string | null;
  /** Whole-cart merchandise value, for order-scope subtotal conditions. */
  orderSubtotalCents: number;
  orderItemCount: number;
  /** Every box in the shipment, fixed-price ones included. */
  totalBoxCount: number;
  /** When the quote is being made. Month-day windows are read in New York. */
  now: Date;
}

export interface AppliedRule {
  id: number;
  name: string;
  scope: string;
  scopeValue: string | null;
  action: string;
  /** What the rule changed, in cents. Negative when it reduced the price. */
  deltaCents: number;
  amountBeforeCents: number;
  amountAfterCents: number;
}

export interface RuleOutcome {
  buckets: Bucket[];
  /** Order-scope adjustments, summed. */
  orderAdjustmentCents: number;
  applied: AppliedRule[];
  /** Set when a `block` rule matched; the whole cart gets no rates. */
  blockedBy: { name: string; reason: string } | null;
  /** The last matching rule's display name override, if any. */
  displayNameOverride: string | null;
  totalCents: number;
}

/**
 * The first `block` rule that matches, or null.
 *
 * Separated out so it can run BEFORE the UPS call. A block depends only on the
 * destination, the tier, the season and merchandise subtotals -- never on an
 * amount -- so it is fully decidable from packing alone. Leaving it to the main
 * pass would spend a UPS round trip, and about half a second of a ten-second
 * budget, on a cart that is about to be refused; for a quarantined state in
 * July that is every checkout attempt.
 *
 * `applyRules` still honours blocks, so the engine remains correct on its own
 * and this is purely an optimisation the caller may skip.
 */
export function firstBlockingRule(
  rules: PricingRule[],
  buckets: Bucket[],
  context: RuleContext,
): { name: string; reason: string } | null {
  const ordered = [...rules]
    .filter((rule) => rule.enabled && rule.action === "block")
    .sort((a, b) => a.priority - b.priority || a.id - b.id);

  for (const rule of ordered) {
    if (!matches(rule, bucketsForScope(rule, buckets), context)) continue;
    return {
      name: rule.name,
      reason:
        rule.notes?.trim() ||
        `Blocked by the rule "${rule.name}": nothing can ship to ${context.state || "this destination"} right now.`,
    };
  }
  return null;
}

/**
 * Evaluate the rule table against one shipment.
 *
 * Rules run in priority order, ties broken by id, so the outcome never depends
 * on the order rows came back in.
 */
export function applyRules(
  rules: PricingRule[],
  buckets: Bucket[],
  context: RuleContext,
): RuleOutcome {
  const working = buckets.map((bucket) => ({ ...bucket }));
  const applied: AppliedRule[] = [];
  let orderAdjustmentCents = 0;
  let displayNameOverride: string | null = null;

  const ordered = [...rules]
    .filter((rule) => rule.enabled)
    .sort((a, b) => a.priority - b.priority || a.id - b.id);

  for (const rule of ordered) {
    const targets = bucketsForScope(rule, working);
    if (!matches(rule, targets, context)) continue;

    if (rule.action === "block") {
      return {
        buckets: working,
        orderAdjustmentCents,
        applied,
        blockedBy: {
          name: rule.name,
          reason:
            rule.notes?.trim() ||
            `Blocked by the rule "${rule.name}": nothing can ship to ${context.state || "this destination"} right now.`,
        },
        displayNameOverride,
        totalCents: 0,
      };
    }

    if (rule.displayNameOverride) displayNameOverride = rule.displayNameOverride;

    if (rule.scope === "order") {
      const before = subtotalOf(working) + orderAdjustmentCents;
      const after = applyAction(rule, {
        key: "order",
        amountCents: before,
        subtotalCents: context.orderSubtotalCents,
        itemCount: context.orderItemCount,
        boxCount: context.totalBoxCount,
      });
      const delta = after - before;
      orderAdjustmentCents += delta;
      applied.push(record(rule, before, after));
      continue;
    }

    for (const bucket of targets) {
      const before = bucket.amountCents;
      bucket.amountCents = applyAction(rule, bucket);
      if (bucket.amountCents !== before || rule.action === "free") {
        applied.push(record(rule, before, bucket.amountCents, bucket.key));
      }
    }
  }

  const totalCents = Math.max(0, subtotalOf(working) + orderAdjustmentCents);
  return {
    buckets: working,
    orderAdjustmentCents,
    applied,
    blockedBy: null,
    displayNameOverride,
    totalCents,
  };
}

function subtotalOf(buckets: Bucket[]): number {
  return buckets.reduce((total, bucket) => total + bucket.amountCents, 0);
}

function record(
  rule: PricingRule,
  before: number,
  after: number,
  bucketKey?: string,
): AppliedRule {
  return {
    id: rule.id,
    name: rule.name,
    scope: rule.scope,
    scopeValue: bucketKey ?? rule.scopeValue,
    action: rule.action,
    deltaCents: after - before,
    amountBeforeCents: before,
    amountAfterCents: after,
  };
}

/**
 * Which buckets a rule acts on.
 *
 * `box` with "*" means every UPS-priced box, i.e. the woody bucket -- a
 * fixed-price box is already priced by its own rule and should not also collect
 * a per-box packing fee it never incurred.
 */
function bucketsForScope(rule: PricingRule, buckets: Bucket[]): Bucket[] {
  switch (rule.scope) {
    case "order":
      return buckets;
    case "box":
      if (rule.scopeValue === "*") return buckets.filter((b) => b.key === "woody");
      return buckets.filter((b) => b.key === `box:${rule.scopeValue}`);
    case "tag":
      return buckets.filter((b) => b.tags?.includes(rule.scopeValue ?? "") ?? false);
    default:
      return [];
  }
}

function matches(rule: PricingRule, targets: Bucket[], context: RuleContext): boolean {
  // A scoped rule with nothing to act on does not apply. Without this, a
  // per-box fee would fire on a plug-only cart that has no UPS-priced box.
  if (rule.scope !== "order" && targets.length === 0) return false;

  if (rule.statesIn && !rule.statesIn.includes(context.state)) return false;
  if (rule.statesNotIn && rule.statesNotIn.includes(context.state)) return false;
  if (rule.tiersIn && !(context.tierName && rule.tiersIn.includes(context.tierName))) return false;
  if (!withinSeason(rule.activeFrom, rule.activeTo, context.now)) return false;

  const subtotal =
    rule.scope === "order"
      ? context.orderSubtotalCents
      : targets.reduce((total, bucket) => total + bucket.subtotalCents, 0);

  if (rule.subtotalMinCents !== null && subtotal < rule.subtotalMinCents) return false;
  if (rule.subtotalMaxCents !== null && subtotal > rule.subtotalMaxCents) return false;

  return true;
}

function applyAction(rule: PricingRule, bucket: Bucket): number {
  const value = rule.actionValue;
  switch (rule.action) {
    case "flat_per_box":
      return bucket.amountCents + Math.round(value) * bucket.boxCount;
    case "flat_per_item":
      return bucket.amountCents + Math.round(value) * bucket.itemCount;
    case "flat_per_order":
      return bucket.amountCents + Math.round(value);
    case "percent":
      return Math.round(bucket.amountCents * (1 + value));
    case "set_price":
      return Math.round(value);
    case "free":
      return 0;
    case "min_price":
      return Math.max(bucket.amountCents, Math.round(value));
    case "max_price":
      return Math.min(bucket.amountCents, Math.round(value));
    default:
      return bucket.amountCents;
  }
}

/**
 * Whether `now` falls inside a recurring month-day window.
 *
 * Read in America/New_York, because a season is a local-calendar idea: a rule
 * that starts on June 1 should start when it is June 1 for the merchant, not
 * when UTC says so. A window whose start is after its end wraps the new year,
 * so 11-01 to 05-31 is the winter.
 */
export function withinSeason(
  from: string | null,
  to: string | null,
  now: Date,
): boolean {
  if (!from || !to) return true;

  const today = monthDayInNewYork(now);
  // Inclusive at both ends: "06-01 to 10-31" includes all of October 31.
  return from <= to ? today >= from && today <= to : today >= from || today <= to;
}

/** "MM-DD" for the given instant, in the merchant's timezone. */
export function monthDayInNewYork(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${month}-${day}`;
}
