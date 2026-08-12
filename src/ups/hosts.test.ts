import { describe, expect, it } from "vitest";
import { parseUpsEnv, RATING_VERSION, upsHost } from "./hosts.js";

/**
 * Getting this wrong is silent and expensive: CIE returns synthetic rates, so a
 * store accidentally pointed at it quotes made-up prices at checkout with no
 * error anywhere.
 */
describe("upsHost", () => {
  it("maps each environment to the right host", () => {
    expect(upsHost("production")).toBe("https://onlinetools.ups.com");
    expect(upsHost("cie")).toBe("https://wwwcie.ups.com");
  });
});

describe("parseUpsEnv", () => {
  it("only ever returns cie for the exact string", () => {
    expect(parseUpsEnv("cie")).toBe("cie");
  });

  it("defaults to production for anything else", () => {
    // The fail-safe runs this direction on purpose. Production Rating is a
    // read-only quote that buys nothing, so there is nothing to protect against;
    // CIE returns fabricated prices, so falling back to it is the dangerous
    // outcome.
    for (const value of ["production", "prod", "CIE", "", null, undefined, "test"]) {
      expect(parseUpsEnv(value as string | null | undefined)).toBe("production");
    }
  });
});

describe("RATING_VERSION", () => {
  it("is a current, non-deprecated Rating API version", () => {
    // v1, v1601, v1607, 1701, 1707, v2108 and v2205 are all deprecated.
    expect(RATING_VERSION).toBe("v2409");
  });
});
