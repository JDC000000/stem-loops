-- 048_v3_job_allowance_debits_plan_code_down.sql — drop job_allowance_debits.plan_code (#915).
-- Run by hand only.
-- Safe for the code: the web route treats undefined_column (42703) naming plan_code as "not
-- migrated yet" and writes the pre-048 row; the admin KPI reads the catalog and falls back to
-- the unsplit rows. The worker never names the column.
-- WARNING: discards the recorded plan of every debit; it is not recoverable afterwards
-- (entitlements.plan_code holds only the current plan), and re-applying 048 brings the column
-- back empty (NULL = "unknown" on the KPI page).
-- Dropping the column drops its FK (job_allowance_debits_plan_code_fkey) with it.
-- The runner never removes a _migrations row, so this file deletes 048's ledger row itself
-- (the 044 / 045 / 047 pattern); without it a re-apply of 048 would be skipped.

ALTER TABLE public.job_allowance_debits DROP COLUMN IF EXISTS plan_code;
DELETE FROM public._migrations WHERE filename = '048_v3_job_allowance_debits_plan_code.sql';
