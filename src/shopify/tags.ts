import type { AdminClient } from "./admin.js";

/**
 * Shopify's rate callback gives us product IDs but not tags, so tags live in a
 * local cache kept fresh by products/* webhooks. A cache miss (new product, or
 * a webhook we dropped) falls back to one live Admin API lookup for just the
 * missing IDs, and writes through.
 */

const PRODUCT_TAGS_QUERY = `
  query ProductTags($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id tags }
    }
  }
`;

export async function resolveProductTags(
  db: D1Database,
  shopId: number,
  productIds: string[],
  client: AdminClient | null,
): Promise<Map<string, string[]>> {
  const wanted = [...new Set(productIds.filter(Boolean))];
  const resolved = new Map<string, string[]>();
  if (wanted.length === 0) return resolved;

  const placeholders = wanted.map(() => "?").join(",");
  const { results } = await db
    .prepare(
      `SELECT product_id, tags_json FROM product_tags
       WHERE shop_id = ? AND product_id IN (${placeholders})`,
    )
    .bind(shopId, ...wanted)
    .all<{ product_id: string; tags_json: string }>();

  for (const row of results) {
    resolved.set(row.product_id, parseTags(row.tags_json));
  }

  const missing = wanted.filter((id) => !resolved.has(id));
  if (missing.length === 0 || !client) return resolved;

  const data = await client.request<{
    nodes: Array<{ id: string; tags: string[] } | null>;
  }>(PRODUCT_TAGS_QUERY, {
    ids: missing.map((id) => `gid://shopify/Product/${id}`),
  });

  const fetched: Array<{ id: string; tags: string[] }> = [];
  for (const node of data.nodes) {
    if (!node?.id) continue;
    const numericId = node.id.split("/").pop()!;
    const tags = node.tags ?? [];
    resolved.set(numericId, tags);
    fetched.push({ id: numericId, tags });
  }

  if (fetched.length > 0) await writeTags(db, shopId, fetched);
  return resolved;
}

export interface ProductCacheEntry {
  id: string;
  tags: string[];
  /** ACTIVE | DRAFT | ARCHIVED. Only ACTIVE products appear in coverage. */
  status?: string;
  /** Delivery profile name, used to group the coverage report. */
  profileName?: string | null;
}

export async function writeTags(
  db: D1Database,
  shopId: number,
  entries: ProductCacheEntry[],
): Promise<void> {
  if (entries.length === 0) return;

  // COALESCE on update so a caller that knows only tags (the product webhook)
  // doesn't wipe the profile recorded by the backfill, and vice versa.
  const statements = entries.map((entry) =>
    db
      .prepare(
        `INSERT INTO product_tags (shop_id, product_id, tags_json, status, profile_name, updated_at)
         VALUES (?, ?, ?, COALESCE(?, 'ACTIVE'), ?, unixepoch())
         ON CONFLICT(shop_id, product_id)
         DO UPDATE SET tags_json    = excluded.tags_json,
                       status       = COALESCE(excluded.status, product_tags.status),
                       profile_name = COALESCE(excluded.profile_name, product_tags.profile_name),
                       updated_at   = excluded.updated_at`,
      )
      .bind(
        shopId,
        entry.id,
        JSON.stringify(entry.tags),
        entry.status ?? null,
        entry.profileName ?? null,
      ),
  );

  // D1 caps batch size; chunk to stay well under it.
  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }
}

/**
 * Record which delivery profile each product belongs to, without touching tags.
 * Profile membership is not carried on product webhooks, so it is refreshed
 * during registration rather than kept live.
 */
export async function writeProfileMembership(
  db: D1Database,
  shopId: number,
  entries: Array<{ id: string; profileName: string }>,
): Promise<void> {
  if (entries.length === 0) return;

  const statements = entries.map((entry) =>
    db
      .prepare(
        `UPDATE product_tags SET profile_name = ? WHERE shop_id = ? AND product_id = ?`,
      )
      .bind(entry.profileName, shopId, entry.id),
  );

  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }
}

export async function deleteTags(
  db: D1Database,
  shopId: number,
  productId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM product_tags WHERE shop_id = ? AND product_id = ?`)
    .bind(shopId, productId)
    .run();
}

/**
 * Pick the one configured tag that decides how a product packs.
 *
 * Products often carry unrelated tags ("sale", "new"), so we only consider tags
 * that appear in a loadout, and among those the first in `precedence` wins.
 * Matching is case-insensitive because Shopify tags are entered by hand.
 */
export function matchTag(productTags: string[], precedence: string[]): string | null {
  const lowered = new Set(productTags.map((t) => t.trim().toLowerCase()));
  for (const candidate of precedence) {
    if (lowered.has(candidate.trim().toLowerCase())) return candidate;
  }
  return null;
}

function parseTags(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
