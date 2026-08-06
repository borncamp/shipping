export type UpsEnv = "cie" | "production";

/** Customer Integration Environment vs production. */
export function upsHost(env: UpsEnv): string {
  return env === "production" ? "https://onlinetools.ups.com" : "https://wwwcie.ups.com";
}

export function parseUpsEnv(value: string | null | undefined): UpsEnv {
  return value === "production" ? "production" : "cie";
}

/** Current Rating API version. Earlier versions are deprecated. */
export const RATING_VERSION = "v2409";
