-- Deal Desk (joinsouq.com/admin): every Souq deal in one place.
-- Apply with: npx wrangler d1 migrations apply souq-deals --remote

CREATE TABLE IF NOT EXISTS deals (
  id            TEXT PRIMARY KEY,
  company       TEXT NOT NULL,
  legal_name    TEXT,
  contact_name  TEXT,
  contact_email TEXT,
  kind          TEXT NOT NULL DEFAULT 'capital',   -- capital | accelerator | 3pl | services | other
  ask           TEXT,                               -- what they want, in words: "revolving goods line"
  amount        INTEGER,                            -- how much, in whole dollars (optional)
  stage         TEXT NOT NULL DEFAULT 'new',        -- new | intro | proposal | documents | underwriting | closing | live | passed
  ball          TEXT NOT NULL DEFAULT 'souq',       -- whose move: souq (needs reply) | them (waiting on them)
  owner         TEXT,                               -- team member's email
  due           TEXT,                               -- YYYY-MM-DD
  next_step     TEXT,
  summary       TEXT,
  source        TEXT NOT NULL DEFAULT 'manual',     -- manual | website | asana | email
  asana_gid     TEXT UNIQUE,                        -- the Customer Pipeline card, while Asana is still in use
  asana_url     TEXT,
  drive_url     TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS deals_stage ON deals (stage);
CREATE INDEX IF NOT EXISTS deals_due ON deals (due);

-- Notes and the history of changes on each deal.
CREATE TABLE IF NOT EXISTS deal_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id TEXT NOT NULL REFERENCES deals (id) ON DELETE CASCADE,
  at      TEXT NOT NULL,
  who     TEXT NOT NULL,
  kind    TEXT NOT NULL,                            -- note | change | created
  text    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS deal_events_deal ON deal_events (deal_id, at);
