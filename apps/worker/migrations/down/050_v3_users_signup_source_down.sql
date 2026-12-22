-- 050_v3_users_signup_source_down.sql — remove the sign-up source columns (29B, 2026-12-22).
-- Run by hand only; the runner never applies down files.
-- WARNING: discards every stored sign-up source; re-applying 050 does not recover them.
-- The web needs no deploy first: with the columns gone, POST /api/users/me/signup-source
-- treats 42703 as "not stored" and still answers 204.
-- The runner never removes a _migrations row, so this file deletes 050's ledger row itself
-- (the 046 pattern); without it a re-apply of 050 would be skipped.

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_signup_source_len;
ALTER TABLE public.users DROP COLUMN IF EXISTS signup_source_at;
ALTER TABLE public.users DROP COLUMN IF EXISTS signup_source;
DELETE FROM public._migrations WHERE filename = '050_v3_users_signup_source.sql';
