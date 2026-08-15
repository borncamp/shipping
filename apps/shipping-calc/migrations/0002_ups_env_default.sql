-- Default the UPS environment to production instead of CIE.
--
-- CIE was the original default as a "don't touch production" fail-safe. That
-- reasoning is backwards for this API: Rating is a read-only quote that buys
-- nothing and costs nothing, while CIE returns *synthetic* rates. Defaulting to
-- CIE therefore quotes fabricated prices to real customers, which is strictly
-- worse than the thing the default was guarding against. CIE also needs
-- CIE-specific credentials that a standard developer.ups.com app does not have,
-- so it fails with an opaque "250002 Invalid Authentication Information" on
-- every new install.
--
-- SQLite cannot ALTER a column default, so the table is rebuilt. Existing values
-- are preserved by the copy.

CREATE TABLE settings_new (
  shop_id                 INTEGER PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  origin_json             TEXT    NOT NULL DEFAULT '{}',
  residential_default     INTEGER NOT NULL DEFAULT 1,
  customer_classification TEXT    NOT NULL DEFAULT '01',
  ups_env                 TEXT    NOT NULL DEFAULT 'production',
  handling_fee_cents      INTEGER NOT NULL DEFAULT 0,
  fallback_mode           TEXT    NOT NULL DEFAULT 'flat_per_box',
  fallback_cents_per_box  INTEGER NOT NULL DEFAULT 2500,
  unmatched_tag_behavior  TEXT    NOT NULL DEFAULT 'own_box'
);

INSERT INTO settings_new SELECT * FROM settings;

DROP TABLE settings;

ALTER TABLE settings_new RENAME TO settings;

-- One-time correction, not a preference override: any shop still on 'cie' is
-- quoting invented prices at checkout. Deliberately scoped to 'cie' so a shop
-- that has explicitly chosen production is untouched.
UPDATE settings SET ups_env = 'production' WHERE ups_env = 'cie';
