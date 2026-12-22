import { describe, expect, it } from "vitest";
import type { PricingRule } from "../config/repo.js";
import { applyRules, monthDayInNewYork, withinSeason, type Bucket, type RuleContext } from "./rules.js";

function rule(overrides: Partial<PricingRule> = {}): PricingRule {
  return {
    id: 1,
    name: "Rule",
    enabled: true,
    priority: 100,
    notes: null,
    scope: "order",
    scopeValue: null,
    statesIn: null,
    statesNotIn: null,
    tiersIn: null,
    activeFrom: null,
    activeTo: null,
    subtotalMinCents: null,
    subtotalMaxCents: null,
    action: "flat_per_order",
    actionValue: 0,
    displayNameOverride: null,
    ...overrides,
  };
}

const woody = (over: Partial<Bucket> = {}): Bucket => ({
  key: "woody",
  amountCents: 5600,
  subtotalCents: 9900,
  itemCount: 1,
  boxCount: 1,
  tags: ["small_tree"],
  ...over,
});

const context = (over: Partial<RuleContext> = {}): RuleContext => ({
  state: "NY",
  tierName: "Near",
  orderSubtotalCents: 9900,
  orderItemCount: 1,
  totalBoxCount: 1,
  now: new Date("2026-12-21T12:00:00Z"),
  ...over,
});

describe("actions", () => {
  const cases: Array<[string, Partial<PricingRule>, Partial<Bucket>, number]> = [
    ["flat_per_box on one box", { scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 550 }, {}, 6150],
    ["flat_per_box on two boxes", { scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 550 }, { boxCount: 2 }, 6700],
    ["flat_per_item", { scope: "box", scopeValue: "*", action: "flat_per_item", actionValue: 100 }, { itemCount: 3 }, 5900],
    ["flat_per_order", { action: "flat_per_order", actionValue: 300 }, {}, 5900],
    ["percent adds", { scope: "box", scopeValue: "*", action: "percent", actionValue: 0.1 }, {}, 6160],
    ["percent subtracts", { scope: "box", scopeValue: "*", action: "percent", actionValue: -0.5 }, {}, 2800],
    ["set_price replaces", { scope: "box", scopeValue: "*", action: "set_price", actionValue: 1400 }, {}, 1400],
    ["free zeroes", { scope: "box", scopeValue: "*", action: "free" }, {}, 0],
    ["min_price raises", { scope: "box", scopeValue: "*", action: "min_price", actionValue: 9000 }, {}, 9000],
    ["min_price leaves a higher amount", { scope: "box", scopeValue: "*", action: "min_price", actionValue: 100 }, {}, 5600],
    ["max_price caps", { scope: "box", scopeValue: "*", action: "max_price", actionValue: 3000 }, {}, 3000],
    ["max_price leaves a lower amount", { scope: "box", scopeValue: "*", action: "max_price", actionValue: 9000 }, {}, 5600],
  ];

  for (const [name, over, bucketOver, expected] of cases) {
    it(name, () => {
      expect(applyRules([rule(over)], [woody(bucketOver)], context()).totalCents).toBe(expected);
    });
  }
});

describe("ordering", () => {
  it("runs lower priority first", () => {
    const outcome = applyRules(
      [
        rule({ id: 1, name: "double", priority: 20, scope: "box", scopeValue: "*", action: "percent", actionValue: 1 }),
        rule({ id: 2, name: "set", priority: 10, scope: "box", scopeValue: "*", action: "set_price", actionValue: 1000 }),
      ],
      [woody()],
      context(),
    );
    // set to 1000 first, then doubled.
    expect(outcome.totalCents).toBe(2000);
    expect(outcome.applied.map((a) => a.name)).toEqual(["set", "double"]);
  });

  it("reverses when the priorities swap", () => {
    const outcome = applyRules(
      [
        rule({ id: 1, name: "double", priority: 10, scope: "box", scopeValue: "*", action: "percent", actionValue: 1 }),
        rule({ id: 2, name: "set", priority: 20, scope: "box", scopeValue: "*", action: "set_price", actionValue: 1000 }),
      ],
      [woody()],
      context(),
    );
    // doubled first, then overwritten.
    expect(outcome.totalCents).toBe(1000);
  });

  it("breaks ties on id, so row order never decides a price", () => {
    const outcome = applyRules(
      [
        rule({ id: 9, name: "second", scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 100 }),
        rule({ id: 2, name: "first", scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 10 }),
      ],
      [woody()],
      context(),
    );
    expect(outcome.applied.map((a) => a.name)).toEqual(["first", "second"]);
  });

  it("skips a disabled rule entirely", () => {
    const outcome = applyRules(
      [rule({ enabled: false, scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 550 })],
      [woody()],
      context(),
    );
    expect(outcome.totalCents).toBe(5600);
    expect(outcome.applied).toEqual([]);
  });
});

describe("match conditions", () => {
  const fee = (over: Partial<PricingRule>) =>
    rule({ scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 100, ...over });

  it("states_in", () => {
    expect(applyRules([fee({ statesIn: ["NY"] })], [woody()], context()).totalCents).toBe(5700);
    expect(applyRules([fee({ statesIn: ["CA"] })], [woody()], context()).totalCents).toBe(5600);
  });

  it("states_not_in", () => {
    expect(applyRules([fee({ statesNotIn: ["CA"] })], [woody()], context()).totalCents).toBe(5700);
    expect(applyRules([fee({ statesNotIn: ["NY"] })], [woody()], context()).totalCents).toBe(5600);
  });

  it("tiers_in", () => {
    expect(applyRules([fee({ tiersIn: ["Near"] })], [woody()], context()).totalCents).toBe(5700);
    expect(applyRules([fee({ tiersIn: ["Far"] })], [woody()], context()).totalCents).toBe(5600);
    // No tier at all cannot satisfy a tier condition.
    expect(
      applyRules([fee({ tiersIn: ["Near"] })], [woody()], context({ tierName: null })).totalCents,
    ).toBe(5600);
  });

  it("subtotal bounds, over the scope's own lines", () => {
    expect(applyRules([fee({ subtotalMinCents: 9900 })], [woody()], context()).totalCents).toBe(5700);
    expect(applyRules([fee({ subtotalMinCents: 9901 })], [woody()], context()).totalCents).toBe(5600);
    expect(applyRules([fee({ subtotalMaxCents: 9900 })], [woody()], context()).totalCents).toBe(5700);
    expect(applyRules([fee({ subtotalMaxCents: 9899 })], [woody()], context()).totalCents).toBe(5600);
  });

  it("requires every present condition to hold", () => {
    expect(
      applyRules([fee({ statesIn: ["NY"], tiersIn: ["Far"] })], [woody()], context()).totalCents,
    ).toBe(5600);
  });

  it("does not fire a scoped rule with nothing to act on", () => {
    // A per-box fee on a cart with no UPS-priced box must not land on something
    // else -- this is what keeps the fee off a plug-only order.
    const outcome = applyRules(
      [fee({})],
      [{ key: "box:Plug box", amountCents: 1400, subtotalCents: 3000, itemCount: 6, boxCount: 1 }],
      context(),
    );
    expect(outcome.totalCents).toBe(1400);
    expect(outcome.applied).toEqual([]);
  });
});

describe("block", () => {
  it("stops evaluation and reports the reason", () => {
    const outcome = applyRules(
      [
        rule({ id: 1, priority: 0, name: "Quarantine", action: "block", statesNotIn: ["NY"], notes: "No shipping to CA." }),
        rule({ id: 2, priority: 10, scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 999 }),
      ],
      [woody()],
      context({ state: "CA" }),
    );

    expect(outcome.blockedBy).toEqual({ name: "Quarantine", reason: "No shipping to CA." });
    expect(outcome.totalCents).toBe(0);
    // The later rule never ran.
    expect(outcome.applied).toEqual([]);
  });

  it("does not block a state on the allow-list", () => {
    // states_not_in carries the ALLOWED set for a block rule: the rule applies
    // when the destination is not among them. NY being listed means NY ships.
    const outcome = applyRules(
      [rule({ action: "block", statesNotIn: ["NY", "PA"] })],
      [woody()],
      context({ state: "NY" }),
    );
    expect(outcome.blockedBy).toBeNull();
    expect(outcome.totalCents).toBe(5600);
  });

  it("blocks a state missing from that allow-list", () => {
    const outcome = applyRules(
      [rule({ action: "block", statesNotIn: ["NY", "PA"] })],
      [woody()],
      context({ state: "CA" }),
    );
    expect(outcome.blockedBy).not.toBeNull();
  });
});

describe("seasons", () => {
  const jul1 = new Date("2026-07-01T16:00:00Z");
  const dec21 = new Date("2026-12-21T16:00:00Z");

  it("a summer window contains July and excludes December", () => {
    expect(withinSeason("06-01", "10-31", jul1)).toBe(true);
    expect(withinSeason("06-01", "10-31", dec21)).toBe(false);
  });

  it("a wrap-around window contains December and excludes July", () => {
    expect(withinSeason("11-01", "05-31", dec21)).toBe(true);
    expect(withinSeason("11-01", "05-31", jul1)).toBe(false);
  });

  it("includes both endpoints", () => {
    expect(withinSeason("06-01", "10-31", new Date("2026-06-01T16:00:00Z"))).toBe(true);
    expect(withinSeason("06-01", "10-31", new Date("2026-10-31T16:00:00Z"))).toBe(true);
    expect(withinSeason("06-01", "10-31", new Date("2026-05-31T16:00:00Z"))).toBe(false);
    expect(withinSeason("06-01", "11-01T16:00:00Z".slice(0, 5), new Date("2026-11-01T16:00:00Z"))).toBe(true);
  });

  it("always matches when no window is set", () => {
    expect(withinSeason(null, null, jul1)).toBe(true);
    expect(withinSeason("06-01", null, dec21)).toBe(true);
  });

  it("reads the date in New York, not UTC", () => {
    // 03:00 UTC on July 1 is still 23:00 on June 30 in New York.
    expect(monthDayInNewYork(new Date("2026-07-01T03:00:00Z"))).toBe("06-30");
    expect(monthDayInNewYork(new Date("2026-07-01T16:00:00Z"))).toBe("07-01");
  });

  it("gates a rule by the window", () => {
    const seasonal = rule({
      scope: "box",
      scopeValue: "*",
      action: "flat_per_box",
      actionValue: 100,
      activeFrom: "06-01",
      activeTo: "10-31",
    });
    expect(applyRules([seasonal], [woody()], context({ now: jul1 })).totalCents).toBe(5700);
    expect(applyRules([seasonal], [woody()], context({ now: dec21 })).totalCents).toBe(5600);
  });
});

describe("reporting", () => {
  it("records what each rule moved, for explaining a price", () => {
    const outcome = applyRules(
      [rule({ name: "Box fee", scope: "box", scopeValue: "*", action: "flat_per_box", actionValue: 550 })],
      [woody()],
      context(),
    );
    expect(outcome.applied[0]).toMatchObject({
      name: "Box fee",
      deltaCents: 550,
      amountBeforeCents: 5600,
      amountAfterCents: 6150,
    });
  });

  it("never returns a negative total", () => {
    const outcome = applyRules(
      [rule({ action: "flat_per_order", actionValue: -99_999 })],
      [woody()],
      context(),
    );
    expect(outcome.totalCents).toBe(0);
  });
});
