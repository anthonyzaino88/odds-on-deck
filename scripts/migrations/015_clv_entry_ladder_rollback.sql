-- ============================================================================
-- ROLLBACK for 015_clv_entry_ladder.sql
-- ============================================================================
-- APPLY MANUALLY in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run
--
-- DO NOT run from CI, this PR, or a production refresh job.
-- Drops the ten additive CLV ladder / opposite-close columns. Does not
-- touch odds / result / qualityScore / closeOdds / entryBook.
-- Historical Published prices and 007 closes stay.
--
-- After rollback, persist and capture retry without these columns
-- (PGRST204 / 42703). Report prints n/a (pre-ladder) for movement /
-- shopping. Legacy one-sided CLV still reads closeOdds.
-- ============================================================================

SET lock_timeout = '5s';

ALTER TABLE "PropValidation"
  DROP COLUMN IF EXISTS "entryBestOdds",
  DROP COLUMN IF EXISTS "entryBestBook",
  DROP COLUMN IF EXISTS "entryMedianOdds",
  DROP COLUMN IF EXISTS "entryOppBestOdds",
  DROP COLUMN IF EXISTS "entryOppMedianOdds",
  DROP COLUMN IF EXISTS "entryLadderNumBooks",
  DROP COLUMN IF EXISTS "entryLadderCapturedAt",
  DROP COLUMN IF EXISTS "closeOppositeOdds",
  DROP COLUMN IF EXISTS "closeOppositeNumBooks",
  DROP COLUMN IF EXISTS "closeMatchKind";
