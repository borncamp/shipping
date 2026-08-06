import { describe, expect, it } from "vitest";
import { parseUpsEnv, RATING_VERSION, upsHost } from "./hosts.js";

/**
 * Getting this wrong is silent and expensive: CIE returns synthetic rates, so a
 * production store accidentally pointed at it would quote made-up prices at
 * checkout with no error anywhere.
 */
describe("upsHost", () => {
  it("maps each environment to the right host", () => {
    expect(upsHost("production")).toBe("https://onlinetools.ups.com");
    expect(upsHost("cie")).toBe("https://wwwcie.ups.com");
  });
});

describe("parseUpsEnv", () => {
  it("only ever returns production for the exact string", () => {
    expect(parseUpsEnv("production")).toBe("production");
  });

  it("defaults to the test environment for anything else", () => {
    // Fail safe: an unrecognised value must not send real customers real rates
    // from a half-configured store.
    for (const value of ["cie", "prod", "PRODUCTION", "", null, undefined, "live"]) {
      expect(parseUpsEnv(value as string | null | undefined)).toBe("cie");
    }
  });
});

describe("RATING_VERSION", () => {
  it("is a current, non-deprecated Rating API version", () => {
    // v1, v1601, v1607, 1701, 1707, v2108 and v2205 are all deprecated.
    expect(RATING_VERSION).toBe("v2409");
  });
});
