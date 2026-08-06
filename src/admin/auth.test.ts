import { describe, expect, it, vi } from "vitest";
import {
  clearCookie,
  issueSession,
  readSessionCookie,
  sessionCookie,
  timingSafeEqual,
  verifySession,
} from "./auth.js";

const SECRET = "test-session-secret-0123456789abcdef";

describe("issueSession / verifySession", () => {
  it("accepts a token it just issued", async () => {
    const token = await issueSession(SECRET);
    expect(await verifySession(SECRET, token)).toBe(true);
  });

  it("rejects a token signed with a different secret", async () => {
    const token = await issueSession(SECRET);
    expect(await verifySession("some-other-secret", token)).toBe(false);
  });

  it("rejects a tampered expiry, even one that is still in the future", async () => {
    const token = await issueSession(SECRET);
    const [, signature] = token.split(".");
    const farFuture = Math.floor(Date.now() / 1000) + 999_999;

    expect(await verifySession(SECRET, `${farFuture}.${signature}`)).toBe(false);
  });

  it("rejects a tampered signature", async () => {
    const [payload, signature] = (await issueSession(SECRET)).split(".");
    const flipped = signature!.slice(0, -1) + (signature!.endsWith("A") ? "B" : "A");

    expect(await verifySession(SECRET, `${payload}.${flipped}`)).toBe(false);
  });

  it("rejects an expired token", async () => {
    const token = await issueSession(SECRET);
    // 12h TTL; jump 13h forward.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 13 * 60 * 60 * 1000);
    try {
      expect(await verifySession(SECRET, token)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects malformed and empty tokens", async () => {
    for (const bad of [null, "", "no-dot", ".", "abc.def", "notanumber.sig"]) {
      expect(await verifySession(SECRET, bad)).toBe(false);
    }
  });
});

describe("timingSafeEqual", () => {
  it("matches identical strings and rejects everything else", () => {
    expect(timingSafeEqual("hunter2", "hunter2")).toBe(true);
    expect(timingSafeEqual("hunter2", "hunter3")).toBe(false);
    expect(timingSafeEqual("hunter2", "hunter22")).toBe(false);
    expect(timingSafeEqual("", "")).toBe(true);
    expect(timingSafeEqual("a", "")).toBe(false);
  });
});

describe("cookies", () => {
  it("marks the session cookie HttpOnly and SameSite=Strict", () => {
    const cookie = sessionCookie("abc.def", true);

    expect(cookie).toContain("sc_session=abc.def");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Secure");
  });

  it("omits Secure over plain http so local dev works", () => {
    expect(sessionCookie("abc.def", false)).not.toContain("Secure");
  });

  it("expires the cookie on clear", () => {
    expect(clearCookie()).toContain("Max-Age=0");
  });

  it("reads the session cookie out of a crowded header", () => {
    expect(readSessionCookie("foo=1; sc_session=abc.def; bar=2")).toBe("abc.def");
    expect(readSessionCookie("sc_session=abc.def")).toBe("abc.def");
  });

  it("returns null when the cookie is absent", () => {
    expect(readSessionCookie(null)).toBeNull();
    expect(readSessionCookie("foo=1; bar=2")).toBeNull();
  });

  it("survives a value containing '='", () => {
    expect(readSessionCookie("sc_session=a=b=c")).toBe("a=b=c");
  });
});
