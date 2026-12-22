/**
 * A complete `Settings` for tests.
 *
 * Exists because three test files each hand-rolled one, so every new setting
 * broke all three. Not used by the worker.
 */
import type { Settings } from "../config/repo.js";

export const TEST_SETTINGS: Settings = {
  origin: {},
  residentialDefault: true,
  customerClassification: "01",
  upsEnv: "cie",
  handlingFeeCents: 0,
  fallbackMode: "flat_per_box",
  fallbackCentsPerBox: 2500,
  unmatchedTagBehavior: "own_box",
  rateMode: "live",
  testModeKeyword: "Biggles McGoo",
  rateDescription: "Tracking number provided",
  plugFlatRateCents: 1400,
  plugFreeThresholdCents: 4900,
  plugTag: "plug",
  plugDisplayName: "First Week of May - UPS",
  mixedDisplayName:
    "Trees & shrubs: first full week of April / Plugs: first week of May - UPS",
  stateRestrictionEnabled: false,
  allowedShippingStates: ["NY", "PA", "OH"],
};
