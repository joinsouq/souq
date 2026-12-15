-- Deal Desk email: Claude reads the text of recent emails, not only the preview line.
-- Apply with: pnpm deals:migrate

-- gist:     one sentence on where the thread stands.
-- owe:      the one thing still outstanding on it ("send the signed contract"), if any.
-- owe_side: who has to do it: 'us' or 'them'.
-- owe_done: an outstanding item someone ticked off, so it isn't raised again.
-- read_hid: the version of the thread (Gmail's history id) Claude last read.
-- The text of an email is read when the mailbox is checked and is never stored; only these lines are.
ALTER TABLE mail_threads ADD COLUMN gist TEXT;
ALTER TABLE mail_threads ADD COLUMN owe TEXT;
ALTER TABLE mail_threads ADD COLUMN owe_side TEXT;
ALTER TABLE mail_threads ADD COLUMN owe_done TEXT;
ALTER TABLE mail_threads ADD COLUMN read_hid TEXT;

-- What's waiting in an Inbox is sorted again, this time from the full text.
UPDATE mail_threads SET history_id = NULL, guess = NULL, guess_company = NULL, guess_why = NULL, guess_deal_id = NULL, needs_reply = NULL WHERE state = 'new';
