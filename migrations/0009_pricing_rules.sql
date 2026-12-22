-- One rules table in place of a growing set of one-off pricing settings.
--
-- The app had accumulated plug_flat_rate_cents, plug_free_threshold_cents,
-- plug_tag, state_restriction_enabled, allowed_shipping_states_json and
-- handling_fee_cents, each with its own column, its own branch in the quote
-- path and its own admin field -- and a per-box packing fee was about to add a
-- seventh. Each new pricing idea cost a migration, a code change and a deploy.
--
-- These rows express the same ideas as data. Rules run AFTER the existing
-- pipeline, which is untouched: packing, UPS live rates, boxes, services and
-- destination tiers all behave exactly as before, and rules only adjust the
-- amounts that pipeline produced.

CREATE TABLE pricing_rules (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id               INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name                  TEXT    NOT NULL,
  enabled               INTEGER NOT NULL DEFAULT 1,
  -- Lower runs first. Ties break on id, so evaluation order is total and a
  -- reordering in the admin cannot make a price depend on row insertion order.
  priority              INTEGER NOT NULL DEFAULT 100,
  notes                 TEXT,

  -- 'tag' | 'box' | 'order'. Decides which lines match, what the subtotal is
  -- computed over, and which amount the action adjusts.
  scope                 TEXT    NOT NULL,
  -- For scope 'tag', the shipping tag. For scope 'box', a box name or '*' for
  -- every box. Unused for scope 'order'.
  scope_value           TEXT,

  -- Match conditions. All optional, and ALL present ones must match.
  states_in_json        TEXT,
  states_not_in_json    TEXT,
  tiers_in_json         TEXT,
  -- Recurring month-day window, 'MM-DD', evaluated in America/New_York.
  -- from > to means the window wraps the new year, e.g. 11-01 to 05-31.
  active_from           TEXT,
  active_to             TEXT,
  subtotal_min_cents    INTEGER,
  subtotal_max_cents    INTEGER,

  -- flat_per_box | flat_per_item | flat_per_order | percent | set_price
  -- | free | min_price | max_price | block
  action                TEXT    NOT NULL,
  -- Cents, or a fraction for 'percent'. Unused by 'free' and 'block'.
  action_value          REAL    NOT NULL DEFAULT 0,
  -- Overrides the rate name at checkout when this rule applies.
  display_name_override TEXT
);
CREATE INDEX idx_pricing_rules_eval ON pricing_rules(shop_id, enabled, priority, id);

-- Whether UPS prices this box, or a rule does.
--
-- Plugs are not special: they pack into a box like everything else. What is
-- special is that their box costs about the same to ship every time, so the
-- merchant prices it flat rather than asking UPS. The earlier implementation
-- had plugs bypassing the packer entirely, which produced the right number for
-- the wrong reason and left "how many plug boxes is that" unanswerable.
--
-- A fixed-price box must stay OUT of the UPS request. UPS prices a shipment as
-- one total across all its packages, so a box left in the request would have
-- its cost folded into that total and then charged again by the rule.
--
-- This is a property of the box, not of a rule: a box can have no pricing rule
-- yet, and that is a configuration gap the admin should warn about rather than
-- a reason to start billing it through UPS.
ALTER TABLE boxes ADD COLUMN ups_priced INTEGER NOT NULL DEFAULT 1;

UPDATE boxes SET ups_priced = 0 WHERE name = 'Plug box 10x10x6';

-- Seed rows reproducing today's behaviour, plus the new per-box fee.
--
-- Priorities leave gaps so a rule can be slotted between two others without
-- renumbering the table.

-- Priority 0: refusals run before anything is priced.
-- Japanese beetle quarantine. Category 1 states treat the beetle as a
-- quarantine pest and Category 2 states regulate it; everything shipped from
-- Buffalo is host material from an infested (Category 3) origin. The listed
-- states are where the beetle carries no regulatory significance, so the rule
-- blocks everywhere else, and only inside the summer window.
INSERT INTO pricing_rules
  (shop_id, name, enabled, priority, scope, scope_value, states_not_in_json,
   active_from, active_to, action, action_value, notes)
SELECT s.id, 'Japanese beetle season restriction', 1, 0, 'order', NULL,
  '["CT","DE","DC","FL","GA","IL","IN","IA","KY","LA","ME","MD","MA","MI","MN","MO","NH","NJ","NM","NY","NC","OH","PA","RI","SC","SD","TN","VT","VA","WV","WI"]',
  '06-01', '10-31', 'block', 0,
  'Blocks every cart to a state outside the listed set, June 1 to October 31. Applies to trees and shrubs as much as plugs: a quarantine covers host material, not fragile material.'
FROM shops s;

-- Priority 10: the plug box costs a flat amount, per box.
INSERT INTO pricing_rules
  (shop_id, name, enabled, priority, scope, scope_value, action, action_value,
   display_name_override, notes)
SELECT s.id, 'Plug box flat rate', 1, 10, 'box', 'Plug box 10x10x6',
  'flat_per_box', 1400, 'First Week of May - UPS',
  'The box holds 10 plugs and ships for about the same every time, so it is priced flat instead of through UPS. Per box: two boxes cost twice.'
FROM shops s;

-- Priority 20: and ships free once there are enough plugs in it.
INSERT INTO pricing_rules
  (shop_id, name, enabled, priority, scope, scope_value, subtotal_min_cents,
   action, action_value, notes)
SELECT s.id, 'Plug free shipping', 1, 20, 'box', 'Plug box 10x10x6', 4900, 'free', 0,
  'Subtotal is over the lines inside this box, which are the plug lines, so tree value never reaches the threshold.'
FROM shops s;

-- Priority 30: the per-box packing fee. The one intended price change here --
-- every woody order goes up by 550 a box.
INSERT INTO pricing_rules
  (shop_id, name, enabled, priority, scope, scope_value, action, action_value, notes)
SELECT s.id, 'Box packing fee', 1, 30, 'box', '*', 'flat_per_box', 550,
  'Applies to UPS-priced boxes only, which is what the wildcard means. Added after the destination tier, so it is never scaled by it.'
FROM shops s;

-- Priority 40: handling, kept as a placeholder at the zero it has always been.
INSERT INTO pricing_rules
  (shop_id, name, enabled, priority, scope, scope_value, action, action_value, notes)
SELECT s.id, 'Handling', 1, 40, 'order', NULL, 'flat_per_order', 0,
  'Replaces settings.handling_fee_cents, which was zero in production.'
FROM shops s;

-- The settings these rules replace. Dropped only now, after the seeded rows
-- above reproduce every price the old columns produced -- which the snapshot
-- tests committed before this change assert.
--
-- plug_display_name and mixed_display_name survive: they are what a rate is
-- CALLED, not what it costs, and no single rule knows a cart is mixed.
ALTER TABLE settings DROP COLUMN plug_flat_rate_cents;
ALTER TABLE settings DROP COLUMN plug_free_threshold_cents;
ALTER TABLE settings DROP COLUMN plug_tag;
ALTER TABLE settings DROP COLUMN state_restriction_enabled;
ALTER TABLE settings DROP COLUMN allowed_shipping_states_json;
ALTER TABLE settings DROP COLUMN handling_fee_cents;
