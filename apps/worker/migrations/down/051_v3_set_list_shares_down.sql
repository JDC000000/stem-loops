-- 051_v3_set_list_shares_down.sql — drop set list share links. Run by hand only.
-- WARNING: every share link stops working for good and every membership is lost; re-applying
-- 051 does not recover them. Copied items lose the owner's chords (shared_job_id). Set lists,
-- their items and songs are otherwise untouched.
-- Deploy the web without the share routes FIRST: with the tables gone they answer 500.
-- The runner never removes a _migrations row, so this file deletes 051's ledger row itself
-- (the 044 pattern); without it a re-apply of 051 would be skipped.

DROP TRIGGER IF EXISTS users_tombstone_delete_share_members ON public.users;
DROP FUNCTION IF EXISTS public.delete_share_members_for_tombstoned_user();
ALTER TABLE public.set_list_songs DROP COLUMN IF EXISTS shared_job_id;
DROP TABLE IF EXISTS public.set_list_share_members;
DROP TABLE IF EXISTS public.set_list_shares;
DELETE FROM public._migrations WHERE filename = '051_v3_set_list_shares.sql';
