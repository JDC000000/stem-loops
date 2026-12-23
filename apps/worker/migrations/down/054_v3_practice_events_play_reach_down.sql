-- 054_v3_practice_events_play_reach_down.sql — back to the 7 event names of 046. Run by hand only.
-- WARNING: deletes every play_reach row; re-applying 054 does not recover them.
-- Deploy the web without play_reach FIRST: with the narrow CHECK back, a batch that carries one is refused.
-- The runner never removes a _migrations row, so this file deletes 054's ledger row itself; without
-- it a re-apply of 054 would be skipped. Run it in ONE transaction (psql needs -1).

SET LOCAL lock_timeout = '5s';

LOCK TABLE public.practice_events IN ACCESS EXCLUSIVE MODE; -- no play_reach row can arrive between the two steps

DELETE FROM public.practice_events WHERE name = 'play_reach';
ALTER TABLE public.practice_events
  DROP CONSTRAINT IF EXISTS practice_events_name_check,
  ADD CONSTRAINT practice_events_name_check CHECK (name IN (
    'play_start', 'play_minutes', 'loop_set', 'speed_change', 'part_mute', 'chords_view', 'set_list_add'
  ));
DELETE FROM public._migrations WHERE filename = '054_v3_practice_events_play_reach.sql';
