import { describe, expect, it } from "vitest";
import { matchTag } from "./tags.js";

/**
 * Products carry plenty of tags that have nothing to do with packing ("sale",
 * "new"), so matching only considers tags that appear in a loadout, and among
 * those the first in precedence order wins.
 */
describe("matchTag", () => {
  const precedence = ["BigTree", "SmallTree"];

  it("picks the configured tag and ignores unrelated ones", () => {
    expect(matchTag(["sale", "BigTree", "new"], precedence)).toBe("BigTree");
  });

  it("returns null when no tag is configured", () => {
    expect(matchTag(["sale", "clearance"], precedence)).toBeNull();
    expect(matchTag([], precedence)).toBeNull();
  });

  it("resolves multi-match products by precedence, not product tag order", () => {
    // The product lists SmallTree first, but BigTree has higher precedence.
    expect(matchTag(["SmallTree", "BigTree"], precedence)).toBe("BigTree");
    expect(matchTag(["SmallTree", "BigTree"], ["SmallTree", "BigTree"])).toBe("SmallTree");
  });

  it("matches case-insensitively, since tags are typed by hand", () => {
    expect(matchTag(["bigtree"], precedence)).toBe("BigTree");
    expect(matchTag(["BIGTREE"], precedence)).toBe("BigTree");
  });

  it("tolerates surrounding whitespace on both sides", () => {
    expect(matchTag([" BigTree "], precedence)).toBe("BigTree");
    expect(matchTag(["BigTree"], [" BigTree "])).toBe(" BigTree ");
  });

  it("returns the configured spelling, not the product's spelling", () => {
    // The packer keys boxes off the configured tag, so casing must be normalised
    // to the configuration or lookups miss.
    expect(matchTag(["bigTREE"], precedence)).toBe("BigTree");
  });

  it("returns null when nothing is configured at all", () => {
    expect(matchTag(["BigTree"], [])).toBeNull();
  });
});
