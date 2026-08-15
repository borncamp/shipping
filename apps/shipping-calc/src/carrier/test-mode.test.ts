import { describe, expect, it } from "vitest";
import { testKeywordMatches } from "./test-mode.js";
import type { CarrierAddress } from "../shopify/types.js";

function address(overrides: Partial<CarrierAddress> = {}): CarrierAddress {
  return {
    country: "US",
    postal_code: "14222",
    province: "NY",
    city: "Buffalo",
    name: "Jane Shopper",
    address1: "500 Elmwood Ave",
    address2: null,
    company_name: null,
    ...overrides,
  };
}

const KEYWORD = "Biggles McGoo";

describe("testKeywordMatches", () => {
  it("matches the keyword in the destination name", () => {
    expect(testKeywordMatches(address({ name: "Biggles McGoo" }), KEYWORD)).toBe(true);
  });

  it("does not match an ordinary customer", () => {
    expect(testKeywordMatches(address(), KEYWORD)).toBe(false);
  });

  it("is case-insensitive, since checkout capitalisation varies", () => {
    expect(testKeywordMatches(address({ name: "biggles mcgoo" }), KEYWORD)).toBe(true);
    expect(testKeywordMatches(address({ name: "BIGGLES MCGOO" }), KEYWORD)).toBe(true);
  });

  it("matches as a substring so a surname can be appended", () => {
    expect(testKeywordMatches(address({ name: "Biggles McGoo Jr" }), KEYWORD)).toBe(true);
    expect(testKeywordMatches(address({ name: "Mr Biggles McGoo" }), KEYWORD)).toBe(true);
  });

  it("accepts the keyword in company or street fields too", () => {
    // Shopify does not always populate `name` on a rate request, so there has to
    // be more than one place to type it.
    expect(testKeywordMatches(address({ name: null, company_name: "Biggles McGoo" }), KEYWORD)).toBe(true);
    expect(testKeywordMatches(address({ name: null, address1: "1 Biggles McGoo Way" }), KEYWORD)).toBe(true);
    expect(testKeywordMatches(address({ name: null, address2: "Biggles McGoo" }), KEYWORD)).toBe(true);
  });

  it("tolerates every field being null", () => {
    expect(
      testKeywordMatches(
        address({ name: null, address1: null, address2: null, company_name: null }),
        KEYWORD,
      ),
    ).toBe(false);
  });

  it("ignores surrounding whitespace in the configured keyword", () => {
    expect(testKeywordMatches(address({ name: "Biggles McGoo" }), "  Biggles McGoo  ")).toBe(true);
  });

  it("never matches on an empty keyword", () => {
    // A blank keyword matching everything would silently expose rates to all
    // customers; matching nothing would silently hide them from everyone. Both
    // are bad, so an empty keyword is treated as no match and the admin API
    // refuses to store one.
    expect(testKeywordMatches(address({ name: "anything" }), "")).toBe(false);
    expect(testKeywordMatches(address({ name: "anything" }), "   ")).toBe(false);
  });

  it("supports a custom keyword", () => {
    expect(testKeywordMatches(address({ name: "ZZTOPTEST" }), "zztoptest")).toBe(true);
  });
});
