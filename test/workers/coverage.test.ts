import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { writeProfileMembership, writeTags } from "../../src/shopify/tags.js";
import { installFetchStub } from "./fetch-stub.js";
import { resetDatabase, seedShop } from "./helpers.js";

/**
 * The coverage report exists to make tag-based classification's one failure mode
 * visible: an untagged product does not error, it silently falls through to
 * unmatched_tag_behavior and ships in the wrong box at the wrong price.
 */

const BASE = "https://worker.test";
let shopId: number;

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  installFetchStub();
  ({ shopId } = await seedShop("test-shop.myshopify.com"));
});

afterEach(() => vi.unstubAllGlobals());

async function login(): Promise<string> {
  const response = await SELF.fetch(`${BASE}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  return (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

async function coverage(): Promise<any> {
  const cookie = await login();
  const response = await SELF.fetch(`${BASE}/api/admin/coverage`, { headers: { Cookie: cookie } });
  expect(response.status).toBe(200);
  return response.json();
}

describe("GET /api/admin/coverage", () => {
  it("lists active products that match no rule", async () => {
    await writeTags(env.DB, shopId, [
      { id: "111", tags: ["big_tree"], status: "ACTIVE" },
      { id: "222", tags: ["flowering", "spring2025"], status: "ACTIVE" },
    ]);

    const body = await coverage();

    expect(body.totalActive).toBe(2);
    expect(body.totalUncovered).toBe(1);
    const rows = body.profiles.flatMap((p: any) => p.uncovered);
    expect(rows.map((r: any) => r.productId)).toEqual(["222"]);
    // Show what it does have, so it's obvious what to change.
    expect(rows[0].tags).toEqual(["flowering", "spring2025"]);
  });

  it("excludes draft and archived products", async () => {
    await writeTags(env.DB, shopId, [
      { id: "111", tags: ["nope"], status: "DRAFT" },
      { id: "222", tags: ["nope"], status: "ARCHIVED" },
      { id: "333", tags: ["nope"], status: "ACTIVE" },
    ]);

    const body = await coverage();

    expect(body.totalActive).toBe(1);
    expect(body.totalUncovered).toBe(1);
    expect(body.profiles.flatMap((p: any) => p.uncovered).map((r: any) => r.productId))
      .toEqual(["333"]);
  });

  it("groups by delivery profile, worst first", async () => {
    await writeTags(env.DB, shopId, [
      { id: "1", tags: [], status: "ACTIVE" },
      { id: "2", tags: [], status: "ACTIVE" },
      { id: "3", tags: [], status: "ACTIVE" },
      { id: "4", tags: ["big_tree"], status: "ACTIVE" },
    ]);
    await writeProfileMembership(env.DB, shopId, [
      { id: "1", profileName: "plugs" },
      { id: "2", profileName: "plugs" },
      { id: "3", profileName: "woody" },
      { id: "4", profileName: "woody" },
    ]);

    const body = await coverage();

    expect(body.profiles[0].name).toBe("plugs");
    expect(body.profiles[0].uncoveredCount).toBe(2);
    const woody = body.profiles.find((p: any) => p.name === "woody");
    expect(woody.total).toBe(2);
    expect(woody.uncoveredCount).toBe(1);
  });

  it("counts products per tag, including seeded tags nothing carries yet", async () => {
    await writeTags(env.DB, shopId, [
      { id: "111", tags: ["big_tree"], status: "ACTIVE" },
      { id: "222", tags: ["big_tree"], status: "ACTIVE" },
    ]);

    const body = await coverage();
    const counts = Object.fromEntries(body.tagCounts.map((t: any) => [t.tag, t.count]));

    expect(counts["big_tree"]).toBe(2);
    // Seeded vocabulary with nothing tagged yet -- this is the retagging progress bar.
    expect(counts["plug"]).toBe(0);
    expect(counts["big_shrub"]).toBe(0);
  });

  it("agrees with the live matcher on case and whitespace", async () => {
    // Must use the same matchTag the rate path uses, or the report lies.
    await writeTags(env.DB, shopId, [{ id: "111", tags: [" BIG_TREE "], status: "ACTIVE" }]);

    const body = await coverage();
    expect(body.totalUncovered).toBe(0);
  });

  it("does not treat a legacy tag as covering the new snake_case rule", async () => {
    // The whole point of the retagging: `bigtree` must NOT satisfy `big_tree`.
    await writeTags(env.DB, shopId, [{ id: "111", tags: ["bigtree"], status: "ACTIVE" }]);

    const body = await coverage();
    expect(body.totalUncovered).toBe(1);
  });

  it("requires a session", async () => {
    expect((await SELF.fetch(`${BASE}/api/admin/coverage`)).status).toBe(401);
  });
});

describe("shipping tag vocabulary", () => {
  it("is seeded with the standard classes", async () => {
    const cookie = await login();
    const body = await (
      await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } })
    ).json<any>();

    expect(body.shippingTags.map((t: any) => t.tag)).toEqual([
      "big_shrub", "big_tree", "plug", "small_shrub", "small_tree",
    ]);
  });

  it("reports how many active products carry each tag", async () => {
    await writeTags(env.DB, shopId, [
      { id: "111", tags: ["big_tree"], status: "ACTIVE" },
      { id: "222", tags: ["big_tree"], status: "DRAFT" },
    ]);

    const cookie = await login();
    const body = await (
      await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } })
    ).json<any>();

    const big = body.shippingTags.find((t: any) => t.tag === "big_tree");
    expect(big.activeProductCount).toBe(1); // the draft does not count
  });

  it("round-trips edits", async () => {
    const cookie = await login();
    const response = await SELF.fetch(`${BASE}/api/admin/shipping-tags`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify(["big_tree", "  bare_root  ", "big_tree", ""]),
    });

    const body = await response.json<any>();
    // Trimmed, de-duplicated, blanks dropped.
    expect(body.tags).toEqual(["big_tree", "bare_root"]);
  });

  it("warns when a rule uses a tag no active product carries", async () => {
    const cookie = await login();
    const body = await (
      await SELF.fetch(`${BASE}/api/admin/config`, { headers: { Cookie: cookie } })
    ).json<any>();

    // The seeded example boxes reference big_tree/small_tree, and nothing is
    // tagged yet -- exactly the silent no-op this warning exists to catch.
    expect(body.validation.warnings.join(" ")).toMatch(/No active product carries the tag/);
  });
});
