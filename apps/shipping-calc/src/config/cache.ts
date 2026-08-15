/**
 * Tiny TTL cache backed by the kv_cache table, plus an in-isolate memo so warm
 * invocations skip D1 entirely.
 */

const memo = new Map<string, { value: string; expiresAt: number }>();

/**
 * Drop the in-isolate memo. Tests need this because the memo outlives the
 * database being reset between cases, which would otherwise mask cache misses.
 */
export function clearCacheMemo(): void {
  memo.clear();
}

export async function cacheGet(db: D1Database, key: string): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);

  const local = memo.get(key);
  if (local && local.expiresAt > now) return local.value;
  if (local) memo.delete(key);

  const row = await db
    .prepare("SELECT v, expires_at FROM kv_cache WHERE k = ? AND expires_at > ?")
    .bind(key, now)
    .first<{ v: string; expires_at: number }>();

  if (!row) return null;
  memo.set(key, { value: row.v, expiresAt: row.expires_at });
  return row.v;
}

export async function cacheSet(
  db: D1Database,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  memo.set(key, { value, expiresAt });
  await db
    .prepare(
      `INSERT INTO kv_cache (k, v, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires_at = excluded.expires_at`,
    )
    .bind(key, value, expiresAt)
    .run();
}
