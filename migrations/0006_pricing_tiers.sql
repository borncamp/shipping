-- Zone-based pricing tiers: the discount applied to the UPS published rate now
-- depends on how far the parcel travels, keyed on the destination state.
--
-- Until now there was a single percent_adjust per service (-0.52 on Ground),
-- calibrated against long-haul shipments. Close-in destinations were therefore
-- quoted well under the real label cost, and the gap was being papered over
-- with per-zone markups in Shopify's own shipping zones. Those markups stack on
-- top of this app's price, which means two places decide one number. Moving the
-- zone split in here makes the app the only thing that prices a shipment.
--
-- A tier overrides percent_adjust and flat_adjust_cents. min_price_cents and the
-- handling fee still come from service_config and settings, so the floor and the
-- fee stay in one place.

CREATE TABLE pricing_tiers (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id           INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name              TEXT    NOT NULL,
  percent_adjust    REAL    NOT NULL DEFAULT 0,   -- -0.44 = charge 56% of the UPS published rate
  flat_adjust_cents INTEGER NOT NULL DEFAULT 0,
  sort_order        INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX idx_pricing_tiers_unique ON pricing_tiers(shop_id, name);

-- One row per state. The primary key is what enforces "a state belongs to at
-- most one tier" -- the admin editor validates it too, but the invariant that
-- decides a customer's price is held by the schema, not by the UI.
CREATE TABLE pricing_tier_states (
  shop_id    INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  state_code TEXT    NOT NULL,                    -- two-letter code, uppercase
  tier_id    INTEGER NOT NULL REFERENCES pricing_tiers(id) ON DELETE CASCADE,
  PRIMARY KEY (shop_id, state_code)
);
CREATE INDEX idx_pricing_tier_states_tier ON pricing_tier_states(tier_id);

-- Which tier priced a quote. rate_log is the calibration record, and without
-- this a row no longer says which discount produced the price in rates_json.
ALTER TABLE rate_log ADD COLUMN tier_name TEXT;

-- Seeded for every existing shop. A fresh install gets the same table from
-- `seedDefaults`, which is where the same three tiers live in TypeScript.
--
-- The state lists are JSON rather than a UNION ALL of 49 selects because
-- workerd's SQLite caps the terms in a compound SELECT well below that.
INSERT INTO pricing_tiers (shop_id, name, percent_adjust, flat_adjust_cents, sort_order)
SELECT s.id, 'Near', -0.44, 0, 0 FROM shops s;

INSERT INTO pricing_tiers (shop_id, name, percent_adjust, flat_adjust_cents, sort_order)
SELECT s.id, 'Mid', -0.49, 0, 1 FROM shops s;

INSERT INTO pricing_tiers (shop_id, name, percent_adjust, flat_adjust_cents, sort_order)
SELECT s.id, 'Far', -0.52, 0, 2 FROM shops s;

INSERT INTO pricing_tier_states (shop_id, state_code, tier_id)
SELECT t.shop_id, j.value, t.id
FROM pricing_tiers t
JOIN json_each('["NY","PA","OH","NJ","DE","MD","DC","CT","MA","VA","WV","MI"]') j
WHERE t.name = 'Near';

INSERT INTO pricing_tier_states (shop_id, state_code, tier_id)
SELECT t.shop_id, j.value, t.id
FROM pricing_tiers t
JOIN json_each('["VT","NH","ME","RI","NC","SC","KY","IN","TN","IL","WI"]') j
WHERE t.name = 'Mid';

INSERT INTO pricing_tier_states (shop_id, state_code, tier_id)
SELECT t.shop_id, j.value, t.id
FROM pricing_tiers t
JOIN json_each('["AL","AZ","AR","CA","CO","FL","GA","ID","IA","KS","LA","MN","MS","MO","MT","NE","NV","NM","ND","OK","OR","SD","TX","UT","WA","WY"]') j
WHERE t.name = 'Far';

-- Ground was calibrated to -0.52 for the long haul. That number now lives in the
-- Far tier, so the service-level value goes back to the close-in figure it held
-- before, where it serves only as the fallback for destinations no tier covers
-- (AK, HI, and anything outside the US). Guarded so a hand-tuned value survives.
UPDATE service_config
   SET percent_adjust = -0.44
 WHERE ups_service_code = '03' AND percent_adjust = -0.52;
