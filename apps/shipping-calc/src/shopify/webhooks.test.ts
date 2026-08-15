import { describe, expect, it } from "vitest";
import { verifyWebhookHmac, WEBHOOK_TOPICS } from "./webhooks.js";

const SECRET = "test-webhook-secret";

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe("verifyWebhookHmac", () => {
  const body = '{"id":111,"tags":"BigTree, sale"}';

  it("accepts a correctly signed body", async () => {
    expect(await verifyWebhookHmac(SECRET, body, await sign(body))).toBe(true);
  });

  it("rejects a signature made with the wrong secret", async () => {
    expect(await verifyWebhookHmac(SECRET, body, await sign(body, "wrong"))).toBe(false);
  });

  it("rejects when the body changed after signing", async () => {
    const signature = await sign(body);
    expect(await verifyWebhookHmac(SECRET, `${body} `, signature)).toBe(false);
  });

  it("is sensitive to whitespace, since HMAC covers the raw bytes", async () => {
    // Shopify sends pretty-printed JSON. Re-serialising a parsed body changes the
    // bytes and breaks verification, which is why the route hashes the raw text.
    const pretty = JSON.stringify(JSON.parse(body), null, 2);
    const signature = await sign(pretty);

    expect(await verifyWebhookHmac(SECRET, pretty, signature)).toBe(true);
    expect(await verifyWebhookHmac(SECRET, JSON.stringify(JSON.parse(pretty)), signature)).toBe(
      false,
    );
  });

  it("rejects a missing or empty header", async () => {
    expect(await verifyWebhookHmac(SECRET, body, null)).toBe(false);
    expect(await verifyWebhookHmac(SECRET, body, "")).toBe(false);
  });

  it("rejects garbage in the header without throwing", async () => {
    expect(await verifyWebhookHmac(SECRET, body, "not-base64!!")).toBe(false);
  });

  it("handles an empty body", async () => {
    expect(await verifyWebhookHmac(SECRET, "", await sign(""))).toBe(true);
  });

  it("handles unicode payloads", async () => {
    const unicode = '{"title":"Ünicode 🌲"}';
    expect(await verifyWebhookHmac(SECRET, unicode, await sign(unicode))).toBe(true);
  });
});

describe("WEBHOOK_TOPICS", () => {
  it("covers product changes and uninstall", () => {
    expect(WEBHOOK_TOPICS).toEqual([
      "PRODUCTS_CREATE",
      "PRODUCTS_UPDATE",
      "PRODUCTS_DELETE",
      "APP_UNINSTALLED",
    ]);
  });
});
