/**
 * Minimal Shopify Admin GraphQL client.
 *
 * This module and auth.ts are the only places that know how we get an access
 * token. Phase 1 reads it from a Worker secret; going multi-store swaps that for
 * OAuth + session storage without touching anything else.
 */

export interface AdminClient {
  shopDomain: string;
  apiVersion: string;
  request<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
}

export class ShopifyGraphQLError extends Error {
  constructor(
    message: string,
    readonly errors: unknown,
  ) {
    super(message);
    this.name = "ShopifyGraphQLError";
  }
}

export function createAdminClient(
  shopDomain: string,
  accessToken: string,
  apiVersion: string,
  timeoutMs = 5000,
): AdminClient {
  return {
    shopDomain,
    apiVersion,
    async request<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(
          `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`,
          {
            method: "POST",
            headers: {
              "X-Shopify-Access-Token": accessToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ query, variables }),
            signal: controller.signal,
          },
        );

        const text = await response.text();
        if (!response.ok) {
          throw new ShopifyGraphQLError(
            `Shopify Admin API ${response.status}: ${text.slice(0, 500)}`,
            null,
          );
        }

        const payload = JSON.parse(text) as { data?: T; errors?: unknown };
        if (payload.errors) {
          throw new ShopifyGraphQLError(
            `Shopify GraphQL errors: ${JSON.stringify(payload.errors).slice(0, 500)}`,
            payload.errors,
          );
        }
        if (!payload.data) {
          throw new ShopifyGraphQLError("Shopify GraphQL returned no data", null);
        }
        return payload.data;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Surface userErrors from a mutation as a thrown error rather than a silent no-op. */
export function assertNoUserErrors(
  label: string,
  userErrors: Array<{ field?: unknown; message: string }> | undefined,
): void {
  if (userErrors && userErrors.length > 0) {
    const detail = userErrors.map((e) => e.message).join("; ");
    throw new ShopifyGraphQLError(`${label}: ${detail}`, userErrors);
  }
}
