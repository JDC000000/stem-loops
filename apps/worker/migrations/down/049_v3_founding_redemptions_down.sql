-- 049_v3_founding_redemptions_down.sql — remove the founding-sales count (29B). Run by hand only;
-- the runner never applies down files.
-- WARNING: discards the recorded founding sales; re-applying 049 brings the table back EMPTY, so
-- /pricing would show 100 left again. The Stripe coupon's max_redemptions still stops the 101st.
-- The web needs no deploy first: with the table gone the count read fails (42P01) and the offer
-- is closed; the webhook alerts and answers 200.
-- The runner never removes a _migrations row, so this file deletes 049's ledger row itself
-- (the 046 / 048 pattern); without it a re-apply of 049 would be skipped.

DROP TABLE IF EXISTS public.founding_redemptions;
DELETE FROM public._migrations WHERE filename = '049_v3_founding_redemptions.sql';
