import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertNoUserErrors,
  createAdminClient,
  ShopifyGraphQLError,
} from "./admin.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (input: any, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("createAdminClient", () => {
  it("returns the data payload on success", async () => {
    stubFetch(() => json({ data: { shop: { name: "Nursery" } } }));

    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10");
    const data = await client.request<{ shop: { name: string } }>("query Shop { shop { name } }");

    expect(data.shop.name).toBe("Nursery");
  });

  it("targets the versioned admin endpoint and authenticates", async () => {
    const calls = stubFetch(() => json({ data: {} }));

    const client = createAdminClient("shop.myshopify.com", "shpat_secret", "2026-10");
    await client.request("query X { a }", { id: 1 });

    expect(calls[0]!.url).toBe("https://shop.myshopify.com/admin/api/2026-10/graphql.json");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as any)["X-Shopify-Access-Token"]).toBe("shpat_secret");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      query: "query X { a }",
      variables: { id: 1 },
    });
  });

  it("throws with the status and body on an HTTP error", async () => {
    stubFetch(() => new Response("Forbidden", { status: 403 }));

    const client = createAdminClient("shop.myshopify.com", "bad-token", "2026-10");

    await expect(client.request("query X { a }")).rejects.toThrow(ShopifyGraphQLError);
    await expect(client.request("query X { a }")).rejects.toThrow(/403.*Forbidden/s);
  });

  it("throws when GraphQL reports errors even with a 200", async () => {
    // Shopify returns 200 with an errors array for things like a bad field or a
    // missing scope, so status alone is not enough to trust the response.
    stubFetch(() => json({ errors: [{ message: "Access denied for shop field" }] }));

    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10");
    await expect(client.request("query X { a }")).rejects.toThrow(/Access denied/);
  });

  it("throws when the response has neither data nor errors", async () => {
    stubFetch(() => json({}));

    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10");
    await expect(client.request("query X { a }")).rejects.toThrow(/no data/i);
  });

  it("aborts a request that exceeds its timeout", async () => {
    stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );

    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10", 50);
    await expect(client.request("query X { a }")).rejects.toThrow();
  });

  it("truncates a huge error body rather than logging megabytes", async () => {
    stubFetch(() => new Response("x".repeat(50_000), { status: 500 }));

    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10");

    await expect(client.request("query X { a }")).rejects.toSatisfy(
      (error) => (error as Error).message.length < 1000,
    );
  });

  it("exposes the shop domain and api version it was built with", () => {
    const client = createAdminClient("shop.myshopify.com", "shpat_x", "2026-10");
    expect(client.shopDomain).toBe("shop.myshopify.com");
    expect(client.apiVersion).toBe("2026-10");
  });
});

describe("assertNoUserErrors", () => {
  it("passes for empty or absent errors", () => {
    expect(() => assertNoUserErrors("op", [])).not.toThrow();
    expect(() => assertNoUserErrors("op", undefined)).not.toThrow();
  });

  it("throws with the operation label and every message", () => {
    expect(() =>
      assertNoUserErrors("carrierServiceCreate", [
        { message: "Callback url is invalid" },
        { message: "Name has already been taken" },
      ]),
    ).toThrow(/carrierServiceCreate.*Callback url is invalid.*Name has already been taken/s);
  });

  it("throws a typed error carrying the raw userErrors", () => {
    const userErrors = [{ field: ["name"], message: "bad" }];
    try {
      assertNoUserErrors("op", userErrors);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ShopifyGraphQLError);
      expect((error as ShopifyGraphQLError).errors).toBe(userErrors);
    }
  });
});
