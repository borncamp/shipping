import { cacheGet, cacheSet } from "../config/cache.js";
import { createAdminClient, type AdminClient } from "./admin.js";

/**
 * Shopify Admin API authentication.
 *
 * Since 1 Jan 2026 you can no longer create a legacy custom app in the Shopify
 * admin and copy a permanent access token out of it. Apps are created in the Dev
 * Dashboard and must obtain a token through OAuth.
 *
 * For an app installed on a store in its own organisation, the right flow is the
 * client credentials grant: server to server, no browser redirect, no session
 * storage. Tokens last 24 hours, so we cache them the same way we cache the UPS
 * token.
 *
 * This module is the single seam where auth lives. Supporting other merchants
 * later means adding the authorization code grant here and nothing else.
 */

const EXPIRY_MARGIN_SECONDS = 300;

interface TokenResponse {
  access_token: string;
  scope?: string;
  expires_in?: number | string;
}

export async function getShopifyAccessToken(
  db: D1Database,
  shopDomain: string,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const cacheKey = `shopify:token:${shopDomain}`;
  const cached = await cacheGet(db, cacheKey);
  if (cached) return cached;

  const response = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }).toString(),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Shopify client credentials grant failed (${response.status}): ${text.slice(0, 500)}. ` +
        "Check that the app is installed on this store and that the app and store " +
        "belong to the same Shopify organization.",
    );
  }

  let data: TokenResponse;
  try {
    data = JSON.parse(text) as TokenResponse;
  } catch {
    throw new Error(`Shopify returned a non-JSON token response: ${text.slice(0, 200)}`);
  }

  if (!data.access_token) {
    throw new Error("Shopify token response contained no access_token");
  }

  // Documented as 86399s. Refresh early so a request never carries a token that
  // expires mid-flight.
  const expiresIn = Number(data.expires_in) || 86_400;
  const ttl = Math.max(60, expiresIn - EXPIRY_MARGIN_SECONDS);
  await cacheSet(db, cacheKey, data.access_token, ttl);

  return data.access_token;
}

/** Build an Admin API client, resolving a token first. */
export async function adminClientFor(
  db: D1Database,
  shopDomain: string,
  clientId: string,
  clientSecret: string,
  apiVersion: string,
  timeoutMs = 5000,
): Promise<AdminClient> {
  const token = await getShopifyAccessToken(db, shopDomain, clientId, clientSecret);
  return createAdminClient(shopDomain, token, apiVersion, timeoutMs);
}
