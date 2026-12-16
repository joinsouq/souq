-- Deal Desk: follow-ups from calls, document requests sent from the desk, and a little bookkeeping.
-- Apply with: pnpm deals:migrate

-- The founder's private upload link, kept on the deal so the desk can send the
-- document request itself, and when that request went out.
ALTER TABLE deals ADD COLUMN upload_link TEXT;
ALTER TABLE deals ADD COLUMN docs_sent_at TEXT;

-- Things someone said they'd do on a call. Each belongs to one deal and stays
-- on the brief until it's ticked off. side: 'us' (Souq owes it) or 'them'.
-- source: 'call' (read from Granola) or 'pasted' (call notes pasted on the deal).
CREATE TABLE IF NOT EXISTS followups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id    TEXT NOT NULL REFERENCES deals (id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  source_id  TEXT,
  title      TEXT,
  held_at    TEXT,
  owner      TEXT,
  text       TEXT NOT NULL,
  side       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at    TEXT,
  done_by    TEXT
);
CREATE INDEX IF NOT EXISTS followups_open ON followups (deal_id, done_at);

-- Granola notes the desk has already read, so each is read once per version.
-- Only the note's id, title and date are kept here. Its text is never stored.
CREATE TABLE IF NOT EXISTS calls (
  note_id  TEXT PRIMARY KEY,
  title    TEXT,
  held_at  TEXT,
  owner    TEXT,
  version  TEXT,
  deals    INTEGER NOT NULL DEFAULT 0,
  read_at  TEXT NOT NULL
);

-- Small values the background check keeps between runs (when it last ran, where it got to).
CREATE TABLE IF NOT EXISTS desk_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
