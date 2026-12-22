import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    name: "workers",
    include: ["test/workers/**/*.test.ts"],
    poolOptions: {
      workers: {
        // Each test file gets its own isolated storage, so tests can't leak
        // rows into each other.
        isolatedStorage: true,
        singleWorker: true,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            UPS_CLIENT_ID: "test-client-id",
            UPS_CLIENT_SECRET: "test-client-secret",
            SHOPIFY_SHOP_DOMAIN: "test-shop.myshopify.com",
            SHOPIFY_CLIENT_ID: "test-shopify-client-id",
            SHOPIFY_CLIENT_SECRET: "test-webhook-secret",
            ADMIN_PASSWORD: "test-password",
            ADMIN_SESSION_SECRET: "test-session-secret-0123456789abcdef",
            MCP_SECRET: "test-mcp-secret-0123456789abcdef",
          },
        },
      },
    },
  },
});
