-- 054_v3_practice_events_play_reach.sql — count plays shorter than a minute (30B, 2026-12-23).
-- Jon (2026-12-23 21:51Z): "YES - Count shorter plays, so we can see whether people stop at 10
-- seconds or 50." His line JON NEXT-4 lets 30B apply this file: staging first, then production,
-- after both reviews pass.
--
-- WHAT THIS CHANGES: one CHECK on public.practice_events (migration 046). The list of event names
--   gets an eighth name, play_reach. No row, column, index, grant or policy changes. The old CHECK
--   is replaced by a wider one in the same statement, so no moment passes without a CHECK and every
--   existing row still fits. Nothing is deleted.
--
-- THE EVENT: one row per step a song reached (1, 10, 20, 30, 45, 60 seconds of audio really
--   played), at most once per step per opened song. prop = 'demo' or 'own' plus the step, e.g.
--   'own10' (apps/web/src/lib/practice-allowlist.ts). As with every practice event: no job, song,
--   link or file name.
--
-- READ IT (plays per step; leave out our own accounts with the NOT IN list):
--   SELECT substring(prop FROM '[0-9]+$')::int AS seconds, count(*) AS plays,
--          count(DISTINCT coalesce(user_id::text, anon_hash)) AS people
--     FROM public.practice_events
--    WHERE name = 'play_reach' AND created_at >= now() - interval '30 days'
--      AND (user_id IS NULL OR user_id NOT IN (/* our accounts */))
--    GROUP BY 1 ORDER BY 1;
--
-- DEPLOY ORDER: apply this BEFORE the web that sends play_reach. Without it the whole batch that
--   carries a play_reach is refused (23514) and its other events are lost with it.
--
-- LOCKS: an ALTER TABLE lock for a moment on a small table (under 1,000 rows on 2026-12-23). After
--   5 s of waiting it gives up and changes nothing: run it again. Run it in ONE transaction.
-- Idempotent: a second run finds the name and does nothing.
-- Down: migrations/down/054_v3_practice_events_play_reach_down.sql (by hand only).

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.practice_events'::regclass AND conname = 'practice_events_name_check'
      AND pg_get_constraintdef(oid) LIKE '%''play_reach''%'
  ) THEN
    ALTER TABLE public.practice_events
      DROP CONSTRAINT IF EXISTS practice_events_name_check,
      ADD CONSTRAINT practice_events_name_check CHECK (name IN (
        'play_start', 'play_minutes', 'play_reach', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add'
      ));
  END IF;
END $$;
