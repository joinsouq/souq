-- Deal Desk: money asks spotted in email, for the Capital tab.
-- Apply with: pnpm deals:migrate
--
-- When Claude reads a client's email it also notes whether they are asking Souq for money
-- (a first round or a draw): how much, and for what. The Capital tab shows these so they can be
-- logged as requests in one click. As with the rest of email, only these short lines are kept.
--
-- money_amount: dollars asked for, if the email says
-- money_what:   what it's for, in a few words
-- money_done:   an ask already logged as a request or dismissed, so the next read doesn't raise it again
ALTER TABLE mail_threads ADD COLUMN money_amount INTEGER;
ALTER TABLE mail_threads ADD COLUMN money_what TEXT;
ALTER TABLE mail_threads ADD COLUMN money_done TEXT;

-- Read the emails of funding clients again on the next check, so asks already in them are found.
UPDATE mail_threads SET read_hid = NULL WHERE state = 'deal' AND deal_id IN (SELECT id FROM deals WHERE kind = 'capital');
