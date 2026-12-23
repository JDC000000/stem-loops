-- 053_v3_song_part_fixes.sql — a song's part names, corrected by its owner (one-tap fix).
--
-- WHAT THIS ADDS
--   1. public.song_part_fixes — one row per part the owner named (or confirmed) in the player:
--        job_id, user_id   the song and its owner; both ON DELETE CASCADE, so a fix goes with the
--                          song and with the account.
--        start_ms          where the part starts, whole milliseconds. The player matches a fix to
--                          the nearest part start within 1.5 s, because corrected bar lines can move
--                          a start (apps/web/src/lib/play/part-names.ts matchStarts).
--        name              1-24 characters (MAX_PART_NAME_LEN in the same file).
--        model_label, model_confidence   what the detector had said for that part, when known.
--        updated_at        when the owner made the change (not when it arrived): a change made on a
--                          device that was offline must not replace a newer one. 1970 = no date
--                          known (a name kept on a device from before accounts held names).
--      PRIMARY KEY (job_id, user_id, start_ms): one name per part start.
--      Limit: 100 rows per song (MAX_PART_FIXES), enforced by the route under an advisory lock.
--
--   2. Two backstops. Each is SECURITY DEFINER with a pinned search_path (the 043 / 044 pattern),
--      deletes only the rows of the row being changed, and has EXECUTE revoked:
--        a. AFTER UPDATE OF deleted_at ON public.users: a tombstoned account keeps no fixes even if
--           the later Supabase Admin delete (which cascades public.users) fails.
--        b. AFTER UPDATE OF client_ip_hash ON public.jobs, when it becomes 'purged' (PURGED_MARKER in
--           apps/worker/src/worker/cleanup.py): the retention sweep cannot delete a job that ledger
--           rows point at, so it blanks the song's content and keeps the row. The CASCADE does not
--           fire then, and names the user typed must go with the rest of the song.
--
-- WRITERS: only PUT / DELETE /api/jobs/:id/part-fixes. READER: GET /api/jobs/:id, for the owner only.
--
-- RLS: backend-only (the 028 / 041 / 042 / 043 / 044 pattern). The web connects as stemloops_app,
--   whose policy admits every row; ownership is enforced in the routes from getUser(). anon /
--   authenticated get nothing (Supabase grants them ALL on new public tables by default, so the
--   REVOKE is load-bearing). No auth.uid() policy, so no M-3 stub is needed.
--
-- DEPLOY ORDER: any. Before 053 the web treats 42P01 (undefined_table) as "not migrated yet": the
--   player keeps part names on the device, as before, and they move to the account the next time
--   the owner opens the song after 053 is applied. The worker does not use this table.
--
-- LOCKS: the foreign keys and the triggers lock public.jobs and public.users against writes until
--   the file commits. lock_timeout (the 048 pattern) makes it give up after 5 s instead of queueing
--   every new job behind it. "canceling statement due to lock timeout" means nothing was changed:
--   run it again. Run it in ONE transaction (the runner and the SQL editor do; psql needs -1).
--
-- APPLYING IT to staging or production needs Jon (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('053_v3_song_part_fixes.sql');
--   Verify afterwards:
--       SELECT to_regclass('public.song_part_fixes');                                        -- not null
--       SELECT relrowsecurity FROM pg_class WHERE oid = 'public.song_part_fixes'::regclass;  -- t
--       SELECT has_table_privilege('anon', 'public.song_part_fixes', 'SELECT');              -- f
--       SELECT tgname FROM pg_trigger WHERE tgname IN
--         ('users_tombstone_delete_song_part_fixes', 'jobs_purge_delete_song_part_fixes');    -- 2 rows
--
-- Idempotent: IF NOT EXISTS / DROP ... IF EXISTS / CREATE OR REPLACE / guarded DO block.
-- Down: migrations/down/053_v3_song_part_fixes_down.sql.
--
-- rls-backend-only: song_part_fixes

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.song_part_fixes (
  job_id           uuid        NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  user_id          uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  start_ms         integer     NOT NULL,
  name             text        NOT NULL,
  model_label      text        NULL,
  model_confidence real        NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, user_id, start_ms),
  CONSTRAINT song_part_fixes_start_range CHECK (start_ms BETWEEN 0 AND 86400000),
  CONSTRAINT song_part_fixes_name_len CHECK (char_length(name) BETWEEN 1 AND 24),
  CONSTRAINT song_part_fixes_label_len CHECK (model_label IS NULL OR char_length(model_label) BETWEEN 1 AND 40),
  CONSTRAINT song_part_fixes_confidence_range CHECK (model_confidence IS NULL OR model_confidence BETWEEN 0 AND 1)
);

-- The FK side of ON DELETE CASCADE from users (the primary key leads with job_id).
CREATE INDEX IF NOT EXISTS song_part_fixes_user_idx ON public.song_part_fixes (user_id);

ALTER TABLE public.song_part_fixes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stemloops_app_all ON public.song_part_fixes;
CREATE POLICY stemloops_app_all ON public.song_part_fixes
  FOR ALL TO stemloops_app USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.song_part_fixes TO stemloops_app;
REVOKE ALL ON public.song_part_fixes FROM anon, authenticated;

-- cowork_ro read path (§A3 pattern). No-op where cowork_ro does not exist.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cowork_ro') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'song_part_fixes' AND policyname = 'cowork_ro_read'
    ) THEN
      CREATE POLICY cowork_ro_read ON public.song_part_fixes
        FOR SELECT TO cowork_ro USING (true);
    END IF;
  END IF;
END $$;

COMMENT ON TABLE public.song_part_fixes IS
  'Part names the song''s owner corrected or confirmed in the player, by part start. See migration 053 header.';

-- Backstop a: a tombstoned account keeps no fixes.
CREATE OR REPLACE FUNCTION public.delete_song_part_fixes_for_tombstoned_user()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.song_part_fixes WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_song_part_fixes_for_tombstoned_user() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_song_part_fixes_for_tombstoned_user() FROM anon, authenticated;

DROP TRIGGER IF EXISTS users_tombstone_delete_song_part_fixes ON public.users;
CREATE TRIGGER users_tombstone_delete_song_part_fixes
  AFTER UPDATE OF deleted_at ON public.users
  FOR EACH ROW
  WHEN (NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.delete_song_part_fixes_for_tombstoned_user();

-- Backstop b: a song the retention sweep blanked keeps no fixes.
CREATE OR REPLACE FUNCTION public.delete_song_part_fixes_for_purged_job()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.song_part_fixes WHERE job_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_song_part_fixes_for_purged_job() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_song_part_fixes_for_purged_job() FROM anon, authenticated;

DROP TRIGGER IF EXISTS jobs_purge_delete_song_part_fixes ON public.jobs;
CREATE TRIGGER jobs_purge_delete_song_part_fixes
  AFTER UPDATE OF client_ip_hash ON public.jobs
  FOR EACH ROW
  WHEN (NEW.client_ip_hash = 'purged')
  EXECUTE FUNCTION public.delete_song_part_fixes_for_purged_job();
