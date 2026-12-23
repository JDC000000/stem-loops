-- 053_v3_song_part_fixes_down.sql — drop the saved part names (one-tap fix). Run by hand only.
-- WARNING: discards every part name saved to an account; re-applying 053 does not recover them.
-- Safe for the web in either order: it treats "relation does not exist" (42P01) as "not migrated
-- yet" and keeps part names on the device.
-- The runner never removes a _migrations row, so this file deletes 053's ledger row itself
-- (the 043 / 044 pattern); without it a re-apply of 053 would be skipped.
-- LOCKS: dropping the triggers locks public.jobs and public.users. After 5 s of waiting it gives up
-- and changes nothing: run it again. Run it in ONE transaction (psql needs -1).

SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS jobs_purge_delete_song_part_fixes ON public.jobs;
DROP TRIGGER IF EXISTS users_tombstone_delete_song_part_fixes ON public.users;
DROP FUNCTION IF EXISTS public.delete_song_part_fixes_for_purged_job();
DROP FUNCTION IF EXISTS public.delete_song_part_fixes_for_tombstoned_user();
DROP TABLE IF EXISTS public.song_part_fixes;
DELETE FROM public._migrations WHERE filename = '053_v3_song_part_fixes.sql';
