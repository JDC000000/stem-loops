"""A free UPLOAD that fails for OUR reasons gives the monthly song back, exactly once (#643).

Jon, 2026-12-08: yes, give it back. Since #643 POST /api/jobs records a job_allowance_debits row
(lib/billing/rate-limit.ts recordAllowanceDebit) for every upload funded by the Free monthly
allowance, in the jobs-INSERT transaction, exactly as it does for a link job (QA-64). The worker
side is unchanged: restore_job_allowance() (migration 042) keys on the job id, not on
input_kind, so every existing give-back path (pipeline._fail / consumer.mark_failed / the
reaper / the #699 retry sweep) now covers uploads. This suite plays the web's part with the same
INSERT and pins, for upload jobs:

  1. SEPARATION_FAILED / UPLOAD_FAILED / INTERNAL_ERROR give the unit back, with the sentence;
  2. user-fault codes do not, and a later our-fault attempt cannot turn one into a restore;
  3. exactly once across repeated failure paths and the reaper's #699 sweep;
  4. the #699 sweep restores an upload whose fail-path restore never ran;
  5. a credit-funded upload (no debit row) gets its credit back from REFUND_SQL and the
     allowance is untouched -- the two give-backs never both apply to one job.
  6. F-7 (Jon, 2026-12-11): a Pro / Studio upload records the same debit row a paid link job does
     (bumpJobsUsed, then recordAllowanceDebit), so the same restore gives the plan's monthly song
     back once, only for our-fault codes, and only within the period it was counted in.

Local throwaway DB only (INSERTs into auth.users). Runs in CI; never against a shared DB.
"""

from __future__ import annotations

import asyncio
import os
import uuid

import psycopg
import pytest

from worker import consumer, job_failure, pipeline, reaper
from worker.job_failure import ALLOWANCE_RETURNED_SENTENCE, OUR_FAULT_CODES

DB = os.environ.get("DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")
if DB and not any(h in DB for h in ("127.0.0.1", "localhost")):
    pytestmark = pytest.mark.skip(reason="INSERTs into auth.users; local throwaway DB only")

EMAIL_PREFIX = "test-upload-allowance-"
IP = "test-upload-allowance-ip"
MSG = "Something went wrong on our end separating this song. Try again later."
# The codes an UPLOAD can fail with that are ours (FETCH_PROXY_FAILED is link-only).
UPLOAD_OUR_FAULT = ["SEPARATION_FAILED", "UPLOAD_FAILED", "INTERNAL_ERROR"]
UPLOAD_USER_FAULT = ["EXTRACTION_FAILED", "UPLOAD_TOO_LONG", "DOWNLOAD_INVALID_URL"]


def _cleanup(c) -> None:
    c.rollback()
    like = f"(SELECT id FROM public.users WHERE email LIKE '{EMAIL_PREFIX}%')"
    c.execute(f"DELETE FROM public.credit_adjustments WHERE user_id IN {like}")
    c.execute(f"DELETE FROM public.credit_consumption WHERE user_id IN {like}")
    c.execute(f"DELETE FROM public.credit_purchases WHERE user_id IN {like}")
    c.execute("DELETE FROM public.jobs WHERE client_ip_hash = %s", (IP,))
    c.execute(f"DELETE FROM auth.users WHERE email LIKE '{EMAIL_PREFIX}%'")
    c.commit()


@pytest.fixture
def conn(monkeypatch):
    for mod in (consumer, reaper, pipeline):
        monkeypatch.setattr(mod, "DATABASE_URL", DB)
    monkeypatch.setattr(consumer, "_restart_process", lambda: None)
    with psycopg.connect(DB) as c:  # type: ignore[arg-type]
        _cleanup(c)
        yield c
        _cleanup(c)


def _user(c, *, jobs_used: int = 0, plan: str = "free") -> uuid.UUID:
    uid = uuid.uuid4()
    c.execute(
        "INSERT INTO auth.users (id, email) VALUES (%s, %s)",
        (uid, f"{EMAIL_PREFIX}{uid.hex[:8]}@example.test"),
    )
    c.execute(
        "INSERT INTO public.entitlements (user_id, plan_code, period_start, period_end, jobs_used)"
        " VALUES (%s, %s, date_trunc('month', now()),"
        "         date_trunc('month', now()) + interval '1 month', %s)"
        " ON CONFLICT (user_id) DO UPDATE SET plan_code = EXCLUDED.plan_code,"
        "   period_start = EXCLUDED.period_start,"
        "   period_end = EXCLUDED.period_end, jobs_used = EXCLUDED.jobs_used",
        (uid, plan, jobs_used),
    )
    c.commit()
    return uid


def _upload_job(
    c, uid: uuid.UUID, *, status: str = "separating", credit: bool = False
) -> uuid.UUID:
    """What POST /api/jobs does for a signed-in upload: insert, then spend ONE thing (one tx).
    Free allowance: bump jobs_used and record the debit (#643). Credit: one consumption row."""
    jid = uuid.uuid4()
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, upload_r2_key, status, user_id, loop_length_bars,"
        " requested_stems, client_ip_hash)"
        " VALUES (%s, 'upload', %s, %s, %s, 4, ARRAY['drums'], %s)",
        (jid, f"{jid}/_input.mp3", status, uid, IP),
    )
    if credit:
        c.execute(
            "INSERT INTO public.credit_purchases (user_id, provider, provider_charge_id, pack_code,"
            " credits_granted, amount_cad_cents) VALUES (%s, 'stripe', %s, 'credits_20', 20, 1000)",
            (uid, f"ch_{jid.hex}"),
        )
        c.execute(
            "INSERT INTO public.credit_consumption (user_id, job_id) VALUES (%s, %s)", (uid, jid)
        )
    else:
        c.execute(
            "UPDATE public.entitlements SET jobs_used = jobs_used + 1 WHERE user_id = %s", (uid,)
        )
        # The same statement as lib/billing/rate-limit.ts recordAllowanceDebit().
        c.execute(
            "INSERT INTO public.job_allowance_debits"
            " (job_id, user_id, allowance_period_start, trial_song)"
            " VALUES (%s, %s, (SELECT period_start FROM public.entitlements WHERE user_id = %s),"
            "         %s)"
            " ON CONFLICT (job_id) DO NOTHING",
            (jid, uid, uid, False),
        )
    c.commit()
    return jid


def _used(c, uid) -> int:
    c.commit()
    return c.execute(
        "SELECT jobs_used FROM public.entitlements WHERE user_id = %s", (uid,)
    ).fetchone()[0]


def _job(c, jid) -> tuple:
    c.commit()
    return c.execute(
        "SELECT status, error_code, error_message_user FROM jobs WHERE id = %s", (jid,)
    ).fetchone()


def _debit(c, jid) -> tuple | None:
    c.commit()
    return c.execute(
        "SELECT restored_at IS NOT NULL, allowance_restored, trial_restored"
        " FROM public.job_allowance_debits WHERE job_id = %s",
        (jid,),
    ).fetchone()


def _refunds(c, jid) -> int:
    c.commit()
    return c.execute(
        "SELECT count(*) FROM public.credit_adjustments WHERE provider_event_id = %s", (str(jid),)
    ).fetchone()[0]


def _fail(jid, code: str, msg: str = MSG) -> None:
    asyncio.run(pipeline._fail(str(jid), code, msg))


def test_upload_codes_classified_as_the_worker_does():
    for code in UPLOAD_OUR_FAULT:
        assert code in OUR_FAULT_CODES, code
    for code in UPLOAD_USER_FAULT:
        assert code not in OUR_FAULT_CODES, code


@pytest.mark.parametrize("code", UPLOAD_OUR_FAULT)
def test_our_fault_upload_failure_gives_the_monthly_song_back(conn, code):
    uid = _user(conn, jobs_used=2)
    jid = _upload_job(conn, uid)
    assert _used(conn, uid) == 3
    _fail(jid, code)
    assert _used(conn, uid) == 2, f"{code}: the monthly song this upload used was not given back"
    assert _job(conn, jid) == ("failed", code, f"{MSG} {ALLOWANCE_RETURNED_SENTENCE}")
    assert _debit(conn, jid) == (True, True, False)


@pytest.mark.parametrize("code", UPLOAD_USER_FAULT)
def test_user_fault_upload_failure_is_not_given_back(conn, code):
    uid = _user(conn)
    jid = _upload_job(conn, uid)
    _fail(jid, code, "That file could not be read.")
    assert _used(conn, uid) == 1
    assert _job(conn, jid) == ("failed", code, "That file could not be read.")
    assert _debit(conn, jid) == (False, None, None)
    # A later our-fault attempt on the same job cannot turn it into a restore (first failure wins).
    _fail(jid, "INTERNAL_ERROR")
    asyncio.run(reaper.reap_stale_jobs())
    assert _used(conn, uid) == 1
    assert _debit(conn, jid) == (False, None, None)


def test_upload_restore_is_exactly_once_across_every_path(conn):
    uid = _user(conn, jobs_used=3)
    jid = _upload_job(conn, uid)
    _fail(jid, "SEPARATION_FAILED")
    asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
    _fail(jid, "UPLOAD_FAILED")
    asyncio.run(reaper.reap_stale_jobs())
    assert _used(conn, uid) == 3, "given back once: 3 + 1 spent - 1 restored"
    msg = _job(conn, jid)[2]
    assert msg.count(ALLOWANCE_RETURNED_SENTENCE) == 1


def test_consumer_mark_failed_restores_an_upload(conn):
    uid = _user(conn)
    jid = _upload_job(conn, uid)
    asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
    assert _used(conn, uid) == 0
    assert _debit(conn, jid) == (True, True, False)


def test_699_sweep_restores_an_upload_whose_fail_path_restore_never_ran(conn):
    uid = _user(conn, jobs_used=1)
    jid = _upload_job(conn, uid)
    # Failed without the restore (as if it errored in both fail_job transactions).
    conn.execute(
        "UPDATE jobs SET status = 'failed', error_code = 'SEPARATION_FAILED',"
        " error_message_user = %s WHERE id = %s",
        (MSG, jid),
    )
    conn.commit()
    assert _used(conn, uid) == 2
    candidates, restored = asyncio.run(_sweep())
    assert candidates >= 1 and restored >= 1
    assert _used(conn, uid) == 1
    assert _debit(conn, jid) == (True, True, False)
    # A second sweep finds nothing owed for it.
    asyncio.run(_sweep())
    assert _used(conn, uid) == 1


async def _sweep() -> tuple[int, int]:
    async with await psycopg.AsyncConnection.connect(DB) as aconn:  # type: ignore[arg-type]
        return await reaper._retry_failed_restores(aconn)


def test_credit_funded_upload_refunds_the_credit_and_leaves_the_allowance(conn):
    uid = _user(conn, jobs_used=2)
    jid = _upload_job(conn, uid, credit=True)
    assert _debit(conn, jid) is None
    _fail(jid, "SEPARATION_FAILED")
    assert _used(conn, uid) == 2, "a credit-funded upload spent no allowance unit; none comes back"
    assert _refunds(conn, jid) == 1
    assert ALLOWANCE_RETURNED_SENTENCE not in (_job(conn, jid)[2] or "")

    # job_failure's own helper agrees: nothing owed from the allowance for this job.
    async def _restore() -> str | None:
        async with await psycopg.AsyncConnection.connect(DB) as aconn:  # type: ignore[arg-type]
            r = await job_failure.restore_allowance_if_owed(aconn, str(jid))
            await aconn.commit()
            return r

    assert asyncio.run(_restore()) is None


# ── F-7 (Jon, 2026-12-11; #882 residue): Pro / Studio uploads ────────────────────────────────

# The same statement as lib/billing/rate-limit.ts bumpJobsUsed() (the paid, uncapped bump).
_BUMP_JOBS_USED_SQL = (
    "INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used)"
    " VALUES (%s::uuid, 'free', date_trunc('month', now()),"
    "         date_trunc('month', now()) + interval '1 month', 1)"
    " ON CONFLICT (user_id) DO UPDATE SET"
    "   jobs_used = CASE WHEN entitlements.period_end <= now() THEN 1"
    "                    ELSE entitlements.jobs_used + 1 END"
)


def _paid_upload_job(c, uid: uuid.UUID, *, status: str = "separating") -> uuid.UUID:
    """What POST /api/jobs now does for a Pro / Studio upload, in ONE tx: insert, bumpJobsUsed,
    then recordAllowanceDebit (F-7) -- the same two calls a paid link job makes."""
    jid = uuid.uuid4()
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, upload_r2_key, status, user_id, loop_length_bars,"
        " requested_stems, client_ip_hash)"
        " VALUES (%s, 'upload', %s, %s, %s, 4, ARRAY['drums'], %s)",
        (jid, f"{jid}/_input.mp3", status, uid, IP),
    )
    c.execute(_BUMP_JOBS_USED_SQL, (uid,))
    c.execute(
        "INSERT INTO public.job_allowance_debits"
        " (job_id, user_id, allowance_period_start, trial_song)"
        " VALUES (%s, %s, (SELECT period_start FROM public.entitlements WHERE user_id = %s),"
        "         %s)"
        " ON CONFLICT (job_id) DO NOTHING",
        (jid, uid, uid, False),
    )
    c.commit()
    return jid


@pytest.mark.parametrize("plan", ["pro", "studio"])
@pytest.mark.parametrize("code", UPLOAD_OUR_FAULT)
def test_f7_paid_upload_our_fault_gives_the_plan_song_back(conn, plan, code):
    uid = _user(conn, jobs_used=10, plan=plan)
    jid = _paid_upload_job(conn, uid)
    assert _used(conn, uid) == 11
    _fail(jid, code)
    assert _used(conn, uid) == 10, f"{plan}/{code}: the plan's monthly song was not given back"
    assert _job(conn, jid) == ("failed", code, f"{MSG} {ALLOWANCE_RETURNED_SENTENCE}")
    assert _debit(conn, jid) == (True, True, False)
    assert _refunds(conn, jid) == 0, "a subscriber spent no credit; no credit comes back"


@pytest.mark.parametrize("plan", ["pro", "studio"])
@pytest.mark.parametrize("code", UPLOAD_USER_FAULT)
def test_f7_paid_upload_user_fault_is_not_given_back(conn, plan, code):
    uid = _user(conn, jobs_used=4, plan=plan)
    jid = _paid_upload_job(conn, uid)
    _fail(jid, code, "That file could not be read.")
    _fail(jid, "INTERNAL_ERROR")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 5
    assert _job(conn, jid) == ("failed", code, "That file could not be read.")
    assert _debit(conn, jid) == (False, None, None)


@pytest.mark.parametrize("plan", ["pro", "studio"])
def test_f7_paid_upload_restore_is_exactly_once_across_every_path(conn, plan):
    uid = _user(conn, jobs_used=7, plan=plan)
    jid = _paid_upload_job(conn, uid)
    _fail(jid, "SEPARATION_FAILED")
    asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
    _fail(jid, "UPLOAD_FAILED")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 7, "given back once: 7 + 1 spent - 1 restored"
    assert _job(conn, jid)[2].count(ALLOWANCE_RETURNED_SENTENCE) == 1


def test_f7_699_sweep_restores_a_paid_upload_whose_fail_path_restore_never_ran(conn):
    uid = _user(conn, jobs_used=0, plan="pro")
    jid = _paid_upload_job(conn, uid)
    conn.execute(
        "UPDATE jobs SET status = 'failed', error_code = 'UPLOAD_FAILED',"
        " error_message_user = %s WHERE id = %s",
        (MSG, jid),
    )
    conn.commit()
    assert _used(conn, uid) == 1
    candidates, restored = asyncio.run(_sweep())
    assert candidates >= 1 and restored >= 1
    assert _used(conn, uid) == 0
    assert _debit(conn, jid) == (True, True, False)
    asyncio.run(_sweep())
    assert _used(conn, uid) == 0, "never below zero, never twice"


def test_f7_paid_upload_after_the_period_moved_claims_and_gives_nothing(conn):
    """A renewal (or the month) moved the subscriber's period after the unit was counted: the
    unit belonged to a period that is over, so nothing comes back and no sentence is added."""
    uid = _user(conn, jobs_used=3, plan="studio")
    jid = _paid_upload_job(conn, uid)
    conn.execute(
        "UPDATE public.entitlements SET period_start = period_start + interval '1 day',"
        " jobs_used = 0 WHERE user_id = %s",
        (uid,),
    )
    conn.commit()
    _fail(jid, "SEPARATION_FAILED")
    assert _used(conn, uid) == 0
    assert _debit(conn, jid) == (True, False, False)
    assert ALLOWANCE_RETURNED_SENTENCE not in (_job(conn, jid)[2] or "")
