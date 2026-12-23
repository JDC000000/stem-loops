-- 052_v3_users_lifecycle_emails_off_down.sql — remove the lifecycle email opt-out column
-- (29B, 2026-12-23). Run by hand only; the runner never applies down files.
-- WARNING: discards every user's "emails off" choice; re-applying 052 does not recover them,
-- so every opted-out user would be emailed again once LIFECYCLE_EMAILS_LIVE is on. Do not run
-- this on production while the emails are live.
-- The web needs no deploy first: with the column gone, the recipient SQL hits 42703 and sends
-- nothing, and PATCH /api/users/me/lifecycle-emails answers 503.
-- The runner never removes a _migrations row, so this file deletes 052's ledger row itself
-- (the 046 pattern); without it a re-apply of 052 would be skipped.

ALTER TABLE public.users DROP COLUMN IF EXISTS lifecycle_emails_off_at;
DELETE FROM public._migrations WHERE filename = '052_v3_users_lifecycle_emails_off.sql';
