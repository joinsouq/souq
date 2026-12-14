-- Deal Desk email: keep the Inbox to mail that matters.
-- Apply with: pnpm deals:migrate

-- direct:      the mailbox's owner is addressed (in To) or has written on the thread.
--              Mail they're only copied on is kept out of the way.
-- recurring:   one of a run of look-alike emails (daily reports and the like).
-- needs_reply: Claude's read of whether the latest message is waiting on an answer (1/0, NULL = not judged).
-- guess_deal_id: the deal Claude thinks an unlinked thread belongs to.
ALTER TABLE mail_threads ADD COLUMN direct INTEGER NOT NULL DEFAULT 1;
ALTER TABLE mail_threads ADD COLUMN recurring INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mail_threads ADD COLUMN needs_reply INTEGER;
ALTER TABLE mail_threads ADD COLUMN guess_deal_id TEXT;

-- Senders a person has chosen never to see in their Inbox tab.
CREATE TABLE IF NOT EXISTS mail_mutes (
  mailbox    TEXT NOT NULL REFERENCES mailboxes (email) ON DELETE CASCADE,
  sender     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mailbox, sender)
);

-- Threads already waiting in an Inbox are read again under the new rules.
UPDATE mail_threads SET history_id = NULL, guess = NULL, guess_company = NULL, guess_why = NULL WHERE state = 'new';
