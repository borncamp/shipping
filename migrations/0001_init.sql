-- Shipping calculator: initial schema.
--
-- Everything is keyed by shop_id even though there is exactly one shop today.
-- Going multi-store later means adding OAuth + session storage, not migrating data.

CREATE TABLE shops (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_domain        TEXT    NOT NULL UNIQUE,
  api_version        TEXT    NOT NULL DEFAULT '2026-10',
  carrier_service_id TEXT,                        -- Shopify GID, set by register-carrier
  callback_token     TEXT    NOT NULL,            -- unguessable path segment for /carrier/rate/:token
  created_at         INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE boxes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id         INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  length_in       REAL    NOT NULL,
  width_in        REAL    NOT NULL,
  height_in       REAL    NOT NULL,
  tare_weight_lb  REAL    NOT NULL DEFAULT 0,     -- box + dunnage, added to every package
  max_weight_lb   REAL,                           -- hard cap; NULL = only the loadout table constrains
  cost_hint_cents INTEGER                         -- overrides the dim-weight cost proxy when set
);
CREATE INDEX idx_boxes_shop ON boxes(shop_id, enabled, sort_order);

-- One row per PERMITTED COMBINATION of contents, e.g. "2 BigTree" or
-- "1 BigTree + 1 SmallTree". Rows are MAXIMAL: the packer automatically allows
-- any subset of a listed row, so partial fills are never enumerated here.
CREATE TABLE box_loadouts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  box_id     INTEGER NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
  label      TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_loadouts_box ON box_loadouts(box_id, sort_order);

CREATE TABLE box_loadout_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  loadout_id INTEGER NOT NULL REFERENCES box_loadouts(id) ON DELETE CASCADE,
  tag        TEXT    NOT NULL,
  qty        INTEGER NOT NULL CHECK (qty > 0)
);
CREATE UNIQUE INDEX idx_loadout_items_unique ON box_loadout_items(loadout_id, tag);

CREATE TABLE service_config (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id           INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  ups_service_code  TEXT    NOT NULL,             -- '03' Ground, '02' 2nd Day Air, ...
  display_name      TEXT    NOT NULL,             -- what the customer sees at checkout
  enabled           INTEGER NOT NULL DEFAULT 1,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  percent_adjust    REAL    NOT NULL DEFAULT 0,   -- -0.35 = charge 65% of the UPS published rate
  flat_adjust_cents INTEGER NOT NULL DEFAULT 0,
  min_price_cents   INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_service_unique ON service_config(shop_id, ups_service_code);

CREATE TABLE settings (
  shop_id                 INTEGER PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  origin_json             TEXT    NOT NULL DEFAULT '{}',   -- overrides Shopify's origin when set
  residential_default     INTEGER NOT NULL DEFAULT 1,
  customer_classification TEXT    NOT NULL DEFAULT '01',   -- 01 Daily, 04 Retail, 00 account-based
  ups_env                 TEXT    NOT NULL DEFAULT 'cie',  -- 'cie' | 'production'
  handling_fee_cents      INTEGER NOT NULL DEFAULT 0,
  fallback_mode           TEXT    NOT NULL DEFAULT 'flat_per_box', -- 'flat_per_box' | 'none'
  fallback_cents_per_box  INTEGER NOT NULL DEFAULT 2500,
  unmatched_tag_behavior  TEXT    NOT NULL DEFAULT 'own_box'       -- 'own_box' | 'ignore' | 'error'
);

-- Shopify's rate callback does not include product tags, so we cache them here
-- and keep them fresh with products/* webhooks.
CREATE TABLE product_tags (
  shop_id    INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  product_id TEXT    NOT NULL,                    -- numeric Shopify product id as text
  tags_json  TEXT    NOT NULL,                    -- JSON array of strings
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (shop_id, product_id)
);

-- Every rate request, successful or not. This is the calibration record used to
-- tune percent_adjust against real Shopify Shipping label costs.
CREATE TABLE rate_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id          INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  ts               INTEGER NOT NULL DEFAULT (unixepoch()),
  request_json     TEXT,
  packing_json     TEXT,
  ups_summary_json TEXT,
  rates_json       TEXT,
  duration_ms      INTEGER,
  error            TEXT
);
CREATE INDEX idx_rate_log_ts ON rate_log(shop_id, ts DESC);

-- Small TTL cache. Currently just the UPS OAuth bearer token (~4h lifetime).
CREATE TABLE kv_cache (
  k          TEXT PRIMARY KEY,
  v          TEXT    NOT NULL,
  expires_at INTEGER NOT NULL
);
