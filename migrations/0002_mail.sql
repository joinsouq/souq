-- Deal Desk email: each team member can connect their own Gmail.
-- Apply with: pnpm deals:migrate

-- One row per connected mailbox. The Google token is stored encrypted
-- (see functions/_lib/mail.ts); it lets the desk read mail and save drafts,
-- never send.
CREATE TABLE IF NOT EXISTS mailboxes (
  email        TEXT PRIMARY KEY,
  token        TEXT NOT NULL,
  connected_at TEXT NOT NULL,
  synced_at    TEXT,
  error        TEXT
);

-- Email threads the desk has seen. Only who, when, the subject and Gmail's
-- one-line preview are kept; message bodies stay in Gmail.
--   state: new (waiting in its owner's Inbox tab, private to them)
--          deal (linked to a deal, visible to the team on that deal)
--          ignored (not a deal)
CREATE TABLE IF NOT EXISTS mail_threads (
  mailbox       TEXT NOT NULL REFERENCES mailboxes (email) ON DELETE CASCADE,
  thread_id     TEXT NOT NULL,
  history_id    TEXT,
  subject       TEXT,
  from_name     TEXT,
  from_email    TEXT,
  people        TEXT,              -- JSON list of everyone outside the team on the thread
  snippet       TEXT,
  last_at       TEXT,
  last_from_me  INTEGER NOT NULL DEFAULT 0,
  messages      INTEGER NOT NULL DEFAULT 1,
  state         TEXT NOT NULL DEFAULT 'new',
  deal_id       TEXT REFERENCES deals (id) ON DELETE SET NULL,
  guess         TEXT,              -- Claude's read of an unlinked thread: deal | not
  guess_company TEXT,
  guess_why     TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (mailbox, thread_id)
);

CREATE INDEX IF NOT EXISTS mail_threads_inbox ON mail_threads (mailbox, state, last_at);
CREATE INDEX IF NOT EXISTS mail_threads_deal ON mail_threads (deal_id);
