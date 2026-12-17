-- Deal Desk: the Souq Capital portfolio, which replaces the "Souq Capital Planning" sheet.
-- Apply with: pnpm deals:migrate
--
-- Each funding Souq has sent is a capital request at "Money sent". These add what the sheet tracked per funding:
--   structure:  'one_time' (a single funding, the sheet's quarterly sections) or 'revolver' (a draw on a revolving line)
--   agreement:  1 when the signed agreement is on file
--   ucc_filed:  1 when the UCC filing is done
--   import_key: the sheet row it came from, so importing twice never doubles a funding
ALTER TABLE capital_requests ADD COLUMN structure TEXT NOT NULL DEFAULT 'one_time';
ALTER TABLE capital_requests ADD COLUMN agreement INTEGER NOT NULL DEFAULT 0;
ALTER TABLE capital_requests ADD COLUMN ucc_filed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE capital_requests ADD COLUMN import_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS capital_import_key ON capital_requests (import_key) WHERE import_key IS NOT NULL;

-- And per funded company (the sheet's Companies tab):
--   sector:      Apparel, Food, B2B and so on
--   health:      'maintain' | 'monitor' | 'at_risk' | 'sunset' | 'tbd'
--   health_note: the line that goes with it ("Sunset Dec 1", "$8K due")
--   access_*:    can Souq see their Shopify, QuickBooks, bank (read-only), and do they have an accountant: 'yes' | 'no' | 'na'
ALTER TABLE deals ADD COLUMN sector TEXT;
ALTER TABLE deals ADD COLUMN health TEXT;
ALTER TABLE deals ADD COLUMN health_note TEXT;
ALTER TABLE deals ADD COLUMN access_shopify TEXT;
ALTER TABLE deals ADD COLUMN access_qb TEXT;
ALTER TABLE deals ADD COLUMN access_bank TEXT;
ALTER TABLE deals ADD COLUMN access_accountant TEXT;
