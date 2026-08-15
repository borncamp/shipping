-- Replace the test-mode boolean with an explicit three-state control.
--
--   disabled  return nothing, ever. A kill switch: if this app misbehaves
--             mid-season, one click sends checkout straight back to the store's
--             own rates, with no redeploy and no Shopify admin surgery.
--   test      return rates only when the keyword appears in the address.
--   live      return rates to everyone.
--
-- "Live" being the absence of test mode was too implicit for something that
-- decides what customers are charged.
--
-- Defaults to 'live' because attaching to a shipping profile is already opt-in:
-- someone who runs `register --attach` has deliberately chosen to go live, and
-- should not then find rates mysteriously missing.

ALTER TABLE settings ADD COLUMN rate_mode TEXT NOT NULL DEFAULT 'live';

UPDATE settings
   SET rate_mode = CASE WHEN test_mode_enabled = 1 THEN 'test' ELSE 'live' END;

ALTER TABLE settings DROP COLUMN test_mode_enabled;
