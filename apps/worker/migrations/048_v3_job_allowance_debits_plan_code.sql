-- 048_v3_job_allowance_debits_plan_code.sql — record the plan an allowance debit was spent
-- under, so the admin KPI can split "Allowance debits" and "Restored 7 d" by plan (#915).
-- Approved by Jon in the 27B chat (LEDGER-27B row 159).
--
-- WHY A COLUMN (and not a join)
--   entitlements.plan_code holds only the CURRENT plan: a cancel or pause sets it to 'free' in
--   place and keeps period_start, so deriving a debit's plan from entitlements later would show
--   old Pro / Studio debits as Free (#915 comment, LEDGER-27B row 100). The plan has to be
--   copied when the debit is written.
--
-- WHAT THIS ADDS (one column on public.job_allowance_debits; no new table, no new function)
--   plan_code text NULL REFERENCES public.plans(code)
--   Written by the web route in the same INSERT as the debit row, from the same entitlements
--   row as allowance_period_start (lib/billing/rate-limit.ts recordAllowanceDebit and
--   lib/jobs/create-link-job.ts recordTrialOnlyDebit). NULL means "plan not recorded": every
--   row written before this migration (NO backfill: the plan at debit time is not known for
--   them, see above), and a debit by a user with no entitlements row. The admin KPI shows
--   those as "unknown". The FK uses the same target as entitlements.plan_code (013), so any
--   value entitlements can hold is accepted. restore_job_allowance() does not read it.
--
-- RLS: unchanged. job_allowance_debits keeps RLS enabled and its policies and grants (042);
--   the new column inherits the table's grants. anon / authenticated still get nothing. No new
--   table, so no rls-backend-only marker. No auth.* reference, so no M-3 stub.
--
-- Lock and cost: ADD COLUMN ... NULL with no default is a catalog-only change (no table
--   rewrite). The FK is added NOT VALID in a second statement, so neither ALTER scans the
--   table under its brief ACCESS EXCLUSIVE lock; VALIDATE CONSTRAINT then checks the
--   existing rows (all NULL, so it cannot fail) under SHARE UPDATE EXCLUSIVE, which does not
--   block the web route's INSERTs. The FK takes a brief SHARE ROW EXCLUSIVE lock on plans.
--
-- DEPLOY ORDER: either order is safe (the code tolerates the column being absent).
--   * web before 048: recordAllowanceDebit / recordTrialOnlyDebit catch only undefined_column
--     (42703) naming plan_code, roll back to their SAVEPOINT and write the pre-048 row (no
--     plan_code); the admin KPI reads the catalog first and, without the column, shows the
--     unsplit rows only (cost.debitsByPlan = null).
--   * 048 before web: old web code never names the column; new rows have plan_code NULL.
--   The worker does not read or write this column.
--   M-SA condition 5: the PR merges only AFTER Jon has applied this file to staging and prod.
--
-- APPLYING IT to staging or production needs Jon (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('048_v3_job_allowance_debits_plan_code.sql');
--   Verify afterwards:
--       SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
--        WHERE table_schema = 'public' AND table_name = 'job_allowance_debits'
--          AND column_name = 'plan_code';                                  -- 1 row: text, YES, NULL
--       SELECT convalidated, pg_get_constraintdef(oid) FROM pg_constraint
--        WHERE conname = 'job_allowance_debits_plan_code_fkey';           -- 1 row: t, FOREIGN KEY (plan_code) REFERENCES plans(code)
--       SELECT relrowsecurity FROM pg_class
--        WHERE oid = 'public.job_allowance_debits'::regclass;              -- t
--
-- Idempotent: ADD COLUMN IF NOT EXISTS; the FK is added only when no constraint of that name
-- exists (guarded DO block); VALIDATE of an already valid constraint is a no-op; COMMENT
-- overwrites.
-- Down: migrations/down/048_v3_job_allowance_debits_plan_code_down.sql.

ALTER TABLE public.job_allowance_debits
  ADD COLUMN IF NOT EXISTS plan_code text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.job_allowance_debits'::regclass
      AND conname = 'job_allowance_debits_plan_code_fkey'
  ) THEN
    ALTER TABLE public.job_allowance_debits
      ADD CONSTRAINT job_allowance_debits_plan_code_fkey
        FOREIGN KEY (plan_code) REFERENCES public.plans(code) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.job_allowance_debits
  VALIDATE CONSTRAINT job_allowance_debits_plan_code_fkey;

COMMENT ON COLUMN public.job_allowance_debits.plan_code IS
  'entitlements.plan_code when the debit was written (#915). NULL = not recorded (rows before 048, or no entitlements row). See migration 048.';
