/**
 * Who may reach the MCP endpoint.
 *
 * The token travels in a HEADER, never the URL path. Cloudflare's Workers Logs
 * record `request.url` plus a separately parsed `path` field; header values whose
 * names contain auth/jwt/key/secret/token are redacted automatically, and query
 * parameters matching the same patterns are too, but PATH SEGMENTS ARE NEVER
 * REDACTED. A secret in the path would therefore be persisted in Cloudflare's log
 * store for anyone with dashboard access, with no app-level fix available.
 */
import { timingSafeEqual } from "../admin/auth.js";

/**
 * The token from an Authorization or X-Api-Key header.
 *
 * Both are accepted because claude.ai's "Send as" choice for an API-key connector
 * decides which one arrives, and both header names are covered by Cloudflare's
 * automatic log redaction.
 */
export function bearerToken(headers: Headers): string {
  const authorization = (headers.get("Authorization") ?? "").trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
  if (bearer?.[1]) return bearer[1].trim();
  return (headers.get("X-Api-Key") ?? "").trim();
}

/**
 * Whether this request carries the right secret.
 *
 * A blank `expected` -- the binding unset -- denies everything. An installation
 * that has not configured the connector must not end up with an open endpoint,
 * so the default is closed rather than open.
 */
export function mcpAuthorized(headers: Headers, expected: string | undefined): boolean {
  if (!expected) return false;
  return timingSafeEqual(bearerToken(headers), expected);
}
