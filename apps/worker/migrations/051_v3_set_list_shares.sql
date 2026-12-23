-- 051_v3_set_list_shares.sql — share links for set lists (Jon 30B-BAND, 2026-12-22).
--
-- WHAT THIS ADDS (one migration for both steps of set sharing)
--   1. public.set_list_shares (step 1, the link): one row per link ever made for a set list.
--        token        the only credential of the public page /s/<token>: 24 random bytes (192
--                     bits, crypto.randomBytes in the web) as 32 base64url characters. The
--                     CHECK refuses any other shape. UNIQUE across all rows, revoked ones
--                     included, so a dead link can never come back to life for another set.
--        revoked_at   set when the owner turns the link off. A revoked row is never revived:
--                     sharing again inserts a new row with a new token.
--      At most ONE live link per set (partial unique index on set_list_id WHERE revoked_at
--      IS NULL). FK ON DELETE CASCADE: deleting the list kills its links.
--
--   2. public.set_list_share_members (step 2, "join and copy"; NOTHING READS OR WRITES IT YET):
--        share_id            the link the bandmate joined through (CASCADE).
--        user_id             the bandmate (CASCADE).
--        copied_set_list_id  the bandmate's own copy; SET NULL when they delete that copy.
--        UNIQUE (share_id, user_id): a person joins a link once.
--      The limits the table does not hold are step 2's join transaction's job: it locks the
--      OWNER's set_lists row (FOR UPDATE), then counts DISTINCT members over ALL of that set's
--      shares, revoked ones too. So a new link neither lets someone join twice nor resets the
--      limit of 6 members per set.
--
--   2b. public.set_list_songs.shared_job_id (step 2, unused until then): on an item copied from a
--      shared set, the OWNER's job whose chords it may show. NULLABLE, ON DELETE SET NULL: when
--      the owner's song goes, so do its chords in the copy. It never gives access to audio, and
--      it is not job_id on purpose: every existing read of job_id stays "the list owner's own
--      song". A copy does not depend on the member row, so it outlives the link and the set.
--
--   3. Backstop: AFTER UPDATE OF deleted_at ON public.users deletes the tombstoned account's
--      member rows (the 044 pattern, same reasons: DELETE /api/users/me stamps deleted_at
--      before the Supabase Admin delete that would cascade). The account's OWN lists, and so
--      its share links and their members, already go through 044's trigger + the FK cascade.
--      A separate function, so 044's is not redefined here. SECURITY DEFINER with a pinned
--      search_path; it can only delete rows of the user being tombstoned (NEW.id).
--
-- RLS: backend-only (the 044 pattern). The web connects as stemloops_app, whose policy admits
--   every row; the owner routes enforce ownership from getUser(), and the public routes reach
--   a row only by a live token (lib/set-share-server.ts). anon / authenticated get nothing
--   (Supabase grants them ALL on new public tables by default, so the REVOKE is load-bearing).
--   No auth.* reference, so no M-3 stub is needed.
--
-- DEPLOY ORDER: apply 051 -> merge -> web deploys. Web before 051 would 500 the share routes
--   and /s/<token> only; the rest of the set-list pages do not read these tables.
--
-- APPLYING IT to staging or production needs Jon (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('051_v3_set_list_shares.sql');
--   Verify afterwards:
--       SELECT to_regclass('public.set_list_shares'), to_regclass('public.set_list_share_members'); -- not null
--       SELECT relname, relrowsecurity FROM pg_class
--        WHERE oid IN ('public.set_list_shares'::regclass, 'public.set_list_share_members'::regclass); -- t, t
--       SELECT has_table_privilege('anon', 'public.set_list_shares', 'SELECT'),
--              has_table_privilege('authenticated', 'public.set_list_shares', 'SELECT');               -- f, f
--       SELECT indexname FROM pg_indexes WHERE indexname = 'set_list_shares_one_live';                 -- 1 row
--       SELECT tgname FROM pg_trigger WHERE tgname = 'users_tombstone_delete_share_members';           -- 1 row
--
-- Idempotent: IF NOT EXISTS / DROP ... IF EXISTS / CREATE OR REPLACE / guarded DO block.
-- Down: migrations/down/051_v3_set_list_shares_down.sql.
-- Number: 049 is reserved by an open PR; 050 is applied.
--
-- rls-backend-only: set_list_shares, set_list_share_members

CREATE TABLE IF NOT EXISTS public.set_list_shares (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  set_list_id uuid        NOT NULL REFERENCES public.set_lists(id) ON DELETE CASCADE,
  token       text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz NULL,
  CONSTRAINT set_list_shares_token_key UNIQUE (token),
  CONSTRAINT set_list_shares_token_shape CHECK (token ~ '^[A-Za-z0-9_-]{32}$')
);

-- At most one live link per set.
CREATE UNIQUE INDEX IF NOT EXISTS set_list_shares_one_live
  ON public.set_list_shares (set_list_id) WHERE revoked_at IS NULL;
-- The FK side of the cascade from set_lists (revoked rows included).
CREATE INDEX IF NOT EXISTS set_list_shares_set_list_idx ON public.set_list_shares (set_list_id);

CREATE TABLE IF NOT EXISTS public.set_list_share_members (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  share_id           uuid        NOT NULL REFERENCES public.set_list_shares(id) ON DELETE CASCADE,
  user_id            uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  copied_set_list_id uuid        NULL REFERENCES public.set_lists(id) ON DELETE SET NULL,
  joined_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT set_list_share_members_once UNIQUE (share_id, user_id)
);

-- FK sides: the account delete and the copied list's delete must find rows fast.
CREATE INDEX IF NOT EXISTS set_list_share_members_user_idx ON public.set_list_share_members (user_id);
CREATE INDEX IF NOT EXISTS set_list_share_members_copy_idx
  ON public.set_list_share_members (copied_set_list_id) WHERE copied_set_list_id IS NOT NULL;

ALTER TABLE public.set_list_songs
  ADD COLUMN IF NOT EXISTS shared_job_id uuid NULL REFERENCES public.jobs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS set_list_songs_shared_job_idx
  ON public.set_list_songs (shared_job_id) WHERE shared_job_id IS NOT NULL;

ALTER TABLE public.set_list_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.set_list_share_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stemloops_app_all ON public.set_list_shares;
CREATE POLICY stemloops_app_all ON public.set_list_shares
  FOR ALL TO stemloops_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS stemloops_app_all ON public.set_list_share_members;
CREATE POLICY stemloops_app_all ON public.set_list_share_members
  FOR ALL TO stemloops_app USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.set_list_shares TO stemloops_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.set_list_share_members TO stemloops_app;
REVOKE ALL ON public.set_list_shares FROM anon, authenticated;
REVOKE ALL ON public.set_list_share_members FROM anon, authenticated;

-- cowork_ro read path (§A3 pattern). No-op where cowork_ro does not exist.
DO $$
DECLARE
  t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cowork_ro') THEN
    FOREACH t IN ARRAY ARRAY['set_list_shares', 'set_list_share_members'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = t AND policyname = 'cowork_ro_read'
      ) THEN
        EXECUTE format('CREATE POLICY cowork_ro_read ON public.%I FOR SELECT TO cowork_ro USING (true)', t);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMENT ON COLUMN public.set_list_songs.shared_job_id IS
  'Item copied from a shared set: the owner''s job whose chords it may show, never its audio. See migration 051 header.';
COMMENT ON TABLE public.set_list_shares IS
  'Share links of a set list; token is the credential of /s/<token>, live while revoked_at IS NULL. See migration 051 header.';
COMMENT ON TABLE public.set_list_share_members IS
  'Who joined a share link and their own copy of the set (step 2, unused until then). See migration 051 header.';

-- Backstop: a tombstoned account keeps no memberships.
CREATE OR REPLACE FUNCTION public.delete_share_members_for_tombstoned_user()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.set_list_share_members WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_share_members_for_tombstoned_user() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_share_members_for_tombstoned_user() FROM anon, authenticated;

DROP TRIGGER IF EXISTS users_tombstone_delete_share_members ON public.users;
CREATE TRIGGER users_tombstone_delete_share_members
  AFTER UPDATE OF deleted_at ON public.users
  FOR EACH ROW
  WHEN (NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.delete_share_members_for_tombstoned_user();
