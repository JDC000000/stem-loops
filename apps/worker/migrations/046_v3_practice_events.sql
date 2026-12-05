-- 046_v3_practice_events.sql — practice events for the KPI board, stored in OUR OWN database
-- (PR #605). Jon's decision (2026-11-30): not Vercel Analytics (Hobby records no custom events),
-- so the KPI board and the admin page can query them. North star: weekly practising users.
--
-- WHAT THIS ADDS
--   1. public.practice_events — one row per event the player sends (POST /api/events):
--        id          bigserial primary key
--        created_at  timestamptz NOT NULL DEFAULT now() (server time; the page sends no time)
--        user_id     uuid NULL REFERENCES public.users(id) ON DELETE SET NULL
--                    the signed-in account, read from the SERVER SESSION only (never from the
--                    request body). Deleting the account keeps its counts, anonymous.
--        anon_hash   text NULL — a signed-out visitor's key for ONE week (keyed SHA-256 of the
--                    Monday-start UTC week and the IP, 32 hex; lib/practice-events-server.ts).
--                    It rotates every Monday and is not jobs.client_ip_hash, so it cannot be
--                    joined to a job, a song or an account. NULL when user_id is set.
--        name        text NOT NULL, CHECK one of the 7 events (practice_events_name_check):
--                    play_start, play_minutes, loop_set, speed_change, part_mute, chords_view,
--                    set_list_add (the list in apps/web/src/lib/practice-allowlist.ts)
--        prop        text NULL, CHECK char_length(prop) <= 16 (practice_events_prop_len):
--                    one fixed word (yes/no, 100/90/75, a stem name, simple/detailed) or NULL.
--      No job id, song, URL, file name or free text column exists, by design.
--   2. Indexes: practice_events_created_at_idx (created_at) for the weekly windows, and
--      practice_events_name_created_at_idx (name, created_at) for per-event counts.
--
-- WRITERS: only POST /api/events (apps/web/src/app/api/events/route.ts), through the web's
--   shared pool (lib/db.ts) as stemloops_app. Readers: the KPI board / admin page (server-side)
--   and cowork_ro. Nothing in the worker reads or writes it.
--
-- RLS: backend-only (the 041 / 042 / 043 / 044 pattern), NO client policy. The only policies
--   are stemloops_app_all (the server role) and cowork_ro_read (A3, only where that role
--   exists). anon / authenticated get nothing (Supabase grants them ALL on new public tables by
--   default, so the REVOKE is load-bearing): with the publishable key a browser can neither
--   SELECT nor INSERT. No auth.uid() policy, so no M-3 stub is needed.
--
-- DEPLOY ORDER: none required. The web tolerates the table not existing yet: the INSERT's
--   42P01 (undefined_table) is "not stored", silently (route answers 204, nothing to Sentry,
--   nothing shown). Events sent before Jon applies 046 are simply not kept.
--
-- APPLYING IT to staging or production is Jon's (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('046_v3_practice_events.sql');
--   Verify afterwards:
--       SELECT to_regclass('public.practice_events');                                 -- not null
--       SELECT relrowsecurity FROM pg_class WHERE oid = 'public.practice_events'::regclass; -- t
--       SELECT has_table_privilege('anon', 'public.practice_events', 'SELECT');        -- f
--       SELECT has_table_privilege('anon', 'public.practice_events', 'INSERT');        -- f
--       SELECT policyname FROM pg_policies WHERE tablename = 'practice_events';        -- stemloops_app_all (+ cowork_ro_read)
--
-- Idempotent: IF NOT EXISTS / guarded DO blocks. No DROP of any kind.
-- Down: migrations/down/046_v3_practice_events_down.sql (by hand only).
--
-- rls-backend-only: practice_events

CREATE TABLE IF NOT EXISTS public.practice_events (
  id         bigserial   PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id    uuid        NULL REFERENCES public.users(id) ON DELETE SET NULL,
  anon_hash  text        NULL,
  name       text        NOT NULL,
  prop       text        NULL,
  CONSTRAINT practice_events_name_check CHECK (name IN (
    'play_start', 'play_minutes', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add'
  )),
  CONSTRAINT practice_events_prop_len CHECK (prop IS NULL OR char_length(prop) <= 16)
);

CREATE INDEX IF NOT EXISTS practice_events_created_at_idx
  ON public.practice_events (created_at);
CREATE INDEX IF NOT EXISTS practice_events_name_created_at_idx
  ON public.practice_events (name, created_at);
-- The FK side of ON DELETE SET NULL: deleting an account must find its rows fast.
CREATE INDEX IF NOT EXISTS practice_events_user_id_idx
  ON public.practice_events (user_id) WHERE user_id IS NOT NULL;

ALTER TABLE public.practice_events ENABLE ROW LEVEL SECURITY;

-- The server role's policy (rule c). Created only when missing: no DROP.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'practice_events' AND policyname = 'stemloops_app_all'
  ) THEN
    CREATE POLICY stemloops_app_all ON public.practice_events
      FOR ALL TO stemloops_app USING (true) WITH CHECK (true);
  END IF;
END $$;

GRANT SELECT, INSERT ON public.practice_events TO stemloops_app;
GRANT USAGE ON SEQUENCE public.practice_events_id_seq TO stemloops_app;
REVOKE ALL ON public.practice_events FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.practice_events_id_seq FROM anon, authenticated;

-- cowork_ro read path (§A3 pattern). No-op where cowork_ro does not exist.
DO $$
DECLARE
  t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cowork_ro') THEN
    FOREACH t IN ARRAY ARRAY['practice_events'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = t AND policyname = 'cowork_ro_read'
      ) THEN
        EXECUTE format('CREATE POLICY cowork_ro_read ON public.%I FOR SELECT TO cowork_ro USING (true)', t);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMENT ON TABLE public.practice_events IS
  'Practice events for the KPI board (PR #605): one closed name + at most one short word. Written only by POST /api/events. See migration 046 header.';
