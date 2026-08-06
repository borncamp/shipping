import { cacheGet, cacheSet } from "../config/cache.js";
import { upsHost, type UpsEnv } from "./hosts.js";

/**
 * UPS OAuth 2.0 client-credentials. Tokens live ~4 hours; we cache them in D1
 * (shared across isolates) with a safety margin so we don't hand a
 * nearly-expired token to a rate request.
 */

const EXPIRY_MARGIN_SECONDS = 300;

interface TokenResponse {
  access_token: string;
  expires_in: string | number;
  token_type: string;
}

export async function getUpsToken(
  db: D1Database,
  env: UpsEnv,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const cacheKey = `ups:token:${env}`;
  const cached = await cacheGet(db, cacheKey);
  if (cached) return cached;

  const credentials = btoa(`${clientId}:${clientSecret}`);
  const response = await fetch(`${upsHost(env)}/security/v1/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`UPS OAuth failed (${response.status}): ${body.slice(0, 500)}`);
  }

  const data = (await response.json()) as TokenResponse;
  if (!data.access_token) throw new Error("UPS OAuth returned no access_token");

  const expiresIn = Number(data.expires_in) || 14400;
  const ttl = Math.max(60, expiresIn - EXPIRY_MARGIN_SECONDS);
  await cacheSet(db, cacheKey, data.access_token, ttl);

  return data.access_token;
}
