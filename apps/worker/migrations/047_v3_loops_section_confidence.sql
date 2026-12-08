-- 047_v3_loops_section_confidence.sql — loops.section_confidence: how reliable section_label is
-- (design D16 phase A; Jon approved the column 2026-12-07).
--
-- WHAT THIS ADDS (one column on public.loops; no new table, no new function)
--   section_confidence real NULL, CHECK (section_confidence BETWEEN 0 AND 1)
--   The worker's score for the row's section_label, 0..1, from
--   apps/worker/src/worker/classifier/section_labeler.py (position certainty for
--   intro/outro, energy margin from the tertile line for chorus/verse, the weaker of the two
--   facts for bridge). The web will show a section name such as "Chorus" only above a
--   threshold (phase B, a separate web PR); phase A only stores and serves the number.
--   NULL means "not scored": every row written before this migration (NO backfill — the
--   audio the score is measured on is not kept), and the offline stub rows.
--   The CHECK is the database's backstop: no code path can write a score outside 0..1.
--   NULL passes a CHECK, so old rows are untouched.
--
-- RLS: unchanged. public.loops already has RLS and its policies; the new column inherits the
--   table's grants. No new table, so no rls-backend-only marker and no D-b backstop trigger.
--   No auth.* reference, so no M-3 stub.
--
-- Lock and cost: ADD COLUMN ... NULL with no default is a catalog-only change (no table
--   rewrite). Adding the CHECK scans loops once to validate it under the ADD COLUMN's brief
--   ACCESS EXCLUSIVE lock; every existing value is NULL, so it cannot fail.
--
-- DEPLOY ORDER (required; each step after the previous one is confirmed):
--   1. Jon applies THIS migration to staging and prod BEFORE the PR merges.
--   2. Merge. Vercel AUTO-DEPLOYS the web app from v3/main; GET /api/jobs/:id selects
--      loops.section_confidence, so web before 047 answers 500 on every job page with
--      "column section_confidence does not exist".
--   3. Deploy the WORKER by hand (GitHub Actions -> Deploy -> target `worker`, ref v3/main).
--      A new worker before 047 fails every job at record_loops (INSERT names the column).
--   Old code against the new schema is unaffected (the column is unused and nullable).
--
-- APPLYING IT to staging or production needs Jon (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('047_v3_loops_section_confidence.sql');
--   Verify afterwards:
--       SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
--        WHERE table_schema = 'public' AND table_name = 'loops'
--          AND column_name = 'section_confidence';                  -- 1 row: real, YES, NULL
--       SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
--        WHERE conname = 'loops_section_confidence_range';           -- 1 row
--       SELECT count(*) FROM public.loops WHERE section_confidence IS NOT NULL;  -- 0 (no backfill)
--
-- Idempotent: ADD COLUMN IF NOT EXISTS (the column's constraint is skipped with it when the
-- column already exists); COMMENT is a plain overwrite.
-- Down: migrations/down/047_v3_loops_section_confidence_down.sql.

ALTER TABLE public.loops
  ADD COLUMN IF NOT EXISTS section_confidence real NULL
    CONSTRAINT loops_section_confidence_range
      CHECK (section_confidence >= 0 AND section_confidence <= 1);

COMMENT ON COLUMN public.loops.section_confidence IS
  'How reliable section_label is, 0..1 (worker classifier/section_labeler.py). NULL = not scored (rows before 047, stub rows). See migration 047.';
