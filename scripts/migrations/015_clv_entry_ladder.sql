-- ============================================================================
-- CLV entry ladder + two-sided close (Published props + private game lines)
-- ============================================================================
-- APPLY MANUALLY in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run
--
-- DO NOT run from CI, this PR, or a production refresh job.
-- Additive / IF NOT EXISTS — safe to re-run. Does not backfill or regrade.
--
-- WHY:
--   Entry price is the best book (Published) or consensus (game lines) while
--   close is a one-sided median, often from a different book. Opposite-side
--   prices were never stored, so a no-vig CLV could not be computed. Line
--   moves dropped out of the CLV denominator because close required an
--   exact line match.
--
-- WHAT THIS DOES:
--   Ten nullable columns on PropValidation. Historical rows stay NULL.
--   Record-time writers store the already-fetched quote ladder (no new
--   Odds API calls). Close capture stores the opposite-side median from
--   the payload it already fetched, and may stamp a nearest-line close
--   marked closeMatchKind = 'nearest_line'.
--
-- WHAT THIS DOES NOT DO:
--   Does not rewrite odds, edge, qualityScore, results, or eligibility.
--   Does not backfill existing rows. Does not change the odds credit budget.
--   Does not drop, rename, or alter existing columns.
--
-- VERIFY:
--   SELECT column_name, data_type, is_nullable
--   FROM information_schema.columns
--   WHERE table_name = 'PropValidation'
--     AND column_name IN (
--       'entryBestOdds', 'entryBestBook', 'entryMedianOdds',
--       'entryOppBestOdds', 'entryOppMedianOdds', 'entryLadderNumBooks',
--       'entryLadderCapturedAt', 'closeOppositeOdds', 'closeOppositeNumBooks',
--       'closeMatchKind'
--     )
--   ORDER BY column_name;
-- ============================================================================

SET lock_timeout = '5s';

ALTER TABLE "PropValidation"
  ADD COLUMN IF NOT EXISTS "entryBestOdds" INTEGER,
  ADD COLUMN IF NOT EXISTS "entryBestBook" TEXT,
  ADD COLUMN IF NOT EXISTS "entryMedianOdds" INTEGER,
  ADD COLUMN IF NOT EXISTS "entryOppBestOdds" INTEGER,
  ADD COLUMN IF NOT EXISTS "entryOppMedianOdds" INTEGER,
  ADD COLUMN IF NOT EXISTS "entryLadderNumBooks" INTEGER,
  ADD COLUMN IF NOT EXISTS "entryLadderCapturedAt" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "closeOppositeOdds" INTEGER,
  ADD COLUMN IF NOT EXISTS "closeOppositeNumBooks" INTEGER,
  ADD COLUMN IF NOT EXISTS "closeMatchKind" TEXT;

COMMENT ON COLUMN "PropValidation"."entryBestOdds" IS
  'Best American price on the picked side at record time. NULL on pre-ladder rows.';
COMMENT ON COLUMN "PropValidation"."entryBestBook" IS
  'Book that offered entryBestOdds. NULL on pre-ladder rows.';
COMMENT ON COLUMN "PropValidation"."entryMedianOdds" IS
  'Median American price across books on the picked side at record time.';
COMMENT ON COLUMN "PropValidation"."entryOppBestOdds" IS
  'Best American price on the opposite side at record time. NULL if that side was not in the fetched ladder.';
COMMENT ON COLUMN "PropValidation"."entryOppMedianOdds" IS
  'Median American price on the opposite side at record time. NULL if that side was not in the fetched ladder.';
COMMENT ON COLUMN "PropValidation"."entryLadderNumBooks" IS
  'Books seen on the picked-side ladder at record time.';
COMMENT ON COLUMN "PropValidation"."entryLadderCapturedAt" IS
  'When the entry ladder was snapshotted from already-fetched quotes.';
COMMENT ON COLUMN "PropValidation"."closeOppositeOdds" IS
  'Median American close on the opposite side. NULL if that side was not in the capture payload.';
COMMENT ON COLUMN "PropValidation"."closeOppositeNumBooks" IS
  'Books seen on the opposite-side close. NULL if unknown.';
COMMENT ON COLUMN "PropValidation"."closeMatchKind" IS
  'same_line or nearest_line. NULL on pre-015 closes.';
