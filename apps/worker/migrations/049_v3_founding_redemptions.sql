-- 049_v3_founding_redemptions.sql — count founding-member sales (lane 29B; Jon approved the
-- founding offer 2026-12-18: "C$39 for your first year of Pro (save 35%), first 100 members").
--
-- WHAT THIS ADDS
--   public.founding_redemptions — one row per subscription bought at the founding price:
--     id                        bigserial primary key
--     created_at                timestamptz NOT NULL DEFAULT now()
--     user_id                   uuid NULL REFERENCES public.users(id) ON DELETE SET NULL
--                               the buyer. NULL when the users row was missing at write time, or
--                               after the account is deleted: the sale stays counted, anonymous.
--     provider                  text NOT NULL ('stripe')
--     provider_subscription_id  text NOT NULL (sub_...)
--     coupon_id                 text NOT NULL (the STRIPE_COUPON_FOUNDING id that was applied)
--     UNIQUE (provider, provider_subscription_id): Stripe redelivers webhooks; the second insert is
--     a no-op (ON CONFLICT DO NOTHING), so one subscription is counted once.
--   Index founding_redemptions_user_id_idx (user_id) for "one founding offer per account" and the
--   FK's ON DELETE SET NULL.
--
-- WRITERS: only POST /api/billing/webhook (checkout.session.completed for our annual Pro checkout
--   when metadata.founding_coupon_id is set AND Stripe applied that coupon). READERS: /pricing
--   (count(*) for "n of 100 left") and POST /api/billing/checkout (count, and the per-user check),
--   both as stemloops_app through lib/db.ts. Nothing in the worker reads or writes it.
--   The hard stop at 100 is the Stripe coupon's max_redemptions; this table is our count.
--
-- RLS: backend-only (the 041 / 042 / 043 / 044 / 046 pattern), NO client policy. The only policies
--   are stemloops_app_all (the server role) and cowork_ro_read (A3, only where that role exists).
--   anon / authenticated get nothing (Supabase grants them ALL on new public tables by default, so
--   the REVOKE is load-bearing). No auth.uid() policy, so no M-3 stub is needed.
--   stemloops_app keeps exactly SELECT, INSERT (append-only: UPDATE, DELETE from 011's default
--   privileges are REVOKEd, the 017 pattern).
--
-- DEPLOY ORDER: either order is safe (the web tolerates the table not existing yet).
--   * web before 049: the count read fails (42P01) -> the founding offer is CLOSED: no banner on
--     /pricing, a founding checkout answers 409 FOUNDING_OFFER_CLOSED. The webhook's insert gets
--     42P01 -> Sentry alert, 200 (no founding sale can happen while the offer is closed).
--   * 049 before web: nothing reads or writes the table.
--   M-SA condition 5: the PR merges only AFTER Jon has applied this file to staging and prod.
--
-- APPLYING IT to staging or production is Jon's (migration on a deployed database):
--   `make migrate` with that DATABASE_URL, or paste this file into the SQL editor and then
--       INSERT INTO public._migrations(filename) VALUES ('049_v3_founding_redemptions.sql');
--   Verify afterwards:
--       SELECT to_regclass('public.founding_redemptions');                                   -- not null
--       SELECT relrowsecurity FROM pg_class WHERE oid = 'public.founding_redemptions'::regclass; -- t
--       SELECT has_table_privilege('anon', 'public.founding_redemptions', 'SELECT');          -- f
--       SELECT has_table_privilege('stemloops_app', 'public.founding_redemptions', 'INSERT'); -- t
--       SELECT has_table_privilege('stemloops_app', 'public.founding_redemptions', 'UPDATE'); -- f
--       SELECT has_table_privilege('stemloops_app', 'public.founding_redemptions', 'DELETE'); -- f
--       SELECT count(*) FROM public.founding_redemptions;                                    -- 0
--
-- Idempotent: IF NOT EXISTS / guarded DO blocks. No DROP of any kind.
-- Down: migrations/down/049_v3_founding_redemptions_down.sql (by hand only).
--
-- rls-backend-only: founding_redemptions

CREATE TABLE IF NOT EXISTS public.founding_redemptions (
  id                        bigserial   PRIMARY KEY,
  created_at                timestamptz NOT NULL DEFAULT now(),
  user_id                   uuid        NULL REFERENCES public.users(id) ON DELETE SET NULL,
  provider                  text        NOT NULL,
  provider_subscription_id  text        NOT NULL,
  coupon_id                 text        NOT NULL,
  CONSTRAINT founding_redemptions_provider_sub_key UNIQUE (provider, provider_subscription_id)
);

CREATE INDEX IF NOT EXISTS founding_redemptions_user_id_idx
  ON public.founding_redemptions (user_id) WHERE user_id IS NOT NULL;

ALTER TABLE public.founding_redemptions ENABLE ROW LEVEL SECURITY;

-- The server role's policy (rule c). Created only when missing: no DROP.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'founding_redemptions' AND policyname = 'stemloops_app_all'
  ) THEN
    CREATE POLICY stemloops_app_all ON public.founding_redemptions
      FOR ALL TO stemloops_app USING (true) WITH CHECK (true);
  END IF;
END $$;

GRANT SELECT, INSERT ON public.founding_redemptions TO stemloops_app;
-- Append-only for the app (the 017 pattern): 011's default privileges grant stemloops_app
-- SELECT, INSERT, UPDATE, DELETE on every new public table, and a GRANT does not take those
-- away. The webhook only inserts (ON CONFLICT DO NOTHING needs no UPDATE) and the web only
-- counts, so a sale, once counted, cannot be edited or erased by the app role. ON DELETE SET
-- NULL still works: the FK action runs as the table owner.
REVOKE UPDATE, DELETE ON public.founding_redemptions FROM stemloops_app;
GRANT USAGE ON SEQUENCE public.founding_redemptions_id_seq TO stemloops_app;
REVOKE ALL ON public.founding_redemptions FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.founding_redemptions_id_seq FROM anon, authenticated;

-- cowork_ro read path (§A3 pattern). No-op where cowork_ro does not exist.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cowork_ro') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'founding_redemptions' AND policyname = 'cowork_ro_read'
    ) THEN
      CREATE POLICY cowork_ro_read ON public.founding_redemptions FOR SELECT TO cowork_ro USING (true);
    END IF;
  END IF;
END $$;

COMMENT ON TABLE public.founding_redemptions IS
  'Founding-member sales (29B): one row per subscription bought with the founding coupon. Written only by the billing webhook. See migration 049 header.';
