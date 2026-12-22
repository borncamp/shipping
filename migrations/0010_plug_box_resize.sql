-- Plug shipping is one charge per ORDER, not per box.
--
-- 0009 shipped the plug rule as flat_per_box, which multiplies: twenty boxes of
-- plugs would have been twenty times $14. That is not how the merchant sells
-- them -- an order of plugs is $14, or free over the threshold, however many
-- trays it takes. set_price replaces the plug amount outright, so the box count
-- stops mattering.
--
-- Which also means the box dimensions and capacity are bookkeeping rather than
-- pricing: they decide how many boxes the packer reports, and nothing else.
-- Corrected anyway so the packing report matches what actually gets shipped --
-- a 10x8x6 holding 20 two-inch plugs.
--
-- The name carries the dimensions, by the convention the other boxes follow, so
-- it changes with them. Rules reference a box BY NAME, so the rule rows have to
-- move in the same statement -- which is the sharp edge of naming as a key.

UPDATE boxes
   SET name = 'Plug box 10x8x6', width_in = 8
 WHERE name = 'Plug box 10x10x6';

UPDATE box_loadout_items
   SET qty = 20
 WHERE tag = 'plug'
   AND loadout_id IN (
     SELECT l.id FROM box_loadouts l
     JOIN boxes b ON b.id = l.box_id
     WHERE b.name = 'Plug box 10x8x6'
   );

UPDATE pricing_rules
   SET scope_value = 'Plug box 10x8x6'
 WHERE scope = 'box' AND scope_value = 'Plug box 10x10x6';

-- The charge itself: once per order, not once per box.
UPDATE pricing_rules
   SET action = 'set_price',
       notes = 'One charge for the whole order however many trays it takes. set_price replaces the plug amount outright, so the box count does not multiply it.'
 WHERE name = 'Plug box flat rate' AND action = 'flat_per_box';
