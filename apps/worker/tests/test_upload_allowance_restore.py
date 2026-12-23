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
     allowance is untouched -- the two give-backs never both apply to one job;
  6. J-5 (Jon, 2026-12-11; all plans, LEDGER-27B row 67): an allowance-funded upload (Free since
     #643, Pro / Studio since #905) is given back in EXACTLY the cases a credit-funded upload is
     refunded, including a non-our-fault failure before separation (no paid call: corrupt /
     unreadable / invalid file), but never UPLOAD_TOO_LONG, never a user-fault failure after
     separation, and never a link job (no widening there).
  7. F-7 (Jon, 2026-12-11, #905): a Pro / Studio upload records the same debit row a paid link job
     does (bumpJobsUsed, then recordAllowanceDebit), so the same restore gives the plan's monthly
     song back once, under the same all-plans rule as 6 (our-fault, or rejected before
     separation), and only within the period it was counted in.

Local throwaway DB only (INSERTs into auth.users). Runs in CI; never against a shared DB.
"""

from __future__ import annotations

import asyncio
import os
import uuid

import psycopg
import pytest

from worker import consumer, job_failure, pipeline, reaper
from worker.errors import ALL_ERROR_CODES
from worker.job_failure import (
    ALLOWANCE_RETURNED_SENTENCE,
    LINK_GIVEBACK_CODES,
    NEVER_REFUNDED_CODES,
    OUR_FAULT_CODES,
)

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
# User-fault codes an upload can be rejected with BEFORE separation (J-5): given back, as a
# credit is. UPLOAD_TOO_LONG is the one exception (NEVER_REFUNDED_CODES, Jon 2026-11-18).
UPLOAD_PRE_SEPARATION_GIVEN_BACK = [
    "UPLOAD_INVALID",
    "UPLOAD_TOO_LARGE",
    "EXTRACTION_FAILED",
    "DOWNLOAD_INVALID_URL",
]
PRED = "r8-prediction-id"  # a paid separation call was made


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
    c,
    uid: uuid.UUID,
    *,
    status: str = "separating",
    credit: bool = False,
    prediction: str | None = None,
) -> uuid.UUID:
    """What POST /api/jobs does for a signed-in upload: insert, then spend ONE thing (one tx).
    Free allowance: bump jobs_used and record the debit (#643). Credit: one consumption row.
    ``prediction`` stands for the worker having made the paid separation call."""
    jid = uuid.uuid4()
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, upload_r2_key, status, user_id, loop_length_bars,"
        " requested_stems, client_ip_hash, replicate_prediction_id)"
        " VALUES (%s, 'upload', %s, %s, %s, 4, ARRAY['drums'], %s, %s)",
        (jid, f"{jid}/_input.mp3", status, uid, IP, prediction),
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
    # After the paid separation call (J-5: before it, every code but UPLOAD_TOO_LONG comes back,
    # see test_pre_separation_*): an input-caused failure keeps the unit, as it keeps a credit.
    uid = _user(conn)
    jid = _upload_job(conn, uid, prediction=PRED)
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


# ------------------------------------------------------------------ J-5: parity with credits
def _link_job(c, uid: uuid.UUID) -> uuid.UUID:
    """A signed-in Free link job, as POST /api/jobs writes it (QA-64): bump + debit row."""
    jid = uuid.uuid4()
    c.execute(
        "INSERT INTO public.jobs (id, youtube_url, status, user_id, loop_length_bars,"
        " requested_stems, client_ip_hash)"
        " VALUES (%s, 'https://youtu.be/dQw4w9WgXcQ', 'downloading', %s, 4, ARRAY['drums'], %s)",
        (jid, uid, IP),
    )
    c.execute("UPDATE public.entitlements SET jobs_used = jobs_used + 1 WHERE user_id = %s", (uid,))
    c.execute(
        "INSERT INTO public.job_allowance_debits"
        " (job_id, user_id, allowance_period_start, trial_song)"
        " VALUES (%s, %s, (SELECT period_start FROM public.entitlements WHERE user_id = %s), false)",
        (jid, uid, uid),
    )
    c.commit()
    return jid


def test_j5_codes_are_disjoint():
    # The allowance rule is "ours, OR (upload, no paid call, not never-refunded)". It equals
    # REFUND_SQL's "(ours OR no paid call) AND not never-refunded" only while no our-fault code
    # is also never-refunded.
    assert not set(OUR_FAULT_CODES) & set(NEVER_REFUNDED_CODES)
    for code in UPLOAD_PRE_SEPARATION_GIVEN_BACK:
        assert code in ALL_ERROR_CODES and code not in OUR_FAULT_CODES, code


@pytest.mark.parametrize("code", UPLOAD_PRE_SEPARATION_GIVEN_BACK)
def test_pre_separation_upload_rejection_gives_the_monthly_song_back(conn, code):
    uid = _user(conn, jobs_used=2)
    jid = _upload_job(conn, uid)
    assert _used(conn, uid) == 3
    _fail(jid, code, "That file could not be read.")
    assert _used(conn, uid) == 2, f"{code}: rejected before separation, the song must come back"
    assert _job(conn, jid) == (
        "failed",
        code,
        f"That file could not be read. {ALLOWANCE_RETURNED_SENTENCE}",
    )
    assert _debit(conn, jid) == (True, True, False)


def test_pre_separation_upload_too_long_is_never_given_back(conn):
    uid = _user(conn)
    jid = _upload_job(conn, uid)
    _fail(jid, "UPLOAD_TOO_LONG", "Too long.")
    asyncio.run(reaper.reap_stale_jobs())
    assert _used(conn, uid) == 1
    assert _job(conn, jid) == ("failed", "UPLOAD_TOO_LONG", "Too long.")
    assert _debit(conn, jid) == (False, None, None)


def test_pending_marker_counts_as_a_paid_call(conn):
    # replicate_client writes 'pending:<ts>' BEFORE the POST: from then on a user-fault failure
    # is after separation started, and is not given back (nor is a credit).
    uid = _user(conn)
    jid = _upload_job(conn, uid, prediction="pending:1765400000")
    _fail(jid, "EXTRACTION_FAILED", "No beat.")
    assert _used(conn, uid) == 1
    assert _debit(conn, jid) == (False, None, None)


def test_link_job_user_fault_without_a_paid_call_is_still_not_given_back(conn):
    # No widening for links: every link job's DOWNLOAD_* failure has no prediction id.
    uid = _user(conn)
    jid = _link_job(conn, uid)
    _fail(jid, "DOWNLOAD_PRIVATE", "Private video.")
    _fail(jid, "INTERNAL_ERROR")
    asyncio.run(_sweep())
    assert _used(conn, uid) == 1
    assert _job(conn, jid) == ("failed", "DOWNLOAD_PRIVATE", "Private video.")
    assert _debit(conn, jid) == (False, None, None)


@pytest.mark.parametrize("prediction", [None, PRED], ids=["before_separation", "after"])
@pytest.mark.parametrize("code", sorted(ALL_ERROR_CODES))
def test_free_allowance_is_given_back_exactly_when_a_credit_is_refunded(conn, code, prediction):
    """The J-5 rule, over every code the worker can store: two identical uploads, one funded by
    a credit and one by the Free allowance, fail the same way; the credit comes back if and only
    if the allowance unit does. The expectation is also spelled out, so the test is never
    vacuously true (both sides "no")."""
    credit_uid = _user(conn)
    credit_jid = _upload_job(conn, credit_uid, credit=True, prediction=prediction)
    free_uid = _user(conn)
    free_jid = _upload_job(conn, free_uid, prediction=prediction)
    _fail(credit_jid, code, "x")
    _fail(free_jid, code, "x")
    refunded = _refunds(conn, credit_jid) == 1
    restored = _used(conn, free_uid) == 0
    expected = code in OUR_FAULT_CODES or (prediction is None and code not in NEVER_REFUNDED_CODES)
    assert refunded is expected, f"{code}/{prediction}: credit refund changed (out of J-5 scope)"
    assert restored is expected, f"{code}/{prediction}: Free allowance differs from the credit"
    assert _debit(conn, free_jid) == ((True, True, False) if expected else (False, None, None))


def test_pre_separation_upload_restore_is_exactly_once_across_every_path(conn):
    uid = _user(conn, jobs_used=3)
    jid = _upload_job(conn, uid)
    _fail(jid, "UPLOAD_INVALID", "Corrupt.")
    asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
    _fail(jid, "UPLOAD_INVALID", "Corrupt.")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 3, "given back once: 3 + 1 spent - 1 restored"
    assert _job(conn, jid)[2].count(ALLOWANCE_RETURNED_SENTENCE) == 1


def _fail_without_restore(c, jid, code: str, prediction: str | None = None) -> None:
    """Failed with the restore lost (as if it errored in both fail_job transactions)."""
    c.execute(
        "UPDATE jobs SET status = 'failed', error_code = %s, error_message_user = 'x',"
        " replicate_prediction_id = %s WHERE id = %s",
        (code, prediction, jid),
    )
    c.commit()


def test_699_sweep_restores_a_pre_separation_upload_and_skips_what_is_not_owed(conn):
    uid = _user(conn, jobs_used=0)
    owed = _upload_job(conn, uid)
    too_long = _upload_job(conn, uid)
    after_sep = _upload_job(conn, uid)
    link = _link_job(conn, uid)
    _fail_without_restore(conn, owed, "UPLOAD_INVALID")
    _fail_without_restore(conn, too_long, "UPLOAD_TOO_LONG")
    _fail_without_restore(conn, after_sep, "EXTRACTION_FAILED", PRED)
    _fail_without_restore(conn, link, "DOWNLOAD_PRIVATE")
    assert _used(conn, uid) == 4

    async def _candidates() -> set[str]:
        async with await psycopg.AsyncConnection.connect(DB) as aconn:  # type: ignore[arg-type]
            rows = await (
                await aconn.execute(
                    reaper._ALLOWANCE_RETRY_SELECT,
                    {
                        "window": reaper.ALLOWANCE_RETRY_WINDOW,
                        "link_giveback_codes": list(LINK_GIVEBACK_CODES),
                        "link_giveback_window": reaper.LINK_GIVEBACK_RETRY_WINDOW,
                        "our_fault_codes": list(OUR_FAULT_CODES),
                        "never_refunded_codes": list(NEVER_REFUNDED_CODES),
                        "limit": 1000,
                        "reported": [],
                    },
                )
            ).fetchall()
            return {str(r[0]) for r in rows}

    mine = {str(owed), str(too_long), str(after_sep), str(link)}
    assert asyncio.run(_candidates()) & mine == {str(owed)}
    _, restored = asyncio.run(_sweep())
    assert restored >= 1
    assert _used(conn, uid) == 3
    assert _debit(conn, owed) == (True, True, False)
    for jid in (too_long, after_sep, link):
        assert _debit(conn, jid) == (False, None, None), jid
    asyncio.run(_sweep())
    assert _used(conn, uid) == 3


# Review round 1 (27B), mutant M12/A12: RESTORE_SQL's subquery must read THIS job's row only
# (`WHERE j.id = %(job_id)s::uuid`). If it read any job, the array would carry the code of every
# failed pre-separation upload, and an after-separation upload or a link job failing with the
# same code would get its unit back. Each test puts an owed failure and a not-owed failure with
# the SAME code in the table together, so the id binding is pinned.
def test_restore_decides_from_the_jobs_own_row_not_another_jobs(conn):
    ub = _user(conn)
    b = _upload_job(conn, ub)  # before separation
    _fail_without_restore(conn, b, "EXTRACTION_FAILED")  # owed, restore lost
    ua = _user(conn)
    a = _upload_job(conn, ua, prediction=PRED)  # after separation
    _fail(a, "EXTRACTION_FAILED", "x")
    assert _used(conn, ua) == 1
    assert _debit(conn, a) == (False, None, None)
    asyncio.run(_sweep())
    assert _debit(conn, b) == (True, True, False), "the owed job is restored by the sweep"
    assert _used(conn, ub) == 0
    assert _debit(conn, a) == (False, None, None), "the sweep does not restore the other job"
    assert _used(conn, ua) == 1


def test_another_jobs_pre_separation_code_never_restores_this_job(conn):
    # RESTORE_SQL adds only THIS job's own code. Another failed pre-separation upload with the
    # same code must not turn an after-separation upload's, or a link job's, failure into a restore.
    other = _user(conn)
    for code in ("EXTRACTION_FAILED", "DOWNLOAD_PRIVATE"):
        _fail(_upload_job(conn, other), code, "x")  # pre-separation: given back
    assert _used(conn, other) == 0
    uid = _user(conn)
    after_sep = _upload_job(conn, uid, prediction=PRED)
    link = _link_job(conn, uid)
    _fail(after_sep, "EXTRACTION_FAILED", "No beat.")
    _fail(link, "DOWNLOAD_PRIVATE", "Private video.")
    asyncio.run(_sweep())
    assert _used(conn, uid) == 2
    assert _debit(conn, after_sep) == (False, None, None)
    assert _debit(conn, link) == (False, None, None)


# Review round 2 (27B), mutant U1 (fable): keyed on the job's OWNER instead of the job, the
# round-1 tests still passed, because each put the owed and the not-owed job under DIFFERENT
# users. The realistic abuse is one account: one corrupt upload, then free Replicate spend.
def test_the_same_users_other_pre_separation_failure_never_restores_this_job(conn):
    # The key is the JOB, not its owner: one account's own corrupt upload (given back) must not
    # make that account's later after-separation failure with the same code free.
    uid = _user(conn)
    _fail(_upload_job(conn, uid), "EXTRACTION_FAILED", "x")  # pre-separation: given back
    assert _used(conn, uid) == 0
    lost = _upload_job(conn, uid)
    _fail_without_restore(conn, lost, "EXTRACTION_FAILED")  # owed, restore lost
    after_sep = _upload_job(conn, uid, prediction=PRED)
    _fail(after_sep, "EXTRACTION_FAILED", "No beat.")
    assert _debit(conn, after_sep) == (False, None, None)
    assert _used(conn, uid) == 2
    asyncio.run(_sweep())
    assert _debit(conn, lost) == (True, True, False)
    assert _debit(conn, after_sep) == (False, None, None)
    assert _used(conn, uid) == 1


def test_a_retry_chain_never_carries_an_owed_code_to_another_job(conn):
    # Not the job's retry parent either (migration 045 retry_of). The web retries link jobs only,
    # so this row shape cannot be made through the app today; it pins the key, not the route.
    uid = _user(conn)
    parent = _upload_job(conn, uid)
    _fail_without_restore(conn, parent, "EXTRACTION_FAILED")  # owed, restore lost
    child = _upload_job(conn, uid, prediction=PRED)
    conn.execute("UPDATE jobs SET retry_of = %s, retry_depth = 1 WHERE id = %s", (parent, child))
    conn.commit()
    _fail(child, "EXTRACTION_FAILED", "No beat.")
    assert _debit(conn, child) == (False, None, None)
    asyncio.run(_sweep())
    assert _debit(conn, parent) == (True, True, False)
    assert _debit(conn, child) == (False, None, None)
    assert _used(conn, uid) == 1


# Review round 2 (27B), sonnet note 2: with ONE never-refunded code, `<> ALL` and `<> ANY` agree,
# so that mutant was equivalent. Both job_failure and the reaper read NEVER_REFUNDED_CODES at call
# time, so a temporary two-code list exercises the real SQL: under `<> ANY` every code differs
# from at least one of the two, and both never-refunded uploads would come back.
TWO_NEVER_REFUNDED = ("UPLOAD_TOO_LONG", "UPLOAD_TOO_LARGE")


@pytest.mark.parametrize("code", TWO_NEVER_REFUNDED)
def test_every_never_refunded_code_is_excluded_not_only_the_first(conn, monkeypatch, code):
    monkeypatch.setattr(job_failure, "NEVER_REFUNDED_CODES", TWO_NEVER_REFUNDED)
    monkeypatch.setattr(reaper, "NEVER_REFUNDED_CODES", TWO_NEVER_REFUNDED)
    uid = _user(conn)
    on_fail_path = _upload_job(conn, uid)
    lost = _upload_job(conn, uid)
    owed = _upload_job(conn, uid)
    credit_uid = _user(conn)
    credit_jid = _upload_job(conn, credit_uid, credit=True)
    _fail(on_fail_path, code, "x")
    _fail(credit_jid, code, "x")
    _fail_without_restore(conn, lost, code)  # the #699 sweep must skip it too
    _fail_without_restore(conn, owed, "UPLOAD_INVALID")  # still given back: not vacuous
    asyncio.run(_sweep())
    assert _debit(conn, on_fail_path) == (False, None, None), code
    assert _debit(conn, lost) == (False, None, None), code
    assert _debit(conn, owed) == (True, True, False)
    assert _used(conn, uid) == 2
    assert _refunds(conn, credit_jid) == 0, f"{code}: the credit is not refunded either"


# ── F-7 (Jon, 2026-12-11; #905, #882 residue): Pro / Studio uploads ──────────────────────────

# The same statement as lib/billing/rate-limit.ts bumpJobsUsed() (the paid, uncapped bump).
_BUMP_JOBS_USED_SQL = (
    "INSERT INTO entitlements (user_id, plan_code, period_start, period_end, jobs_used)"
    " VALUES (%s::uuid, 'free', date_trunc('month', now()),"
    "         date_trunc('month', now()) + interval '1 month', 1)"
    " ON CONFLICT (user_id) DO UPDATE SET"
    "   jobs_used = CASE WHEN entitlements.period_end <= now() THEN 1"
    "                    ELSE entitlements.jobs_used + 1 END"
)
PAID_PLANS = ["pro", "studio"]


def _paid_upload_job(
    c, uid: uuid.UUID, *, status: str = "separating", prediction: str | None = None
) -> uuid.UUID:
    """What POST /api/jobs now does for a Pro / Studio upload, in ONE tx: insert, bumpJobsUsed,
    then recordAllowanceDebit (F-7) -- the same two calls a paid link job makes. ``prediction``
    stands for the worker having made the paid separation call (J-5)."""
    jid = uuid.uuid4()
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, upload_r2_key, status, user_id, loop_length_bars,"
        " requested_stems, client_ip_hash, replicate_prediction_id)"
        " VALUES (%s, 'upload', %s, %s, %s, 4, ARRAY['drums'], %s, %s)",
        (jid, f"{jid}/_input.mp3", status, uid, IP, prediction),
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


@pytest.mark.parametrize("plan", PAID_PLANS)
@pytest.mark.parametrize("prediction", [None, PRED], ids=["before_separation", "after"])
@pytest.mark.parametrize("code", UPLOAD_OUR_FAULT)
def test_f7_paid_upload_our_fault_gives_the_plan_song_back(conn, plan, code, prediction):
    uid = _user(conn, jobs_used=10, plan=plan)
    jid = _paid_upload_job(conn, uid, prediction=prediction)
    assert _used(conn, uid) == 11
    _fail(jid, code)
    assert _used(conn, uid) == 10, f"{plan}/{code}: the plan's monthly song was not given back"
    assert _job(conn, jid) == ("failed", code, f"{MSG} {ALLOWANCE_RETURNED_SENTENCE}")
    assert _debit(conn, jid) == (True, True, False)
    assert _refunds(conn, jid) == 0, "a subscriber spent no credit; no credit comes back"


# J-5 applies to ALL plans (Jon, LEDGER-27B row 67): AFTER the paid separation call, a user-fault
# failure keeps the Pro / Studio unit, as it keeps a Free unit and a credit; a later our-fault
# attempt, the reaper and the #699 sweep cannot turn it into a restore.
@pytest.mark.parametrize("plan", PAID_PLANS)
@pytest.mark.parametrize("code", UPLOAD_USER_FAULT)
def test_f7_paid_upload_user_fault_is_not_given_back(conn, plan, code):
    uid = _user(conn, jobs_used=4, plan=plan)
    jid = _paid_upload_job(conn, uid, prediction=PRED)
    _fail(jid, code, "That file could not be read.")
    _fail(jid, "INTERNAL_ERROR")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 5
    assert _job(conn, jid) == ("failed", code, "That file could not be read.")
    assert _debit(conn, jid) == (False, None, None)


# J-5 x F-7 (fable R3 note on #903): BEFORE separation (no paid call), a Pro / Studio upload
# rejected with a user-fault code gets its plan song back, exactly as a Free upload does and a
# credit is refunded.
@pytest.mark.parametrize("plan", PAID_PLANS)
@pytest.mark.parametrize("code", UPLOAD_PRE_SEPARATION_GIVEN_BACK)
def test_f7_paid_upload_rejected_before_separation_gives_the_plan_song_back(conn, plan, code):
    uid = _user(conn, jobs_used=4, plan=plan)
    jid = _paid_upload_job(conn, uid)
    assert _used(conn, uid) == 5
    _fail(jid, code, "That file could not be read.")
    _fail(jid, code, "That file could not be read.")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 4, f"{plan}/{code}: rejected before separation, song not returned"
    assert _job(conn, jid) == (
        "failed",
        code,
        f"That file could not be read. {ALLOWANCE_RETURNED_SENTENCE}",
    )
    assert _debit(conn, jid) == (True, True, False)
    assert _refunds(conn, jid) == 0, "a subscriber spent no credit; no credit comes back"


@pytest.mark.parametrize("plan", PAID_PLANS)
def test_f7_paid_upload_too_long_before_separation_is_never_given_back(conn, plan):
    uid = _user(conn, jobs_used=4, plan=plan)
    jid = _paid_upload_job(conn, uid)
    _fail(jid, "UPLOAD_TOO_LONG", "Too long.")
    asyncio.run(reaper.reap_stale_jobs())
    asyncio.run(_sweep())
    assert _used(conn, uid) == 5
    assert _job(conn, jid) == ("failed", "UPLOAD_TOO_LONG", "Too long.")
    assert _debit(conn, jid) == (False, None, None)


@pytest.mark.parametrize("plan", PAID_PLANS)
@pytest.mark.parametrize("prediction", [None, PRED], ids=["before_separation", "after"])
@pytest.mark.parametrize("code", sorted(ALL_ERROR_CODES))
def test_f7_paid_allowance_is_given_back_exactly_when_a_credit_is_refunded(
    conn, plan, code, prediction
):
    """The all-plans J-5 rule for Pro / Studio, over every code the worker can store: a
    credit-funded upload and a Pro / Studio upload fail the same way; the credit comes back if
    and only if the plan song does. The expectation is spelled out so it is never vacuous."""
    credit_uid = _user(conn)
    credit_jid = _upload_job(conn, credit_uid, credit=True, prediction=prediction)
    paid_uid = _user(conn, jobs_used=0, plan=plan)
    paid_jid = _paid_upload_job(conn, paid_uid, prediction=prediction)
    _fail(credit_jid, code, "x")
    _fail(paid_jid, code, "x")
    refunded = _refunds(conn, credit_jid) == 1
    restored = _used(conn, paid_uid) == 0
    expected = code in OUR_FAULT_CODES or (prediction is None and code not in NEVER_REFUNDED_CODES)
    assert refunded is expected, f"{code}/{prediction}: credit refund changed (out of scope)"
    assert restored is expected, f"{plan}/{code}/{prediction}: plan song differs from the credit"
    assert _debit(conn, paid_jid) == ((True, True, False) if expected else (False, None, None))


@pytest.mark.parametrize("plan", PAID_PLANS)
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


@pytest.mark.parametrize("plan", PAID_PLANS)
def test_f7_paid_pre_separation_restore_is_exactly_once_across_every_path(conn, plan):
    uid = _user(conn, jobs_used=7, plan=plan)
    jid = _paid_upload_job(conn, uid)
    _fail(jid, "UPLOAD_INVALID", "Corrupt.")
    asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
    _fail(jid, "UPLOAD_INVALID", "Corrupt.")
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


@pytest.mark.parametrize("plan", PAID_PLANS)
def test_f7_699_sweep_restores_a_paid_pre_separation_upload_and_skips_what_is_not_owed(conn, plan):
    uid = _user(conn, jobs_used=0, plan=plan)
    owed = _paid_upload_job(conn, uid)
    too_long = _paid_upload_job(conn, uid)
    after_sep = _paid_upload_job(conn, uid, prediction=PRED)
    _fail_without_restore(conn, owed, "UPLOAD_INVALID")
    _fail_without_restore(conn, too_long, "UPLOAD_TOO_LONG")
    _fail_without_restore(conn, after_sep, "EXTRACTION_FAILED", PRED)
    assert _used(conn, uid) == 3
    _, restored = asyncio.run(_sweep())
    assert restored >= 1
    assert _used(conn, uid) == 2
    assert _debit(conn, owed) == (True, True, False)
    assert _debit(conn, too_long) == (False, None, None)
    assert _debit(conn, after_sep) == (False, None, None)
    asyncio.run(_sweep())
    assert _used(conn, uid) == 2


def test_f7_paid_upload_after_the_period_moved_claims_and_gives_nothing(conn):
    """A renewal (or the month) moved the subscriber's period after the unit was counted: the
    unit belonged to a period that is over, so nothing comes back and no sentence is added. The
    new period already has units counted (jobs_used = 5), so only the period rule -- not the
    jobs_used > 0 guard -- keeps it at 5 (fable note 3, review round 1)."""
    uid = _user(conn, jobs_used=3, plan="studio")
    jid = _paid_upload_job(conn, uid)
    conn.execute(
        "UPDATE public.entitlements SET period_start = period_start + interval '1 day',"
        " jobs_used = 5 WHERE user_id = %s",
        (uid,),
    )
    conn.commit()
    _fail(jid, "SEPARATION_FAILED")
    assert _used(conn, uid) == 5
    assert _debit(conn, jid) == (True, False, False)
    assert ALLOWANCE_RETURNED_SENTENCE not in (_job(conn, jid)[2] or "")
