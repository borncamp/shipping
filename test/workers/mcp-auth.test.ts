import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCacheMemo } from "../../src/config/cache.js";
import { installFetchStub } from "./fetch-stub.js";
import { resetDatabase, seedShop } from "./helpers.js";

/**
 * Who may reach the MCP endpoint, and the shape of a refusal.
 *
 * The secret lives in a header and never in the URL: Workers Logs record
 * `request.url` and a parsed `path`, and while header values whose names contain
 * auth/key/secret/token are redacted automatically, path segments never are.
 * Every case below is driven against the bare `/mcp` path, which is itself the
 * assertion that no secret travels in a URL.
 */

const BASE = "https://worker.test";
const SECRET = "test-mcp-secret-0123456789abcdef";
const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

beforeEach(async () => {
  await resetDatabase();
  clearCacheMemo();
  installFetchStub();
  await seedShop();
});

afterEach(() => vi.unstubAllGlobals());

function post(headers: Record<string, string>, body = LIST) {
  return SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

describe("accepted credentials", () => {
  it("accepts an Authorization: Bearer header", async () => {
    const response = await post({ Authorization: `Bearer ${SECRET}` });

    expect(response.status).toBe(200);
    const body = await response.json<any>();
    expect(body.result.tools.map((t: any) => t.name)).toEqual(["get_config", "quote"]);
  });

  it("accepts X-Api-Key, since claude.ai's \"Send as\" decides which arrives", async () => {
    const response = await post({ "X-Api-Key": SECRET });
    expect(response.status).toBe(200);
  });

  it("tolerates whitespace and bearer-case variation", async () => {
    expect((await post({ Authorization: `bearer   ${SECRET}` })).status).toBe(200);
    expect((await post({ "X-Api-Key": `  ${SECRET}  ` })).status).toBe(200);
  });
});

describe("refusals are 404, never 401", () => {
  // 401 would confirm the endpoint exists to anyone probing for it.
  it("404s a wrong secret", async () => {
    const response = await post({ Authorization: "Bearer wrong-secret" });
    expect(response.status).toBe(404);
  });

  it("404s a missing header", async () => {
    const response = await post({});
    expect(response.status).toBe(404);
  });

  it("404s a secret of the right length but wrong content", async () => {
    const response = await post({ Authorization: `Bearer ${"x".repeat(SECRET.length)}` });
    expect(response.status).toBe(404);
  });

  it("404s a malformed Authorization header", async () => {
    expect((await post({ Authorization: SECRET })).status).toBe(404);
    expect((await post({ Authorization: "Basic abc" })).status).toBe(404);
  });

  it("never answers 401 on any refusal path", async () => {
    const cases: Array<Record<string, string>> = [
      {},
      { Authorization: "Bearer nope" },
      { "X-Api-Key": "" },
    ];
    for (const headers of cases) {
      expect((await post(headers)).status).not.toBe(401);
    }
  });

  it("404s every path under /mcp, so a path-shaped secret finds nothing", async () => {
    for (const path of ["/mcp/", `/mcp/${SECRET}`, "/mcp/anything", "/mcp/a/b"]) {
      const response = await SELF.fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
        body: LIST,
      });
      expect(response.status, path).toBe(404);
    }
  });
});

describe("method handling", () => {
  it("405s GET and DELETE, which the 2026 revision dropped", async () => {
    for (const method of ["GET", "DELETE"]) {
      const response = await SELF.fetch(`${BASE}/mcp`, {
        method,
        headers: { Authorization: `Bearer ${SECRET}` },
      });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  it("checks the secret before the method, so GET without it still 404s", async () => {
    const response = await SELF.fetch(`${BASE}/mcp`, { method: "GET" });
    expect(response.status).toBe(404);
  });
});

describe("the endpoint is closed by default", () => {
  // The unset-secret case lives in src/mcp/auth.test.ts: SELF.fetch runs the
  // worker with its own bindings, so mutating `env` here would not reach it.
  it("is reachable only with the configured secret", async () => {
    expect((await post({ Authorization: `Bearer ${SECRET}` })).status).toBe(200);
    expect((await post({})).status).toBe(404);
  });
});
