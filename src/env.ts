export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;

  UPS_CLIENT_ID: string;
  UPS_CLIENT_SECRET: string;

  SHOPIFY_SHOP_DOMAIN: string;
  /**
   * Dev Dashboard app credentials. Legacy admin-created custom apps with a
   * permanent shpat_ token were discontinued on 1 Jan 2026; we now mint 24-hour
   * tokens with the client credentials grant.
   *
   * The client secret doubles as the webhook signing key -- Shopify signs
   * webhooks with the app's client secret.
   */
  SHOPIFY_CLIENT_ID: string;
  SHOPIFY_CLIENT_SECRET: string;

  ADMIN_PASSWORD: string;
  ADMIN_SESSION_SECRET: string;
}
