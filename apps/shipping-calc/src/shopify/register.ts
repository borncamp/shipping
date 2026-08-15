import { ensureShop } from "../config/seed.js";
import { assertNoUserErrors, type AdminClient } from "./admin.js";
import { writeProfileMembership, writeTags } from "./tags.js";
import { WEBHOOK_TOPICS } from "./webhooks.js";

/**
 * One-shot, idempotent registration. Safe to re-run after every deploy.
 *
 * Order matters: the Worker must already be live because we register a callback
 * URL Shopify will immediately probe.
 */

export interface RegisterResult {
  shopId: number;
  callbackUrl: string;
  carrierServiceId: string;
  carrierServiceCreated: boolean;
  profileAttached: boolean;
  zonesAttached: number;
  /** Names of the delivery profiles our rate was added to. */
  profilesAttached: string[];
  webhooksCreated: string[];
  productsCached: number;
  manualSteps: string[];
  warnings: string[];
}

const CARRIER_SERVICE_NAME = "UPS Calculated (Shipping Calc)";

export interface RegisterOptions {
  /**
   * Attach the carrier service to the shipping profile, which makes our rates
   * visible at checkout immediately, in every zone.
   *
   * Off by default on purpose. Everything else registration does is invisible to
   * customers; this one step changes a live storefront. On a store that is still
   * running its previous rate app, attaching adds a second set of options
   * alongside the existing ones and customers pick whichever is cheaper. Opt in
   * only when you are ready to cut over.
   */
  attachToProfile?: boolean;
}

export async function register(
  db: D1Database,
  client: AdminClient,
  shopDomain: string,
  workerOrigin: string,
  options: RegisterOptions = {},
): Promise<RegisterResult> {
  const warnings: string[] = [];
  const manualSteps: string[] = [];

  const { shopId, callbackToken } = await ensureShop(db, shopDomain);
  const callbackUrl = `${workerOrigin.replace(/\/$/, "")}/carrier/rate/${callbackToken}`;

  // --- carrier service ------------------------------------------------------
  const { id: carrierServiceId, created } = await upsertCarrierService(
    client,
    callbackUrl,
  );
  await db
    .prepare(`UPDATE shops SET carrier_service_id = ? WHERE id = ?`)
    .bind(carrierServiceId, shopId)
    .run();

  // --- shipping profile -----------------------------------------------------
  // As of API 2026-10 creating a carrier service no longer adds it to the
  // General profile, so nothing above this point is visible to customers.
  // Attaching is the one destructive-ish step, hence opt-in.
  let profileAttached = false;
  let zonesAttached = 0;
  let profilesAttached: string[] = [];

  if (options.attachToProfile) {
    try {
      const attach = await attachToDeliveryProfile(client, carrierServiceId);
      profileAttached = attach.attached;
      zonesAttached = attach.zonesAttached;
      profilesAttached = attach.profiles;
    } catch (error) {
      warnings.push(`Could not attach to a shipping profile: ${(error as Error).message}`);
    }

    if (!profileAttached) {
      manualSteps.push(
        "Add the carrier-calculated rate manually: Shopify admin > Settings > " +
          "Shipping and delivery > (your profile) > Manage rates > Add rate > " +
          `"Use carrier or app to calculate rates" > select "${CARRIER_SERVICE_NAME}".`,
      );
    }
  } else {
    // Report the ACTUAL state rather than assuming "not attached". Claiming
    // rates are not live when they already are is exactly the kind of confident
    // wrong answer that sends someone debugging the wrong thing.
    try {
      const existing = await findAttachedProfiles(client, carrierServiceId);
      profilesAttached = existing;
      profileAttached = existing.length > 0;
      zonesAttached = existing.length;

      if (existing.length > 0) {
        manualSteps.push(
          `Already live at checkout on: ${existing.join(", ")}. ` +
            "This run did not change that. Use the Settings tab's rate mode to " +
            "control visibility, or remove the rate in Shopify to detach.",
        );
      } else {
        manualSteps.push(
          "Rates are NOT live at checkout -- nothing customer-facing has changed. " +
            "When you are ready to cut over, run `./deploy.sh register --attach`. " +
            "Remove your old app's rate at the same time, or customers will see both.",
        );
      }
    } catch (error) {
      warnings.push(`Could not check shipping profiles: ${(error as Error).message}`);
    }
  }

  // --- webhooks -------------------------------------------------------------
  let webhooksCreated: string[] = [];
  try {
    webhooksCreated = await ensureWebhooks(client, `${workerOrigin}/webhooks/shopify`);
  } catch (error) {
    warnings.push(`Webhook registration failed: ${(error as Error).message}`);
  }

  // --- product tag backfill -------------------------------------------------
  let productsCached = 0;
  try {
    productsCached = await backfillTags(db, client, shopId);
  } catch (error) {
    warnings.push(`Tag backfill failed: ${(error as Error).message}`);
  }

  return {
    shopId,
    callbackUrl,
    carrierServiceId,
    carrierServiceCreated: created,
    profileAttached,
    zonesAttached,
    profilesAttached,
    webhooksCreated,
    productsCached,
    manualSteps,
    warnings,
  };
}

// ---------------------------------------------------------------------------

const CARRIER_SERVICES_QUERY = `
  query CarrierServices {
    carrierServices(first: 50) {
      nodes { id name callbackUrl active }
    }
  }
`;

const CARRIER_SERVICE_CREATE = `
  mutation CarrierServiceCreate($input: DeliveryCarrierServiceCreateInput!) {
    carrierServiceCreate(input: $input) {
      carrierService { id name callbackUrl active }
      userErrors { field message }
    }
  }
`;

const CARRIER_SERVICE_UPDATE = `
  mutation CarrierServiceUpdate($input: DeliveryCarrierServiceUpdateInput!) {
    carrierServiceUpdate(input: $input) {
      carrierService { id name callbackUrl active }
      userErrors { field message }
    }
  }
`;

async function upsertCarrierService(
  client: AdminClient,
  callbackUrl: string,
): Promise<{ id: string; created: boolean }> {
  const existing = await client.request<{
    carrierServices: { nodes: Array<{ id: string; name: string; callbackUrl: string }> };
  }>(CARRIER_SERVICES_QUERY);

  const match = existing.carrierServices.nodes.find((n) => n.name === CARRIER_SERVICE_NAME);

  if (match) {
    if (match.callbackUrl !== callbackUrl) {
      const updated = await client.request<any>(CARRIER_SERVICE_UPDATE, {
        input: { id: match.id, callbackUrl, active: true },
      });
      assertNoUserErrors("carrierServiceUpdate", updated.carrierServiceUpdate?.userErrors);
    }
    return { id: match.id, created: false };
  }

  const result = await client.request<any>(CARRIER_SERVICE_CREATE, {
    input: {
      name: CARRIER_SERVICE_NAME,
      callbackUrl,
      active: true,
      supportsServiceDiscovery: true,
    },
  });
  assertNoUserErrors("carrierServiceCreate", result.carrierServiceCreate?.userErrors);

  const id = result.carrierServiceCreate?.carrierService?.id;
  if (!id) {
    // Almost always the plan gate: carrier-calculated shipping isn't active.
    throw new Error(
      "carrierServiceCreate returned no carrier service. This usually means " +
        "carrier-calculated shipping is not enabled on the store's plan " +
        "(needs Advanced/Plus, or Grow with annual billing).",
    );
  }
  return { id, created: true };
}

// ---------------------------------------------------------------------------

const DELIVERY_PROFILES_QUERY = `
  query DeliveryProfiles {
    deliveryProfiles(first: 10) {
      nodes {
        id
        name
        default
        profileLocationGroups {
          locationGroup { id }
          locationGroupZones(first: 50) {
            nodes {
              zone { id name }
              methodDefinitions(first: 50) {
                nodes {
                  id
                  rateProvider {
                    __typename
                    ... on DeliveryParticipant { id carrierService { id } }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const DELIVERY_PROFILE_UPDATE = `
  mutation DeliveryProfileUpdate($id: ID!, $profile: DeliveryProfileInput!) {
    deliveryProfileUpdate(id: $id, profile: $profile) {
      profile { id }
      userErrors { field message }
    }
  }
`;

/**
 * Attach to EVERY delivery profile, not just the default one.
 *
 * Stores routinely put products into custom profiles for different shipping
 * behaviour. Shopify picks the profile from the products in the cart, so a
 * carrier service attached only to the General profile is simply never asked
 * for rates on those products — silently, with no error anywhere.
 */
async function attachToDeliveryProfile(
  client: AdminClient,
  carrierServiceId: string,
): Promise<{ attached: boolean; zonesAttached: number; profiles: string[] }> {
  const data = await client.request<any>(DELIVERY_PROFILES_QUERY);
  const profiles: any[] = data.deliveryProfiles?.nodes ?? [];
  if (profiles.length === 0) return { attached: false, zonesAttached: 0, profiles: [] };

  let totalZones = 0;
  const touched: string[] = [];

  for (const profile of profiles) {
    const result = await attachToOneProfile(client, carrierServiceId, profile);
    totalZones += result.zones;
    if (result.zones > 0) touched.push(profile.name ?? profile.id);
  }

  return { attached: totalZones > 0, zonesAttached: totalZones, profiles: touched };
}

/** Read-only: which profiles already carry our rate. */
async function findAttachedProfiles(
  client: AdminClient,
  carrierServiceId: string,
): Promise<string[]> {
  const data = await client.request<any>(DELIVERY_PROFILES_QUERY);
  const attached: string[] = [];

  for (const profile of data.deliveryProfiles?.nodes ?? []) {
    const hasOurs = (profile.profileLocationGroups ?? []).some((group: any) =>
      (group.locationGroupZones?.nodes ?? []).some((zone: any) =>
        (zone.methodDefinitions?.nodes ?? []).some(
          (definition: any) =>
            definition?.rateProvider?.carrierService?.id === carrierServiceId,
        ),
      ),
    );
    if (hasOurs) attached.push(profile.name ?? profile.id);
  }
  return attached;
}

async function attachToOneProfile(
  client: AdminClient,
  carrierServiceId: string,
  profile: any,
): Promise<{ zones: number }> {
  const locationGroupsToUpdate: any[] = [];
  let alreadyAttached = 0;
  let toAttach = 0;

  for (const group of profile.profileLocationGroups ?? []) {
    const zonesToUpdate: any[] = [];

    for (const zoneNode of group.locationGroupZones?.nodes ?? []) {
      const hasOurs = (zoneNode.methodDefinitions?.nodes ?? []).some(
        (definition: any) =>
          definition?.rateProvider?.carrierService?.id === carrierServiceId,
      );
      if (hasOurs) {
        alreadyAttached++;
        continue;
      }

      toAttach++;
      zonesToUpdate.push({
        id: zoneNode.zone.id,
        methodDefinitionsToCreate: [
          {
            name: CARRIER_SERVICE_NAME,
            active: true,
            participant: {
              carrierServiceId,
              // Offer whatever services our callback returns, so enabling a new
              // UPS service in the admin UI doesn't need a Shopify-side change.
              adaptToNewServices: true,
              percentageOfRateFee: 0,
            },
          },
        ],
      });
    }

    if (zonesToUpdate.length > 0) {
      locationGroupsToUpdate.push({ id: group.locationGroup.id, zonesToUpdate });
    }
  }

  if (toAttach === 0) return { zones: alreadyAttached };

  const result = await client.request<any>(DELIVERY_PROFILE_UPDATE, {
    id: profile.id,
    profile: { locationGroupsToUpdate },
  });
  assertNoUserErrors(
    `deliveryProfileUpdate(${profile.name ?? profile.id})`,
    result.deliveryProfileUpdate?.userErrors,
  );

  return { zones: toAttach + alreadyAttached };
}

// ---------------------------------------------------------------------------

const WEBHOOK_SUBSCRIPTIONS_QUERY = `
  query WebhookSubscriptions {
    webhookSubscriptions(first: 100) {
      nodes {
        id
        topic
        endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } }
      }
    }
  }
`;

const WEBHOOK_SUBSCRIPTION_CREATE = `
  mutation WebhookSubscriptionCreate(
    $topic: WebhookSubscriptionTopic!
    $webhookSubscription: WebhookSubscriptionInput!
  ) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
      webhookSubscription { id }
      userErrors { field message }
    }
  }
`;

async function ensureWebhooks(client: AdminClient, callbackUrl: string): Promise<string[]> {
  const existing = await client.request<any>(WEBHOOK_SUBSCRIPTIONS_QUERY);
  const present = new Set<string>(
    (existing.webhookSubscriptions?.nodes ?? [])
      .filter((node: any) => node.endpoint?.callbackUrl === callbackUrl)
      .map((node: any) => node.topic),
  );

  const created: string[] = [];
  for (const topic of WEBHOOK_TOPICS) {
    if (present.has(topic)) continue;
    const result = await client.request<any>(WEBHOOK_SUBSCRIPTION_CREATE, {
      topic,
      webhookSubscription: { callbackUrl, format: "JSON" },
    });
    assertNoUserErrors(
      `webhookSubscriptionCreate(${topic})`,
      result.webhookSubscriptionCreate?.userErrors,
    );
    created.push(topic);
  }
  return created;
}

// ---------------------------------------------------------------------------

const PRODUCTS_QUERY = `
  query AllProducts($cursor: String) {
    products(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { id tags status }
    }
  }
`;

const PROFILE_ITEMS_QUERY = `
  query ProfileItems($cursor: String) {
    deliveryProfiles(first: 10) {
      nodes {
        name
        profileItems(first: 250, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { product { id } }
        }
      }
    }
  }
`;

async function backfillTags(
  db: D1Database,
  client: AdminClient,
  shopId: number,
): Promise<number> {
  let cursor: string | null = null;
  let total = 0;

  // Bounded so a huge catalogue can't run past the Worker's CPU budget; the
  // live-lookup path in tags.ts covers anything not cached here.
  for (let page = 0; page < 40; page++) {
    const data: any = await client.request(PRODUCTS_QUERY, { cursor });
    const nodes: Array<{ id: string; tags: string[]; status?: string }> =
      data.products?.nodes ?? [];

    await writeTags(
      db,
      shopId,
      nodes.map((node) => ({
        id: node.id.split("/").pop()!,
        tags: node.tags ?? [],
        status: node.status ?? "ACTIVE",
      })),
    );
    total += nodes.length;

    if (!data.products?.pageInfo?.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }

  await backfillProfileMembership(db, client, shopId);
  return total;
}

/**
 * Record which delivery profile each product belongs to.
 *
 * Not available on product webhooks, so it is only as fresh as the last
 * registration. It feeds the coverage report, never rate matching, so a stale
 * entry mislabels a row rather than mispricing an order.
 */
async function backfillProfileMembership(
  db: D1Database,
  client: AdminClient,
  shopId: number,
): Promise<void> {
  let cursor: string | null = null;

  for (let page = 0; page < 40; page++) {
    const data: any = await client.request(PROFILE_ITEMS_QUERY, { cursor });
    const profiles: any[] = data.deliveryProfiles?.nodes ?? [];

    const entries: Array<{ id: string; profileName: string }> = [];
    let hasNext = false;
    let nextCursor: string | null = null;

    for (const profile of profiles) {
      for (const item of profile.profileItems?.nodes ?? []) {
        const gid = item?.product?.id;
        if (gid) entries.push({ id: gid.split("/").pop()!, profileName: profile.name });
      }
      // Profiles page independently; keep going while any still has more.
      if (profile.profileItems?.pageInfo?.hasNextPage) {
        hasNext = true;
        nextCursor = profile.profileItems.pageInfo.endCursor;
      }
    }

    await writeProfileMembership(db, shopId, entries);
    if (!hasNext) break;
    cursor = nextCursor;
  }
}
