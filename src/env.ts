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

  /**
   * Bearer token for the MCP endpoint, used as a claude.ai custom connector.
   *
   * Optional: unset means every /mcp request 404s, which is the right closed
   * default for an installation that does not want the connector. Deliberately
   * absent from deploy.sh's REQUIRED_SECRETS, because that list gates `setup`,
   * `secrets` and `dev`, and adding it would break those for anyone who has not
   * set one.
   *
   * It travels in a HEADER, never the URL path: Cloudflare's Workers Logs
   * redact header values whose names contain auth/key/secret/token, but never
   * redact path segments.
   */
  MCP_SECRET?: string;
}
