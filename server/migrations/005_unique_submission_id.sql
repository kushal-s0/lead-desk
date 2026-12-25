-- Ensure each non-null client submission_id creates at most one lead across all instances.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
