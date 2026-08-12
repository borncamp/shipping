export type UpsEnv = "cie" | "production";

/** Customer Integration Environment vs production. */
export function upsHost(env: UpsEnv): string {
  return env === "production" ? "https://onlinetools.ups.com" : "https://wwwcie.ups.com";
}

/**
 * Anything that isn't explicitly "cie" resolves to production.
 *
 * The fail-safe runs this direction because CIE returns *synthetic* rates: a
 * misconfigured store falling back to CIE would quote invented prices at
 * checkout. Production Rating is a read-only quote that buys nothing, so there
 * is no downside to defaulting there.
 */
export function parseUpsEnv(value: string | null | undefined): UpsEnv {
  return value === "cie" ? "cie" : "production";
}

/** Current Rating API version. Earlier versions are deprecated. */
export const RATING_VERSION = "v2409";
