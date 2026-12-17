-- Deal Desk: comments and to-dos on a deal.
-- Apply with: pnpm deals:migrate
--
-- Comments are the deal's notes (deal_events of kind 'note'). These let them be edited, pinned to the top,
-- and mention a teammate:
--   edited_at: when the author last changed it
--   pinned:    1 to keep it at the top of the deal
--   mentions:  the team emails it @mentions, comma separated, so each person can see what needs them
ALTER TABLE deal_events ADD COLUMN edited_at TEXT;
ALTER TABLE deal_events ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deal_events ADD COLUMN mentions TEXT;
CREATE INDEX IF NOT EXISTS deal_events_mentions ON deal_events (kind, at) WHERE mentions IS NOT NULL;

-- To-dos: the follow-ups table also holds tasks added by hand (source 'manual'), with who it's for (owner)
-- and when it's due.
ALTER TABLE followups ADD COLUMN due TEXT;
