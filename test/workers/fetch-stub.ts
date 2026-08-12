import { vi } from "vitest";
import { upsRateResponse } from "./helpers.js";

/**
 * Per-test control over outbound fetch.
 *
 * Preferred over undici's fetchMock here because that agent is module-global:
 * a `.persist()`ed interceptor from one test silently answers requests in the
 * next one, which is exactly the kind of cross-test bleed that hides bugs.
 */

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Handler for one Shopify GraphQL operation, keyed by its operation name. */
export type GraphQLHandler =
  | Record<string, unknown>
  | ((variables: any, call: FetchCall) => Record<string, unknown>);

export interface FetchStub {
  calls: FetchCall[];
  /** Calls to the UPS Rating endpoint, in order. */
  ratingCalls: FetchCall[];
  /** Shopify GraphQL calls as [operationName, variables], in order. */
  graphqlCalls: Array<{ operation: string; variables: any }>;
  oauth: { status: number; body: unknown };
  rating: { status: number; body: unknown };
  /** Shopify client credentials grant response. */
  shopifyToken: { status: number; body: unknown };
  /** Set to a number of ms to make the UPS rating call hang that long. */
  ratingDelayMs: number;
  /** operationName -> response `data`, or a thrown/error shape. */
  graphql: Record<string, GraphQLHandler>;
  /** operationName -> HTTP status to return instead of 200. */
  graphqlStatus: Record<string, number>;
}

export function installFetchStub(): FetchStub {
  const stub: FetchStub = {
    calls: [],
    ratingCalls: [],
    graphqlCalls: [],
    oauth: {
      status: 200,
      body: { access_token: "test-token", expires_in: 14400, token_type: "Bearer" },
    },
    rating: { status: 200, body: upsRateResponse({ "03": 50 }) },
    shopifyToken: {
      status: 200,
      body: {
        access_token: "shpca_test_token",
        scope: "write_shipping,read_products",
        expires_in: 86399,
      },
    },
    ratingDelayMs: 0,
    graphql: {},
    graphqlStatus: {},
  };

  vi.stubGlobal("fetch", async (input: any, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }

    let body: any = null;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }

    const call: FetchCall = { url, method: init.method ?? "GET", headers, body };
    stub.calls.push(call);

    if (url.includes("/security/v1/oauth/token")) {
      return json(stub.oauth.status, stub.oauth.body);
    }

    if (url.includes("/admin/oauth/access_token")) {
      return json(stub.shopifyToken.status, stub.shopifyToken.body);
    }

    if (url.includes("/api/rating/")) {
      stub.ratingCalls.push(call);
      if (stub.ratingDelayMs > 0) {
        // Honour the caller's AbortSignal so timeout handling is exercised for
        // real rather than simulated with a fake error.
        await hang(stub.ratingDelayMs, init.signal ?? null);
      }
      return json(stub.rating.status, stub.rating.body);
    }

    if (url.includes("/admin/api/") && url.includes("graphql.json")) {
      const operation = operationName(body?.query ?? "");
      stub.graphqlCalls.push({ operation, variables: body?.variables });

      const status = stub.graphqlStatus[operation];
      if (status && status !== 200) return json(status, { errors: "boom" });

      const handler = stub.graphql[operation];
      if (handler === undefined) {
        return json(200, { errors: [{ message: `no stub for operation ${operation}` }] });
      }
      const data = typeof handler === "function" ? handler(body?.variables, call) : handler;
      // A handler may return a raw GraphQL envelope to exercise error paths.
      if (data && ("errors" in data || "data" in data)) return json(200, data);
      return json(200, { data });
    }

    return json(404, { error: `unmocked request to ${url}` });
  });

  return stub;
}

function hang(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    if (signal.aborted) {
      clearTimeout(timer);
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(abortError());
    });
  });
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export function operationName(query: string): string {
  return /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "anonymous";
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
