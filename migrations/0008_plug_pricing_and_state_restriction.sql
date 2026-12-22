-- Two changes that arrived together: plugs priced by a flat rule, and a
-- shop-wide seasonal shipping restriction.
--
-- PLUGS. A plug is a seedling in a small cell tray. Running them through the box
-- packer and UPS was always a poor fit: they are light, they travel in trays
-- rather than boxes, and the published rate for a 10x10x6 bears little relation
-- to what shipping them actually costs. The merchant already knows the answer --
-- a flat fee under a threshold, free over it -- so the app charges that instead
-- of deriving a worse number from UPS. Plug items are removed from the packing
-- input entirely and never reach UPS. Trees and shrubs are untouched.
--
-- The plug charge sits outside the tier system on purpose: tiers model how the
-- UPS published rate drifts from the real label cost with distance, and a flat
-- fee has no published rate to drift from.

ALTER TABLE settings ADD COLUMN plug_flat_rate_cents INTEGER NOT NULL DEFAULT 1400;
ALTER TABLE settings ADD COLUMN plug_free_threshold_cents INTEGER NOT NULL DEFAULT 4900;
ALTER TABLE settings ADD COLUMN plug_tag TEXT NOT NULL DEFAULT 'plug';
ALTER TABLE settings ADD COLUMN plug_display_name TEXT NOT NULL DEFAULT 'First Week of May - UPS';
ALTER TABLE settings ADD COLUMN mixed_display_name TEXT NOT NULL DEFAULT 'Trees & shrubs: first full week of April / Plugs: first week of May - UPS';

-- SEASONAL SHIPPING RESTRICTION. Past a point in the year the store stops
-- shipping to Japanese beetle quarantine states entirely -- not just plugs.
--
-- Under the U.S. Domestic Japanese Beetle Harmonization Plan, Category 1 states
-- (AZ, CA, HI, ID, NV, OR, UT, WA) treat the beetle as a quarantine pest and
-- Category 2 states regulate it; both require a Japanese Beetle Compliance
-- Agreement for host material arriving from an infested state. Buffalo is in
-- New York, which is Category 3 -- generally infested, unregulated -- so
-- everything shipped from here is host material from an infested origin.
--
-- The default allow-list below is the merchant's established practice: broadly
-- Categories 3 and 4, where the beetle has no regulatory significance. It is a
-- quarantine boundary, not a transit-time one, which is why it gates EVERY cart
-- regardless of contents -- a tree is as much host material as a tray of plugs.
--
-- Default OFF, and the default list is the in-season footprint. Turning it on
-- withholds rates from real customers across roughly twenty states, which should
-- be a deliberate act rather than something a migration does on its way past.
ALTER TABLE settings ADD COLUMN state_restriction_enabled INTEGER NOT NULL DEFAULT 0;

-- JSON array of two-letter codes, the same shape as origin_json.
ALTER TABLE settings ADD COLUMN allowed_shipping_states_json TEXT NOT NULL DEFAULT '["CT","DE","DC","FL","GA","IL","IN","IA","KY","LA","ME","MD","MA","MI","MN","MO","NH","NJ","NM","NY","NC","OH","PA","RI","SC","SD","TN","VT","VA","WV","WI"]';
