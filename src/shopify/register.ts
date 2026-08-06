import { ensureShop } from "../config/seed.js";
import { assertNoUserErrors, type AdminClient } from "./admin.js";
import { writeTags } from "./tags.js";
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
  webhooksCreated: string[];
  productsCached: number;
  manualSteps: string[];
  warnings: string[];
}

const CARRIER_SERVICE_NAME = "UPS Calculated (Shipping Calc)";

export async function register(
  db: D1Database,
  client: AdminClient,
  shopDomain: string,
  workerOrigin: string,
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
  // General profile. If this doesn't land, rates silently never appear at
  // checkout, so verify and fall back to telling the merchant where to click.
  let profileAttached = false;
  let zonesAttached = 0;
  try {
    const attach = await attachToDeliveryProfile(client, carrierServiceId);
    profileAttached = attach.attached;
    zonesAttached = attach.zonesAttached;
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

async function attachToDeliveryProfile(
  client: AdminClient,
  carrierServiceId: string,
): Promise<{ attached: boolean; zonesAttached: number }> {
  const data = await client.request<any>(DELIVERY_PROFILES_QUERY);
  const profiles: any[] = data.deliveryProfiles?.nodes ?? [];
  const profile = profiles.find((p) => p.default) ?? profiles[0];
  if (!profile) return { attached: false, zonesAttached: 0 };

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

  if (toAttach === 0) {
    return { attached: alreadyAttached > 0, zonesAttached: alreadyAttached };
  }

  const result = await client.request<any>(DELIVERY_PROFILE_UPDATE, {
    id: profile.id,
    profile: { locationGroupsToUpdate },
  });
  assertNoUserErrors("deliveryProfileUpdate", result.deliveryProfileUpdate?.userErrors);

  return { attached: true, zonesAttached: toAttach + alreadyAttached };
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
      nodes { id tags }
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
    const nodes: Array<{ id: string; tags: string[] }> = data.products?.nodes ?? [];

    await writeTags(
      db,
      shopId,
      nodes.map((node) => ({ id: node.id.split("/").pop()!, tags: node.tags ?? [] })),
    );
    total += nodes.length;

    if (!data.products?.pageInfo?.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }

  return total;
}
