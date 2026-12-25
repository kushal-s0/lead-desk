-- Speed up note counting, lead detail note lookups, chronological lead listing,
-- IST date-window stats/digest queries, and team/owner scoped queries.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_team_owner_created ON leads (team, owner_id, created_at DESC);
