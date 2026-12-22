-- 050_v3_users_signup_source.sql — where a new account came from (29B, 2026-12-22).
-- Jon (2026-12-22 15:06Z, week plan item 4): "APPROVED. YOU DO THE WORK" — 29B applies this
-- file to staging and production itself.
--
-- WHAT THIS ADDS (two nullable columns on public.users, no backfill):
--   signup_source     text NULL, CHECK char_length <= 200 (users_signup_source_len).
--                     The FIRST-TOUCH source the browser saw before sign-up, already reduced
--                     by apps/web/src/lib/signup-source.ts to a closed shape:
--                       'utm:<source>/<medium>/<campaign>'   (each [a-z0-9._-]{1,40} or '-')
--                       'ref:<code>'                          (?ref=<code>)
--                       'site:<host>'                         (external referrer host only)
--                       'direct'
--                     Never a full URL, path, query string, email or free text.
--   signup_source_at  timestamptz NULL — server time the source was stored.
--
-- WRITER: only POST /api/users/me/signup-source (apps/web/src/app/api/users/me/signup-source/
--   route.ts) as stemloops_app, which already has UPDATE on public.users. It writes once per
--   account (WHERE signup_source IS NULL) and only within 7 days of created_at, so an old
--   account can never be relabelled. Readers: the KPI board (server-side) and cowork_ro.
--
-- RLS / GRANTS: unchanged. public.users keeps its existing policies; no new grant is needed.
--
-- DEPLOY ORDER: none required. Before 050 is applied the route's UPDATE hits 42703
--   (undefined_column) and answers 204 "not stored", silently; the browser then forgets the
--   source. Apply 050 before the web deploy to keep every source.

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS signup_source text;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS signup_source_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'users_signup_source_len' AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_signup_source_len CHECK (char_length(signup_source) <= 200);
  END IF;
END
$$;
