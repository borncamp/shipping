import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminClient } from "../../src/shopify/admin.js";
import { register } from "../../src/shopify/register.js";
import { installFetchStub, type FetchStub } from "./fetch-stub.js";
import { resetDatabase } from "./helpers.js";

/**
 * Registration runs once at install and is the difference between "rates appear
 * at checkout" and "nothing happens". It also has to be safe to re-run after
 * every deploy, so idempotence is tested as hard as the happy path.
 */

const SHOP = "test-shop.myshopify.com";
const ORIGIN = "https://worker.test";
const CARRIER_NAME = "UPS Calculated (Shipping Calc)";
const CARRIER_GID = "gid://shopify/DeliveryCarrierService/1";

let http: FetchStub;

beforeEach(async () => {
  await resetDatabase();
  http = installFetchStub();
  http.graphql = defaultGraphQL();
});

afterEach(() => vi.unstubAllGlobals());

function client() {
  return createAdminClient(SHOP, "shpat_test", "2026-10", 20_000);
}

/** Attaching is opt-in, so most cases exercise it explicitly. */
function run() {
  return register(env.DB, client(), SHOP, ORIGIN, { attachToProfile: true });
}

/** The default path: register everything without touching live checkout. */
function runWithoutAttach() {
  return register(env.DB, client(), SHOP, ORIGIN);
}

/** A store with one default profile, one location group, two zones, nothing attached. */
function defaultGraphQL(): FetchStub["graphql"] {
  return {
    CarrierServices: { carrierServices: { nodes: [] } },
    CarrierServiceCreate: {
      carrierServiceCreate: {
        carrierService: { id: CARRIER_GID, name: CARRIER_NAME, callbackUrl: "", active: true },
        userErrors: [],
      },
    },
    CarrierServiceUpdate: {
      carrierServiceUpdate: {
        carrierService: { id: CARRIER_GID, name: CARRIER_NAME, callbackUrl: "", active: true },
        userErrors: [],
      },
    },
    DeliveryProfiles: {
      deliveryProfiles: {
        nodes: [
          {
            id: "gid://shopify/DeliveryProfile/1",
            name: "General",
            default: true,
            profileLocationGroups: [
              {
                locationGroup: { id: "gid://shopify/DeliveryLocationGroup/1" },
                locationGroupZones: {
                  nodes: [
                    {
                      zone: { id: "gid://shopify/DeliveryZone/1", name: "Domestic" },
                      methodDefinitions: { nodes: [] },
                    },
                    {
                      zone: { id: "gid://shopify/DeliveryZone/2", name: "Rest of world" },
                      methodDefinitions: { nodes: [] },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
    DeliveryProfileUpdate: {
      deliveryProfileUpdate: { profile: { id: "gid://shopify/DeliveryProfile/1" }, userErrors: [] },
    },
    WebhookSubscriptions: { webhookSubscriptions: { nodes: [] } },
    WebhookSubscriptionCreate: {
      webhookSubscriptionCreate: { webhookSubscription: { id: "gid://x" }, userErrors: [] },
    },
    ProfileItems: {
      deliveryProfiles: {
        nodes: [
          {
            name: "General profile",
            profileItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        ],
      },
    },
    AllProducts: {
      products: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { id: "gid://shopify/Product/111", tags: ["big_tree"] },
          { id: "gid://shopify/Product/222", tags: ["small_tree", "sale"] },
        ],
      },
    },
  };
}

describe("register: fresh install", () => {
  it("creates the carrier service with a callback URL bound to the shop token", async () => {
    const result = await run();

    expect(result.carrierServiceCreated).toBe(true);
    expect(result.carrierServiceId).toBe(CARRIER_GID);
    expect(result.callbackUrl).toMatch(
      new RegExp(`^${ORIGIN}/carrier/rate/[0-9a-f]{32}$`),
    );

    const created = http.graphqlCalls.find((c) => c.operation === "CarrierServiceCreate");
    expect(created!.variables.input).toMatchObject({
      name: CARRIER_NAME,
      callbackUrl: result.callbackUrl,
      active: true,
    });
  });

  it("persists the carrier service id against the shop", async () => {
    const result = await run();

    const row = await env.DB.prepare(
      `SELECT carrier_service_id, callback_token FROM shops WHERE shop_domain = ?`,
    )
      .bind(SHOP)
      .first<{ carrier_service_id: string; callback_token: string }>();

    expect(row!.carrier_service_id).toBe(CARRIER_GID);
    expect(result.callbackUrl).toContain(row!.callback_token);
  });

  it("attaches the carrier service to every zone of the default profile", async () => {
    const result = await run();

    expect(result.profileAttached).toBe(true);
    expect(result.zonesAttached).toBe(2);
    expect(result.manualSteps).toEqual([]);

    const update = http.graphqlCalls.find((c) => c.operation === "DeliveryProfileUpdate");
    const groups = update!.variables.profile.locationGroupsToUpdate;
    expect(groups).toHaveLength(1);
    expect(groups[0].zonesToUpdate).toHaveLength(2);

    const definition = groups[0].zonesToUpdate[0].methodDefinitionsToCreate[0];
    expect(definition.active).toBe(true);
    expect(definition.participant).toMatchObject({
      carrierServiceId: CARRIER_GID,
      // Without this, enabling a new UPS service in our admin UI would need a
      // Shopify-side change too.
      adaptToNewServices: true,
    });
  });

  it("subscribes all four webhooks to our endpoint", async () => {
    const result = await run();

    expect(result.webhooksCreated).toEqual([
      "PRODUCTS_CREATE",
      "PRODUCTS_UPDATE",
      "PRODUCTS_DELETE",
      "APP_UNINSTALLED",
    ]);

    const creates = http.graphqlCalls.filter(
      (c) => c.operation === "WebhookSubscriptionCreate",
    );
    for (const call of creates) {
      expect(call.variables.webhookSubscription.callbackUrl).toBe(
        `${ORIGIN}/webhooks/shopify`,
      );
      expect(call.variables.webhookSubscription.format).toBe("JSON");
    }
  });

  it("backfills the product tag cache", async () => {
    const result = await run();

    expect(result.productsCached).toBe(2);

    const rows = await env.DB.prepare(
      `SELECT product_id, tags_json FROM product_tags ORDER BY product_id`,
    ).all<{ product_id: string; tags_json: string }>();

    expect(rows.results.map((r) => r.product_id)).toEqual(["111", "222"]);
    expect(JSON.parse(rows.results[0]!.tags_json)).toEqual(["big_tree"]);
  });

  it("seeds default boxes and services as part of install", async () => {
    await run();

    const boxes = await env.DB.prepare(`SELECT COUNT(*) AS n FROM boxes`).first<{ n: number }>();
    const services = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM service_config`,
    ).first<{ n: number }>();

    expect(boxes!.n).toBe(2);
    expect(services!.n).toBe(4);
  });

  it("reports no warnings on a clean run", async () => {
    const result = await run();
    expect(result.warnings).toEqual([]);
  });
});

describe("register: does not touch live checkout by default", () => {
  it("registers everything but leaves the shipping profile alone", async () => {
    const result = await runWithoutAttach();

    // The carrier service, webhooks and tag cache are all invisible to
    // customers. Attaching is the only step that changes a live storefront.
    expect(result.carrierServiceId).toBe(CARRIER_GID);
    expect(result.webhooksCreated).toHaveLength(4);
    expect(result.productsCached).toBe(2);

    expect(result.profileAttached).toBe(false);
    expect(result.zonesAttached).toBe(0);
    // Reading the profiles is fine and expected -- that is how it reports
    // whether rates are already live. Mutating them is what must not happen.
    expect(
      http.graphqlCalls.some((c) => c.operation === "DeliveryProfileUpdate"),
    ).toBe(false);
  });

  it("says plainly that rates are not live yet, and how to go live", async () => {
    const result = await runWithoutAttach();

    expect(result.manualSteps).toHaveLength(1);
    expect(result.manualSteps[0]).toMatch(/NOT live at checkout/);
    expect(result.manualSteps[0]).toContain("--attach");
    // Warn about the double-rates trap when cutting over from another app.
    expect(result.manualSteps[0]).toMatch(/customers will see both/);
  });

  it("reports the truth when already attached from an earlier run", async () => {
    // Claiming "not live" while the rate is in fact live at checkout would send
    // someone debugging entirely the wrong thing.
    http.graphql.DeliveryProfiles = {
      deliveryProfiles: {
        nodes: [
          {
            id: "gid://shopify/DeliveryProfile/1",
            name: "woody",
            default: true,
            profileLocationGroups: [
              {
                locationGroup: { id: "gid://lg/1" },
                locationGroupZones: {
                  nodes: [
                    {
                      zone: { id: "gid://z/1", name: "US" },
                      methodDefinitions: {
                        nodes: [
                          {
                            id: "gid://md/1",
                            rateProvider: {
                              __typename: "DeliveryParticipant",
                              carrierService: { id: CARRIER_GID },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    };

    const result = await runWithoutAttach();

    expect(result.profileAttached).toBe(true);
    expect(result.profilesAttached).toEqual(["woody"]);
    expect(result.manualSteps[0]).toMatch(/Already live at checkout on: woody/);
    expect(result.manualSteps[0]).not.toMatch(/NOT live/);
    // Still must not have modified anything.
    expect(http.graphqlCalls.some((c) => c.operation === "DeliveryProfileUpdate")).toBe(false);
  });
});

describe("register: multiple delivery profiles", () => {
  /** A store that puts products into custom profiles, as most real ones do. */
  function threeProfiles(attachedTo: string[] = []) {
    const profile = (id: string, name: string, isDefault: boolean) => ({
      id: `gid://shopify/DeliveryProfile/${id}`,
      name,
      default: isDefault,
      profileLocationGroups: [
        {
          locationGroup: { id: `gid://shopify/DeliveryLocationGroup/${id}` },
          locationGroupZones: {
            nodes: [
              {
                zone: { id: `gid://shopify/DeliveryZone/${id}`, name: "US" },
                methodDefinitions: {
                  nodes: attachedTo.includes(name)
                    ? [
                        {
                          id: `gid://md/${id}`,
                          rateProvider: {
                            __typename: "DeliveryParticipant",
                            carrierService: { id: CARRIER_GID },
                          },
                        },
                      ]
                    : [],
                },
              },
            ],
          },
        },
      ],
    });

    return {
      deliveryProfiles: {
        nodes: [
          profile("1", "General profile", true),
          profile("2", "plugs", false),
          profile("3", "woody", false),
        ],
      },
    };
  }

  it("attaches to every profile, not just the default one", async () => {
    // Shopify picks the profile from the products in the cart. A carrier service
    // on the General profile alone is simply never asked for rates on products
    // that live in a custom profile -- silently, with no error anywhere.
    http.graphql.DeliveryProfiles = threeProfiles();

    const result = await run();

    expect(result.profilesAttached.sort()).toEqual(["General profile", "plugs", "woody"]);
    expect(result.zonesAttached).toBe(3);

    const updates = http.graphqlCalls.filter((c) => c.operation === "DeliveryProfileUpdate");
    expect(updates).toHaveLength(3);
    expect(updates.map((u) => u.variables.id).sort()).toEqual([
      "gid://shopify/DeliveryProfile/1",
      "gid://shopify/DeliveryProfile/2",
      "gid://shopify/DeliveryProfile/3",
    ]);
  });

  it("skips profiles already carrying our rate and fills in the rest", async () => {
    http.graphql.DeliveryProfiles = threeProfiles(["General profile"]);

    const result = await run();

    const updates = http.graphqlCalls.filter((c) => c.operation === "DeliveryProfileUpdate");
    expect(updates.map((u) => u.variables.id).sort()).toEqual([
      "gid://shopify/DeliveryProfile/2",
      "gid://shopify/DeliveryProfile/3",
    ]);
    // All three end up covered, one of them without needing a mutation.
    expect(result.zonesAttached).toBe(3);
  });

  it("names the failing profile when one update is rejected", async () => {
    http.graphql.DeliveryProfiles = threeProfiles();
    http.graphql.DeliveryProfileUpdate = (variables: any) =>
      variables.id === "gid://shopify/DeliveryProfile/2"
        ? {
            deliveryProfileUpdate: {
              profile: null,
              userErrors: [{ message: "Zone is locked" }],
            },
          }
        : { deliveryProfileUpdate: { profile: { id: variables.id }, userErrors: [] } };

    const result = await run();

    expect(result.warnings.join(" ")).toContain("plugs");
    expect(result.warnings.join(" ")).toContain("Zone is locked");
  });
});

describe("register: idempotence", () => {
  it("does not recreate a carrier service that already points at us", async () => {
    const first = await run();

    http.graphqlCalls.length = 0;
    http.graphql.CarrierServices = {
      carrierServices: {
        nodes: [{ id: CARRIER_GID, name: CARRIER_NAME, callbackUrl: first.callbackUrl }],
      },
    };

    const second = await run();

    expect(second.carrierServiceCreated).toBe(false);
    expect(second.carrierServiceId).toBe(CARRIER_GID);
    expect(http.graphqlCalls.some((c) => c.operation === "CarrierServiceCreate")).toBe(false);
    expect(http.graphqlCalls.some((c) => c.operation === "CarrierServiceUpdate")).toBe(false);
  });

  it("updates the callback URL when the worker moved", async () => {
    await run();

    http.graphqlCalls.length = 0;
    http.graphql.CarrierServices = {
      carrierServices: {
        nodes: [
          { id: CARRIER_GID, name: CARRIER_NAME, callbackUrl: "https://old.example/carrier/rate/x" },
        ],
      },
    };

    const result = await run();

    const update = http.graphqlCalls.find((c) => c.operation === "CarrierServiceUpdate");
    expect(update).toBeDefined();
    expect(update!.variables.input).toMatchObject({ id: CARRIER_GID, active: true });
    expect(update!.variables.input.callbackUrl).toBe(result.callbackUrl);
  });

  it("keeps the same callback token across re-runs", async () => {
    const first = await run();
    const second = await run();
    expect(second.callbackUrl).toBe(first.callbackUrl);
  });

  it("skips zones that already have our rate attached", async () => {
    http.graphql.DeliveryProfiles = {
      deliveryProfiles: {
        nodes: [
          {
            id: "gid://shopify/DeliveryProfile/1",
            default: true,
            profileLocationGroups: [
              {
                locationGroup: { id: "gid://shopify/DeliveryLocationGroup/1" },
                locationGroupZones: {
                  nodes: [
                    {
                      zone: { id: "gid://shopify/DeliveryZone/1", name: "Domestic" },
                      methodDefinitions: {
                        nodes: [
                          {
                            id: "gid://md/1",
                            rateProvider: {
                              __typename: "DeliveryParticipant",
                              id: "gid://p/1",
                              carrierService: { id: CARRIER_GID },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    };

    const result = await run();

    expect(result.profileAttached).toBe(true);
    expect(result.zonesAttached).toBe(1);
    // Nothing to add, so no mutation should be sent.
    expect(http.graphqlCalls.some((c) => c.operation === "DeliveryProfileUpdate")).toBe(false);
  });

  it("does not duplicate webhooks that already exist", async () => {
    http.graphql.WebhookSubscriptions = {
      webhookSubscriptions: {
        nodes: ["PRODUCTS_CREATE", "PRODUCTS_UPDATE"].map((topic) => ({
          id: `gid://w/${topic}`,
          topic,
          endpoint: {
            __typename: "WebhookHttpEndpoint",
            callbackUrl: `${ORIGIN}/webhooks/shopify`,
          },
        })),
      },
    };

    const result = await run();

    expect(result.webhooksCreated).toEqual(["PRODUCTS_DELETE", "APP_UNINSTALLED"]);
  });

  it("re-creates a webhook pointing at a stale URL", async () => {
    http.graphql.WebhookSubscriptions = {
      webhookSubscriptions: {
        nodes: [
          {
            id: "gid://w/1",
            topic: "PRODUCTS_UPDATE",
            endpoint: {
              __typename: "WebhookHttpEndpoint",
              callbackUrl: "https://old.example/webhooks/shopify",
            },
          },
        ],
      },
    };

    const result = await run();
    expect(result.webhooksCreated).toContain("PRODUCTS_UPDATE");
  });
});

describe("register: the plan gate", () => {
  it("explains the plan requirement when Shopify returns no carrier service", async () => {
    http.graphql.CarrierServiceCreate = {
      carrierServiceCreate: { carrierService: null, userErrors: [] },
    };

    await expect(run()).rejects.toThrow(/carrier-calculated shipping is not enabled/i);
  });

  it("surfaces userErrors from carrierServiceCreate", async () => {
    http.graphql.CarrierServiceCreate = {
      carrierServiceCreate: {
        carrierService: null,
        userErrors: [{ field: ["callbackUrl"], message: "Callback url is invalid" }],
      },
    };

    await expect(run()).rejects.toThrow(/Callback url is invalid/);
  });
});

describe("register: degraded paths", () => {
  it("falls back to manual instructions when the profile attach fails", async () => {
    http.graphql.DeliveryProfileUpdate = {
      deliveryProfileUpdate: {
        profile: null,
        userErrors: [{ field: ["profile"], message: "Not supported on this plan" }],
      },
    };

    const result = await run();

    expect(result.profileAttached).toBe(false);
    expect(result.warnings.join(" ")).toContain("Not supported on this plan");
    expect(result.manualSteps).toHaveLength(1);
    expect(result.manualSteps[0]).toContain("Shipping and delivery");
    expect(result.manualSteps[0]).toContain(CARRIER_NAME);

    // Registration must still complete the rest of its work.
    expect(result.carrierServiceId).toBe(CARRIER_GID);
    expect(result.webhooksCreated).toHaveLength(4);
  });

  it("gives manual instructions when the shop has no delivery profile", async () => {
    http.graphql.DeliveryProfiles = { deliveryProfiles: { nodes: [] } };

    const result = await run();

    expect(result.profileAttached).toBe(false);
    expect(result.manualSteps).toHaveLength(1);
  });

  it("uses the first profile when none is marked default", async () => {
    const profiles: any = http.graphql.DeliveryProfiles;
    profiles.deliveryProfiles.nodes[0].default = false;

    const result = await run();
    expect(result.profileAttached).toBe(true);
  });

  it("warns but does not fail when webhook registration errors", async () => {
    http.graphql.WebhookSubscriptionCreate = {
      webhookSubscriptionCreate: {
        webhookSubscription: null,
        userErrors: [{ message: "Address is invalid" }],
      },
    };

    const result = await run();

    expect(result.warnings.join(" ")).toContain("Webhook registration failed");
    expect(result.carrierServiceId).toBe(CARRIER_GID);
    // Tag backfill still runs afterwards.
    expect(result.productsCached).toBe(2);
  });

  it("warns but does not fail when the tag backfill errors", async () => {
    http.graphqlStatus.AllProducts = 500;

    const result = await run();

    expect(result.productsCached).toBe(0);
    expect(result.warnings.join(" ")).toContain("Tag backfill failed");
    expect(result.carrierServiceId).toBe(CARRIER_GID);
    expect(result.profileAttached).toBe(true);
  });

  it("trims a trailing slash off the worker origin", async () => {
    const result = await register(env.DB, client(), SHOP, `${ORIGIN}/`);
    expect(result.callbackUrl).not.toContain("//carrier");
  });
});

describe("register: tag backfill paging", () => {
  it("follows pagination until the last page", async () => {
    let page = 0;
    http.graphql.AllProducts = () => {
      page++;
      return {
        products: {
          pageInfo: { hasNextPage: page < 3, endCursor: `cursor-${page}` },
          nodes: [
            { id: `gid://shopify/Product/${page}0`, tags: ["big_tree"] },
            { id: `gid://shopify/Product/${page}1`, tags: ["small_tree"] },
          ],
        },
      };
    };

    const result = await run();

    expect(page).toBe(3);
    expect(result.productsCached).toBe(6);
  });

  it("passes the previous cursor on each page", async () => {
    let page = 0;
    http.graphql.AllProducts = (variables) => {
      page++;
      if (page === 2) expect(variables.cursor).toBe("cursor-1");
      return {
        products: {
          pageInfo: { hasNextPage: page < 2, endCursor: `cursor-${page}` },
          nodes: [],
        },
      };
    };

    await run();
    expect(page).toBe(2);
  });

  it("stops at the page cap rather than running past the CPU budget", async () => {
    let page = 0;
    http.graphql.AllProducts = () => {
      page++;
      return {
        products: {
          pageInfo: { hasNextPage: true, endCursor: `c${page}` },
          nodes: [{ id: `gid://shopify/Product/${page}`, tags: [] }],
        },
      };
    };

    await run();
    expect(page).toBe(40);
  });

  it("tolerates a product with no tags", async () => {
    http.graphql.AllProducts = {
      products: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ id: "gid://shopify/Product/111", tags: null }],
      },
    };

    const result = await run();
    expect(result.productsCached).toBe(1);

    const row = await env.DB.prepare(
      `SELECT tags_json FROM product_tags WHERE product_id = '111'`,
    ).first<{ tags_json: string }>();
    expect(JSON.parse(row!.tags_json)).toEqual([]);
  });
});
