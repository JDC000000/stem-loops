-- 046_v3_practice_events_down.sql — remove the practice events table (PR #605). Run by hand only;
-- the runner never applies down files.
-- WARNING: discards every stored practice event; re-applying 046 does not recover them.
-- The web needs no deploy first: with the table gone, POST /api/events treats 42P01 as
-- "not stored" and still answers 204.
-- The runner never removes a _migrations row, so this file deletes 046's ledger row itself
-- (the 008 / 009 / 011 pattern); without it a re-apply of 046 would be skipped.

DROP TABLE IF EXISTS public.practice_events;
DELETE FROM public._migrations WHERE filename = '046_v3_practice_events.sql';
