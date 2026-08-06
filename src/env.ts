export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;

  /** 'cie' | 'production' -- overridden per-shop by settings.ups_env. */
  UPS_ENV: string;

  UPS_CLIENT_ID: string;
  UPS_CLIENT_SECRET: string;

  SHOPIFY_SHOP_DOMAIN: string;
  SHOPIFY_ADMIN_TOKEN: string;
  SHOPIFY_WEBHOOK_SECRET: string;

  ADMIN_PASSWORD: string;
  ADMIN_SESSION_SECRET: string;
}
