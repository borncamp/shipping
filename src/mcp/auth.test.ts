import { describe, expect, it } from "vitest";
import { bearerToken, mcpAuthorized } from "./auth.js";

const SECRET = "s3cret-0123456789abcdef0123456789";

const headers = (entries: Record<string, string>) => new Headers(entries);

describe("bearerToken", () => {
  it("reads an Authorization: Bearer header", () => {
    expect(bearerToken(headers({ Authorization: `Bearer ${SECRET}` }))).toBe(SECRET);
  });

  it("is case-insensitive about the scheme and tolerant of extra spacing", () => {
    expect(bearerToken(headers({ Authorization: `bearer   ${SECRET}  ` }))).toBe(SECRET);
    expect(bearerToken(headers({ Authorization: `  BEARER ${SECRET}` }))).toBe(SECRET);
  });

  it("falls back to X-Api-Key, since claude.ai decides which header it sends", () => {
    expect(bearerToken(headers({ "X-Api-Key": SECRET }))).toBe(SECRET);
    expect(bearerToken(headers({ "X-Api-Key": `  ${SECRET}  ` }))).toBe(SECRET);
  });

  it("prefers Authorization when both are present", () => {
    expect(bearerToken(headers({ Authorization: `Bearer ${SECRET}`, "X-Api-Key": "other" })))
      .toBe(SECRET);
  });

  it("returns empty for a missing or malformed header", () => {
    expect(bearerToken(headers({}))).toBe("");
    expect(bearerToken(headers({ Authorization: SECRET }))).toBe("");
    expect(bearerToken(headers({ Authorization: "Basic abc" }))).toBe("");
    expect(bearerToken(headers({ Authorization: "Bearer" }))).toBe("");
    expect(bearerToken(headers({ Authorization: "Bearer    " }))).toBe("");
  });
});

describe("mcpAuthorized", () => {
  it("accepts the right secret from either header", () => {
    expect(mcpAuthorized(headers({ Authorization: `Bearer ${SECRET}` }), SECRET)).toBe(true);
    expect(mcpAuthorized(headers({ "X-Api-Key": SECRET }), SECRET)).toBe(true);
  });

  it("rejects a wrong secret, including one of matching length", () => {
    expect(mcpAuthorized(headers({ Authorization: "Bearer nope" }), SECRET)).toBe(false);
    expect(
      mcpAuthorized(headers({ Authorization: `Bearer ${"x".repeat(SECRET.length)}` }), SECRET),
    ).toBe(false);
  });

  it("denies everything when the binding is unset", () => {
    // An installation that never configured the connector must not end up with
    // an open endpoint. SELF.fetch cannot cover this -- the worker gets its own
    // bindings -- which is why the guard is a function rather than inline.
    for (const expected of [undefined, ""]) {
      expect(mcpAuthorized(headers({ Authorization: `Bearer ${SECRET}` }), expected)).toBe(false);
      expect(mcpAuthorized(headers({}), expected)).toBe(false);
    }
  });

  it("rejects a request with no credentials at all", () => {
    expect(mcpAuthorized(headers({}), SECRET)).toBe(false);
  });
});
