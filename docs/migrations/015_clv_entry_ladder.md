# CLV entry ladder + two-sided close

Executable SQL: `scripts/migrations/015_clv_entry_ladder.sql`.
Rollback: `scripts/migrations/015_clv_entry_ladder_rollback.sql`.
Both set `lock_timeout = '5s'`.

Do **not** run these from CI, a cloud agent, or a production refresh job.
Anthony applies them in the Supabase SQL editor.

Prisma `PropValidation` includes the ten new nullable scalars. `closeOdds`
and `entryBook` stay SQL-only (007 / 010). Writers retry without the new
columns on `PGRST204` / `42703`. Existing rows stay NULL. Old report
rows print `n/a (pre-ladder)` and are never imputed.

## Schema diff

```sql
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
```

No drops, renames, or rewrites of `odds` / `entryBook` / `closeOdds`.

## How to apply (do not run from this PR)

1. Open Supabase → SQL Editor.
2. Paste `scripts/migrations/015_clv_entry_ladder.sql`.
3. Run it in a planned ops window. The script is `IF NOT EXISTS` /
   additive and can be re-run.
4. Confirm with the `information_schema.columns` check in that file.

Do **not** apply from CI. Do not backfill. Do not regrade. Do not
change Published eligibility, privacy, grading, or the Odds API credit
budget. A separate dry-run backfill script exists
(`scripts/backfill-clv-ladder.js`) and must not be run from this PR.

Rollback (same editor, do not run from CI):
`scripts/migrations/015_clv_entry_ladder_rollback.sql` drops the ten
columns. Recorded odds, grades, and 007 closes stay.

## Capture / record

No extra Odds API calls. Entry ladders are snapshotted from
`PlayerPropCache.quotes` (Published) and already-loaded `Odds` rows
(game lines). Close capture stores the opposite-side median from the
event-odds / `ClosingOdds` payload it already fetched. Missing opposite
sides are stored as NULL and counted in `report-published-clv.js`.
