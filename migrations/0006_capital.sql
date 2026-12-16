-- Deal Desk: the Capital stream. One row per request for money, whether it's a
-- brand's first application or a later draw from a brand Souq already funds.
-- Apply with: pnpm deals:migrate
--
-- status follows the request's life: requested -> diligence -> approved -> sent,
-- or declined. "sent" is a record that the money went out; the desk never moves money.
CREATE TABLE IF NOT EXISTS capital_requests (
  id              TEXT PRIMARY KEY,
  deal_id         TEXT NOT NULL REFERENCES deals (id) ON DELETE CASCADE,
  kind            TEXT NOT NULL DEFAULT 'draw',        -- 'application' (first request) or 'draw'
  purpose         TEXT NOT NULL DEFAULT 'inventory',   -- 'inventory' | 'services' | 'other'
  title           TEXT NOT NULL,                        -- what it's for, in a few words
  amount          INTEGER,                              -- asked for, whole dollars
  status          TEXT NOT NULL DEFAULT 'requested',
  amount_approved INTEGER,
  decided_at      TEXT,
  decided_by      TEXT,
  decline_reason  TEXT,
  amount_sent     INTEGER,
  sent_on         TEXT,                                 -- the day the money went out (YYYY-MM-DD)
  sent_by         TEXT,                                 -- who recorded it
  sheet_url       TEXT,                                 -- the request workbook or model, if there is one
  notes           TEXT,
  source          TEXT NOT NULL DEFAULT 'desk',        -- 'desk' or 'website'
  requested_at    TEXT NOT NULL,
  created_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS capital_by_status ON capital_requests (status, updated_at);
CREATE INDEX IF NOT EXISTS capital_by_deal ON capital_requests (deal_id);
