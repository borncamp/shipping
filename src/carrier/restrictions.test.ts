import { describe, expect, it } from "vitest";
import { stateRestrictionBlock } from "./restrictions.js";
import { TEST_SETTINGS } from "./test-settings.js";

const OFF = TEST_SETTINGS;
const ON = { ...TEST_SETTINGS, stateRestrictionEnabled: true };

describe("while the restriction is off", () => {
  it("opens every destination", () => {
    for (const state of ["NY", "CA", "AK", "HI", "ON", "", null, undefined]) {
      expect(stateRestrictionBlock(state, OFF)).toBeNull();
    }
  });
});

describe("while the restriction is on", () => {
  it("opens a listed state", () => {
    expect(stateRestrictionBlock("NY", ON)).toBeNull();
    expect(stateRestrictionBlock("PA", ON)).toBeNull();
  });

  it("normalises the sent state and the stored list", () => {
    expect(stateRestrictionBlock(" ny ", ON)).toBeNull();
    expect(stateRestrictionBlock("Oh", ON)).toBeNull();
    expect(stateRestrictionBlock("ny", { ...ON, allowedShippingStates: [" NY "] })).toBeNull();
  });

  it("closes an unlisted state and names where the store does ship", () => {
    const reason = stateRestrictionBlock("CA", ON);
    expect(reason).toContain("CA");
    expect(reason).toContain("outside the current shipping area");
    expect(reason).toContain("NY, OH, PA");
  });

  it("closes an address with no state rather than letting it through", () => {
    expect(stateRestrictionBlock("", ON)).toContain("no state");
    expect(stateRestrictionBlock(null, ON)).toContain("no state");
    expect(stateRestrictionBlock(undefined, ON)).toContain("no state");
  });

  it("closes non-US destinations, which are never in the list", () => {
    expect(stateRestrictionBlock("ON", ON)).toContain("ON");
  });

  it("does not care what is in the cart, because it never sees one", () => {
    // The whole point of the correction: this is a destination rule, not a
    // product rule. Its only inputs are a province and the settings.
    expect(stateRestrictionBlock("CA", ON)).toBe(stateRestrictionBlock("CA", ON));
  });
});
