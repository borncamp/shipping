import { describe, expect, it } from "vitest";
import { matchTag } from "./tags.js";

/**
 * Products carry plenty of tags that have nothing to do with packing ("sale",
 * "new"), so matching only considers tags that appear in a loadout, and among
 * those the first in precedence order wins.
 */
describe("matchTag", () => {
  const precedence = ["big_tree", "small_tree"];

  it("picks the configured tag and ignores unrelated ones", () => {
    expect(matchTag(["sale", "big_tree", "new"], precedence)).toBe("big_tree");
  });

  it("returns null when no tag is configured", () => {
    expect(matchTag(["sale", "clearance"], precedence)).toBeNull();
    expect(matchTag([], precedence)).toBeNull();
  });

  it("resolves multi-match products by precedence, not product tag order", () => {
    // The product lists small_tree first, but big_tree has higher precedence.
    expect(matchTag(["small_tree", "big_tree"], precedence)).toBe("big_tree");
    expect(matchTag(["small_tree", "big_tree"], ["small_tree", "big_tree"])).toBe("small_tree");
  });

  it("matches case-insensitively, since tags are typed by hand", () => {
    expect(matchTag(["BIG_TREE"], precedence)).toBe("big_tree");
    expect(matchTag(["Big_Tree"], precedence)).toBe("big_tree");
  });

  it("tolerates surrounding whitespace on both sides", () => {
    expect(matchTag([" big_tree "], precedence)).toBe("big_tree");
    expect(matchTag(["big_tree"], [" big_tree "])).toBe(" big_tree ");
  });

  it("returns the configured spelling, not the product's spelling", () => {
    // The packer keys boxes off the configured tag, so casing must be normalised
    // to the configuration or lookups miss.
    expect(matchTag(["BIG_tree"], precedence)).toBe("big_tree");
  });

  it("returns null when nothing is configured at all", () => {
    expect(matchTag(["big_tree"], [])).toBeNull();
  });
});
