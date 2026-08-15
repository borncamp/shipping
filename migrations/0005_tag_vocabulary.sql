-- Shipping tag vocabulary, plus the product metadata the coverage report needs.
--
-- The vocabulary is stored rather than derived from tags already on products,
-- because a picker sourced only from live tags cannot bootstrap: box rules for
-- `big_tree` have to exist BEFORE 314 products get tagged. Storing it also lets
-- the picker show `big_tree - 0 products`, which doubles as retagging progress.
--
-- status and profile_name are for REPORTING only. Matching is still tags alone.

CREATE TABLE shipping_tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id    INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  tag        TEXT    NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_shipping_tags_unique ON shipping_tags(shop_id, tag);

INSERT INTO shipping_tags (shop_id, tag, sort_order)
SELECT s.id, v.tag, v.sort_order
FROM shops s
JOIN (
  SELECT 'big_tree'    AS tag, 0 AS sort_order
  UNION ALL SELECT 'small_tree',   1
  UNION ALL SELECT 'big_shrub',    2
  UNION ALL SELECT 'small_shrub',  3
  UNION ALL SELECT 'plug',         4
) v;

-- Only ACTIVE products belong in the coverage report; drafts and archived
-- products cannot be bought, so flagging them as untagged is pure noise.
ALTER TABLE product_tags ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE';

-- Which delivery profile a product sits in. Used to group the report so gaps are
-- actionable ("12 woody products untagged") rather than a flat list of hundreds.
ALTER TABLE product_tags ADD COLUMN profile_name TEXT;

-- Bring the shipped example loadouts onto the new convention.
UPDATE box_loadout_items SET tag = 'big_tree'   WHERE tag = 'BigTree';
UPDATE box_loadout_items SET tag = 'small_tree' WHERE tag = 'SmallTree';
