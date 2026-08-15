import { timingSafeEqual } from "../admin/auth.js";

/**
 * Shopify signs webhooks with an HMAC-SHA256 of the raw body, base64-encoded,
 * in X-Shopify-Hmac-Sha256. Verify against the RAW body -- re-serialising the
 * parsed JSON will not reproduce the signature.
 */
export async function verifyWebhookHmac(
  secret: string,
  rawBody: string,
  headerHmac: string | null,
): Promise<boolean> {
  if (!headerHmac) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody),
  );

  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return timingSafeEqual(btoa(binary), headerHmac);
}

export const WEBHOOK_TOPICS = [
  "PRODUCTS_CREATE",
  "PRODUCTS_UPDATE",
  "PRODUCTS_DELETE",
  "APP_UNINSTALLED",
] as const;
