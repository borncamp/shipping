-- What the customer reads under the shipping rate at checkout.
--
-- The app had been passing UPS's time-in-transit text through as the rate
-- description, and sending UPS's estimated arrival as min/max_delivery_date so
-- Shopify drew its own estimate from it. Both describe how long UPS takes once
-- a parcel is moving, which is not the question a shopper is asking: orders are
-- taken now and ship in the first full week of April, so "1 business day" under
-- the rate was simply wrong, and wrong in the direction that causes a support
-- ticket or a chargeback.
--
-- A setting rather than a constant because the honest answer changes with the
-- season, and changing it should not need a deploy.

ALTER TABLE settings ADD COLUMN rate_description TEXT NOT NULL DEFAULT 'Tracking number provided';
