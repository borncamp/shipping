-- Test mode: a canary keyword that makes our rates visible only to us.
--
-- Shopify shows whatever rates a carrier service returns, so returning an empty
-- list is indistinguishable from having no rate at all -- the customer just sees
-- the store's existing options. That lets the carrier service be attached to a
-- live shipping profile while staying invisible, so checkout can be tested for
-- real without customers seeing two competing sets of rates.
--
-- Off by default: a fresh install should behave normally once attached.

ALTER TABLE settings ADD COLUMN test_mode_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN test_mode_keyword TEXT NOT NULL DEFAULT 'Biggles McGoo';
