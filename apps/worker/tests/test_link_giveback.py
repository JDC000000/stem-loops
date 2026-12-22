"""LINK GIVE-BACK (Jon, 2026-12-22, plan item 8): a link that finally fails because YouTube
blocked it or it timed out gives back the monthly song and adds one free upload, at most
LINK_GIVEBACK_MONTHLY_CAP times a calendar month (UTC) per account.

Real database only: exactly-once, the cap and the locks are database facts. Pinned here:
  1. both come back, once, through every failure path, reruns and concurrent workers;
  2. a 4th in the month gives nothing, now or later, even when all fail at the same moment and
     even after the jobs were swept;
  3. every other failure gives no upload, and our own faults are neither capped nor counted;
  4. no farming: one upload per account and link, whether it is retried or pasted again;
  5. the stored sentences are true;
  6. an error in the give-back never stops the failure, and the reaper retries it for an hour.

Local throwaway DB only (INSERTs into auth.users). Runs in CI; never against a shared DB.
"""

from __future__ import annotations

import asyncio
import os
import threading
import uuid

import psycopg
import pytest

from worker import consumer, job_failure, pipeline, reaper
from worker.errors import DownloadBlockedError
from worker.job_failure import (
    ALLOWANCE_RETURNED_SENTENCE,
    LINK_GIVEBACK_CODES,
    LINK_GIVEBACK_MONTHLY_CAP,
    OUR_FAULT_CODES,
    TRIAL_RETURNED_SENTENCE,
    UPLOAD_ADDED_SENTENCE,
)

DB = os.environ.get("DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")
if DB and not any(h in DB for h in ("127.0.0.1", "localhost")):
    pytestmark = pytest.mark.skip(reason="INSERTs into auth.users; local throwaway DB only")

EMAIL_PREFIX = "test-link-giveback-"
IP = "test-link-giveback-ip"
MSG = "YouTube is temporarily blocking automated access for this video."
BOTH = f"{MSG} {ALLOWANCE_RETURNED_SENTENCE} {UPLOAD_ADDED_SENTENCE}"
SONG_ONLY = f"{MSG} {ALLOWANCE_RETURNED_SENTENCE}"
CAP = LINK_GIVEBACK_MONTHLY_CAP


def _cleanup(c) -> None:
    c.rollback()
    users = f"(SELECT id FROM auth.users WHERE email LIKE '{EMAIL_PREFIX}%')"
    c.execute(f"DELETE FROM public.usage_events WHERE user_id IN {users}")
    c.execute("DELETE FROM public.jobs WHERE client_ip_hash = %s", (IP,))
    c.execute(f"DELETE FROM auth.users WHERE email LIKE '{EMAIL_PREFIX}%'")
    c.commit()


@pytest.fixture
def conn(monkeypatch):
    for mod in (consumer, reaper, pipeline):
        monkeypatch.setattr(mod, "DATABASE_URL", DB)
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reaper._ReportMap())
    monkeypatch.setattr(consumer, "_restart_process", lambda: None)
    with psycopg.connect(DB) as c:  # type: ignore[arg-type]
        _cleanup(c)
        yield c
        _cleanup(c)


def _user(c, *, plan: str | None = "free", trial: bool = False) -> uuid.UUID:
    uid = uuid.uuid4()
    c.execute(
        "INSERT INTO auth.users (id, email) VALUES (%s, %s)",
        (uid, f"{EMAIL_PREFIX}{uid.hex[:8]}@example.test"),
    )
    c.execute("DELETE FROM public.entitlements WHERE user_id = %s", (uid,))
    if plan:
        c.execute(
            "INSERT INTO public.entitlements"
            " (user_id, plan_code, period_start, period_end, jobs_used)"
            " VALUES (%s, %s, date_trunc('month', now()),"
            "         date_trunc('month', now()) + interval '1 month', 0)",
            (uid, plan),
        )
    if trial:
        c.execute("INSERT INTO public.trial_grants (user_id, songs_used) VALUES (%s, 0)", (uid,))
    c.commit()
    return uid


def _job(
    c,
    uid,
    *,
    url: str | None = None,
    parent=None,
    trial: bool = False,
    record: bool = True,
    kind: str = "youtube",
    demo: bool = False,
    status: str = "downloading",
) -> uuid.UUID:
    """What the web route does for a charged job: insert, spend, record (one transaction). A
    retry (``parent``) copies its parent's link, as the retry route does."""
    jid = uuid.uuid4()
    depth = 0
    if parent is not None:
        url, depth = c.execute(
            "SELECT youtube_url, retry_depth + 1 FROM jobs WHERE id = %s", (parent,)
        ).fetchone()
    if kind == "youtube" and url is None:
        url = f"https://www.youtube.com/watch?v={jid.hex[:11]}"
    c.execute(
        "INSERT INTO public.jobs (id, youtube_url, upload_r2_key, input_kind, status, user_id,"
        " loop_length_bars, requested_stems, client_ip_hash, retry_of, retry_depth, is_demo)"
        " VALUES (%s, %s, %s, %s, %s, %s, 4, ARRAY['drums'], %s, %s, %s, %s)",
        (
            jid,
            url if kind == "youtube" else None,
            f"{jid}/_input.mp3" if kind == "upload" else None,
            kind,
            status,
            uid,
            IP,
            parent,
            depth,
            demo,
        ),
    )
    if record:
        if trial:
            c.execute(
                "UPDATE trial_grants SET songs_used = songs_used + 1 WHERE user_id = %s", (uid,)
            )
        c.execute("UPDATE entitlements SET jobs_used = jobs_used + 1 WHERE user_id = %s", (uid,))
        c.execute(
            "INSERT INTO job_allowance_debits (job_id, user_id, allowance_period_start, trial_song)"
            " VALUES (%s, %s, (SELECT period_start FROM entitlements WHERE user_id = %s), %s)",
            (jid, uid, uid, trial),
        )
    c.commit()
    return jid


def _fail(jid, code: str = "DOWNLOAD_BLOCKED") -> None:
    asyncio.run(pipeline._fail(str(jid), code, MSG))


def _one(c, sql: str, *params):
    c.commit()
    return c.execute(sql, params).fetchone()


def _used(c, uid) -> int:
    return _one(c, "SELECT jobs_used FROM entitlements WHERE user_id = %s", uid)[0]


def _credits(c, uid) -> int:
    return _one(c, "SELECT credits_remaining FROM v_credit_balance WHERE user_id = %s", uid)[0]


def _state(c, uid) -> tuple[int, int]:
    """(monthly songs used, uploads in hand)."""
    return _used(c, uid), _credits(c, uid)


def _counted(c, uid) -> int:
    return _one(
        c, "SELECT count(*) FROM usage_events WHERE user_id = %s AND kind = 'link_giveback'", uid
    )[0]


def _message(c, jid) -> str:
    return _one(c, "SELECT error_message_user FROM jobs WHERE id = %s", jid)[0]


def _debit(c, jid) -> tuple | None:
    return _one(
        c,
        "SELECT restored_at IS NOT NULL, allowance_restored, trial_restored"
        " FROM job_allowance_debits WHERE job_id = %s",
        jid,
    )


def _sweep() -> tuple[int, int]:
    async def run():
        async with await psycopg.AsyncConnection.connect(DB) as c:  # type: ignore[arg-type]
            return await reaper._retry_failed_restores(c)

    return asyncio.run(run())


def _parallel(fns) -> None:
    barrier = threading.Barrier(len(fns))
    errors: list[BaseException] = []

    def run(fn):
        try:
            barrier.wait(timeout=10)
            fn()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(fn,)) for fn in fns]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert errors == []


def _break_giveback(monkeypatch) -> None:
    monkeypatch.setattr(job_failure, "_LINK_GIVEBACK_RECORD_SQL", "SELECT 1 / 0")


# --------------------------------------------------------------------------- 1. exactly once
def test_policy_values():
    assert LINK_GIVEBACK_CODES == ("DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT")
    assert frozenset(LINK_GIVEBACK_CODES) == pipeline.AUTO_RETRY_CODES
    assert LINK_GIVEBACK_MONTHLY_CAP == 3


@pytest.mark.parametrize("code", ["DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT"])
def test_the_song_and_one_upload_come_back_and_the_message_says_so(conn, code):
    uid = _user(conn)
    jid = _job(conn, uid)
    assert _state(conn, uid) == (1, 0)
    _fail(jid, code)
    assert _state(conn, uid) == (0, 1)
    assert _message(conn, jid) == BOTH
    assert _debit(conn, jid) == (True, True, False)
    assert _one(
        conn,
        "SELECT credits_delta, reason, provider, provider_event_id FROM credit_adjustments"
        " WHERE user_id = %s",
        uid,
    ) == (1, "adjustment", "worker_link_failed", str(jid))
    link = _one(conn, "SELECT md5(user_id::text || youtube_url) FROM jobs WHERE id = %s", jid)[0]
    assert _one(conn, "SELECT job_id, detail FROM usage_events WHERE user_id = %s", uid) == (
        jid,
        {"upload": True, "link": link},
    )


def test_every_failure_path_and_rerun_gives_it_once(conn):
    uid = _user(conn)
    jid = _job(conn, uid)
    for _ in range(3):
        _fail(jid)
        asyncio.run(consumer.mark_failed(str(jid), "INTERNAL_ERROR", MSG))
        asyncio.run(reaper.reap_stale_jobs())
    assert _state(conn, uid) == (0, 1)
    assert _counted(conn, uid) == 1
    assert _message(conn, jid) == BOTH


def test_workers_failing_the_same_job_at_once_give_it_once(conn):
    uid = _user(conn)
    _job(conn, uid)  # another song this month: a second give-back would show as 0 used
    jid = _job(conn, uid)
    _parallel([lambda: _fail(jid)] * 6)
    assert _state(conn, uid) == (1, 1)
    assert _counted(conn, uid) == 1
    assert _message(conn, jid) == BOTH


def test_the_automatic_retry_gives_nothing_only_the_final_failure_does(conn, monkeypatch):
    monkeypatch.delenv("STUB_MODE", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_URL", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_FILE", raising=False)
    monkeypatch.delenv("AUTO_RETRY_DELAY_SECONDS", raising=False)
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")

    def blocked(*_a, **_k):
        raise DownloadBlockedError("bot wall")

    monkeypatch.setattr(pipeline, "download_audio", blocked)
    uid = _user(conn)
    jid = _job(conn, uid, status="queued")
    asyncio.run(pipeline._run_pipeline(str(jid)))
    assert _one(conn, "SELECT status FROM jobs WHERE id = %s", jid) == ("queued",)
    assert _state(conn, uid) == (1, 0) and _counted(conn, uid) == 0
    with pytest.raises(DownloadBlockedError):
        asyncio.run(pipeline._run_pipeline(str(jid)))
    assert _one(conn, "SELECT status FROM jobs WHERE id = %s", jid) == ("failed",)
    assert _state(conn, uid) == (0, 1) and _counted(conn, uid) == 1


def test_a_trial_link_gets_its_trial_song_and_one_upload(conn):
    uid = _user(conn, trial=True)
    jid = _job(conn, uid, trial=True)
    _fail(jid)
    assert _state(conn, uid) == (0, 1)
    assert _one(conn, "SELECT songs_used FROM trial_grants WHERE user_id = %s", uid) == (0,)
    assert _message(conn, jid) == f"{MSG} {TRIAL_RETURNED_SENTENCE} {UPLOAD_ADDED_SENTENCE}"


def test_a_trial_only_link_as_the_web_writes_it_gets_the_trial_song_and_one_upload(conn):
    """TRIAL_ONLY_DEBIT_SQL (create-link-job.ts): no monthly song was spent, so none comes back."""
    uid = _user(conn, trial=True)
    jid = _job(conn, uid, record=False)
    conn.execute("UPDATE trial_grants SET songs_used = songs_used + 1 WHERE user_id = %s", (uid,))
    conn.execute(
        "INSERT INTO job_allowance_debits (job_id, user_id, allowance_period_start, trial_song)"
        " VALUES (%s, %s, NULL, true)",
        (jid, uid),
    )
    conn.commit()
    _fail(jid)
    assert _one(conn, "SELECT songs_used FROM trial_grants WHERE user_id = %s", uid) == (0,)
    assert _state(conn, uid) == (0, 1)
    assert _counted(conn, uid) == 1
    assert _message(conn, jid) == f"{MSG} {TRIAL_RETURNED_SENTENCE} {UPLOAD_ADDED_SENTENCE}"


def test_closing_an_over_cap_failure_leaves_the_accounts_other_songs_alone(conn):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    other = _job(conn, uid)
    fourth = _job(conn, uid)
    _fail(fourth)
    assert _debit(conn, fourth) == (True, False, False)
    assert _debit(conn, other) == (False, None, None)
    _fail(other, "INTERNAL_ERROR")
    assert _debit(conn, other) == (True, True, False)


def test_it_works_as_the_runtime_role(conn):
    """CI connects as the owner, which would pass even with a missing grant."""
    uid = _user(conn)
    jids = [_job(conn, uid) for _ in range(CAP + 1)]
    conn.execute(
        "UPDATE jobs SET status='failed', error_code='DOWNLOAD_BLOCKED' WHERE id = ANY(%s)",
        (jids,),
    )
    conn.commit()

    async def run():
        async with await psycopg.AsyncConnection.connect(DB) as c:  # type: ignore[arg-type]
            await c.execute("SET ROLE stemloops_app")
            got = [await job_failure.restore_allowance_if_owed(c, str(j)) for j in jids]
            await c.commit()
            return got

    assert asyncio.run(run()) == ["allowance"] * CAP + [None]
    assert _state(conn, uid) == (1, CAP)


# --------------------------------------------------------------------------- 2. the cap
def test_the_fourth_in_a_month_gives_nothing(conn):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    assert _state(conn, uid) == (0, CAP)
    fourth = _job(conn, uid)
    _fail(fourth)
    assert _state(conn, uid) == (1, CAP)
    assert _message(conn, fourth) == MSG, "no sentence claims anything came back"
    assert _debit(conn, fourth) == (True, False, False), "closed: nothing can pay it later"
    assert _counted(conn, uid) == CAP


def test_rerunning_the_third_keeps_its_record_of_what_came_back(conn):
    """fail_job runs the give-back twice. The second run of the 3rd sees a full month, and must not
    rewrite the row: "Try again" would then be free on top of the song that came back."""
    uid = _user(conn)
    for _ in range(CAP):
        jid = _job(conn, uid)
        _fail(jid)
    _fail(jid)
    assert _debit(conn, jid) == (True, True, False)


def test_over_the_cap_a_job_that_is_not_failed_is_left_alone(conn):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    jid = _job(conn, uid)
    conn.execute("UPDATE jobs SET error_code = 'DOWNLOAD_BLOCKED' WHERE id = %s", (jid,))
    conn.commit()

    async def run():
        async with await psycopg.AsyncConnection.connect(DB) as c:  # type: ignore[arg-type]
            await job_failure.restore_allowance_if_owed(c, str(jid))
            await c.commit()

    asyncio.run(run())
    assert _debit(conn, jid) == (False, None, None)


def test_links_failing_at_the_same_moment_cannot_pass_the_cap(conn):
    uid = _user(conn)
    jids = [_job(conn, uid) for _ in range(8)]
    _parallel([lambda j=j: _fail(j) for j in jids])
    assert _state(conn, uid) == (8 - CAP, CAP)
    assert _counted(conn, uid) == CAP


def test_the_count_waits_for_a_give_back_that_is_not_committed_yet(conn):
    """The lock, deterministically: A holds the 3rd give-back open; B must wait, then get none."""
    uid = _user(conn)
    for _ in range(CAP - 1):
        _fail(_job(conn, uid))
    third, fourth = _job(conn, uid), _job(conn, uid)
    conn.execute(
        "UPDATE jobs SET status='failed', error_code='DOWNLOAD_BLOCKED' WHERE id = %s", (third,)
    )
    conn.commit()

    async def run():
        async with await psycopg.AsyncConnection.connect(DB) as a:  # type: ignore[arg-type]
            await a.execute("SELECT 1")  # opens A's transaction, as every caller has
            assert await job_failure.restore_allowance_if_owed(a, str(third)) == "allowance"
            b = asyncio.create_task(pipeline._fail(str(fourth), "DOWNLOAD_BLOCKED", MSG))
            await asyncio.sleep(1)
            assert not b.done(), "B did not wait for A"
            await a.commit()
            await b

    asyncio.run(run())
    assert _state(conn, uid) == (1, CAP)


def test_the_cap_is_per_account(conn):
    full, other = _user(conn), _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, full))
    _fail(_job(conn, other))
    assert _state(conn, other) == (0, 1)


def test_deleting_the_jobs_does_not_reset_the_cap(conn):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    conn.execute("DELETE FROM jobs WHERE user_id = %s", (uid,))  # the 24 h retention sweep
    conn.commit()
    _fail(_job(conn, uid))
    assert _state(conn, uid) == (1, CAP)


@pytest.mark.parametrize(
    ("at", "counts"),
    [
        ("date_trunc('month', now(), 'UTC')", True),
        ("date_trunc('month', now(), 'UTC') - interval '1 second'", False),
    ],
)
def test_the_month_is_the_utc_calendar_month(conn, at, counts):
    uid = _user(conn)
    conn.execute(
        "INSERT INTO usage_events (user_id, kind, created_at)"
        f" SELECT %s, 'link_giveback', {at} FROM generate_series(1, %s)",
        (uid, CAP),
    )
    conn.execute(  # other kinds of event never count
        "INSERT INTO usage_events (user_id, kind) SELECT %s, 'job_start_attempt'"
        " FROM generate_series(1, 5)",
        (uid,),
    )
    conn.commit()

    async def run(jid):
        async with await psycopg.AsyncConnection.connect(DB) as c:  # type: ignore[arg-type]
            await c.execute(
                "SET TIME ZONE 'Pacific/Kiritimati'"
            )  # UTC+14: the session never decides
            await c.execute(
                "UPDATE jobs SET status='failed', error_code='DOWNLOAD_BLOCKED' WHERE id=%s", (jid,)
            )
            await job_failure.restore_allowance_if_owed(c, str(jid))
            await c.commit()

    asyncio.run(run(_job(conn, uid)))
    assert _state(conn, uid) == ((1, 0) if counts else (0, 1))


def test_a_song_from_a_month_that_ended_gives_nothing(conn):
    uid = _user(conn)
    jid = _job(conn, uid)
    conn.execute(
        "UPDATE entitlements SET period_start = period_start + interval '1 month',"
        " period_end = period_end + interval '1 month' WHERE user_id = %s",
        (uid,),
    )
    conn.commit()
    _fail(jid)
    assert _state(conn, uid) == (1, 0)
    assert _counted(conn, uid) == 0
    assert _message(conn, jid) == MSG


# --------------------------------------------------------------------------- 3. everything else
@pytest.mark.parametrize(
    "code",
    [
        "DOWNLOAD_PRIVATE",
        "DOWNLOAD_AGE_RESTRICTED",
        "DOWNLOAD_INVALID_URL",
        "EXTRACTION_FAILED",
        "RATE_LIMITED",
    ],
)
def test_other_failures_give_nothing(conn, code):
    uid = _user(conn)
    jid = _job(conn, uid)
    _fail(jid, code)
    assert _state(conn, uid) == (1, 0)
    assert _debit(conn, jid) == (False, None, None)
    assert _message(conn, jid) == MSG
    assert _sweep() == (0, 0)


@pytest.mark.parametrize("code", list(OUR_FAULT_CODES))
def test_our_own_faults_give_the_song_only_and_ignore_the_cap(conn, code):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    jid = _job(conn, uid)
    _fail(jid, code)
    assert _state(conn, uid) == (0, CAP)
    assert _message(conn, jid) == SONG_ONLY
    assert _counted(conn, uid) == CAP


@pytest.mark.parametrize("plan", ["pro", "studio"])
def test_paid_plans_get_the_song_only_under_the_same_cap(conn, plan):
    uid = _user(conn, plan=plan)
    first = _job(conn, uid)
    _fail(first)
    assert _state(conn, uid) == (0, 0)
    assert _message(conn, first) == SONG_ONLY
    for _ in range(CAP):
        _fail(_job(conn, uid))
    assert _state(conn, uid) == (1, 0)
    assert _counted(conn, uid) == CAP
    assert _one(
        conn,
        "SELECT count(*) FROM usage_events WHERE user_id = %s AND detail->>'upload' = 'false'"
        " AND detail->'link' = 'null'",
        uid,
    ) == (CAP,), "the hash is kept only where the rule reads it"


@pytest.mark.parametrize("case", ["anonymous", "no_debit", "no_entitlement", "demo", "upload"])
def test_jobs_that_get_nothing_still_fail_cleanly(conn, monkeypatch, case):
    sent: list = []
    monkeypatch.setattr(job_failure.sentry_sdk, "capture_exception", sent.append)
    uid = _user(conn, plan=None if case == "no_entitlement" else "free")
    if case == "anonymous":
        jid = _job(conn, None, record=False)
    elif case == "upload":
        # Separated already, so J-5's own rule for unread uploads does not apply.
        jid = _job(conn, uid, kind="upload")
        conn.execute("UPDATE jobs SET replicate_prediction_id = 'p' WHERE id = %s", (jid,))
        conn.commit()
    else:
        jid = _job(conn, uid, record=case != "no_debit", demo=case == "demo")
    _fail(jid)
    assert _one(conn, "SELECT status, error_code FROM jobs WHERE id = %s", jid) == (
        "failed",
        "DOWNLOAD_BLOCKED",
    )
    assert _message(conn, jid) == MSG
    assert _credits(conn, uid) == 0 and _counted(conn, uid) == 0
    assert _sweep() == (0, 0)
    assert sent == []


# --------------------------------------------------------------------------- 4. no farming
def test_retrying_a_song_that_gave_an_upload_gives_no_second_one(conn):
    uid = _user(conn)
    first = _job(conn, uid)
    _fail(first)
    second = _job(conn, uid, parent=first)
    _fail(second)
    assert _state(conn, uid) == (0, 1), "the song the retry spent is back; no second upload"
    assert _message(conn, second) == SONG_ONLY
    third = _job(conn, uid, parent=second)
    _fail(third)
    assert _state(conn, uid) == (0, 1)
    assert _counted(conn, uid) == CAP, "each one uses up the month's three"


def test_pasting_the_same_link_again_gives_no_second_upload(conn):
    uid, other = _user(conn), _user(conn)
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    _fail(_job(conn, uid, url=url))
    _fail(_job(conn, uid, url=url))
    assert _state(conn, uid) == (0, 1)
    _fail(_job(conn, other, url=url))
    assert _state(conn, other) == (0, 1), "another account's failure is its own"


def test_links_that_differ_only_by_letter_case_are_different_songs(conn):
    uid = _user(conn)
    _fail(_job(conn, uid, url="https://www.youtube.com/watch?v=AAAAAAAAAAA"))
    _fail(_job(conn, uid, url="https://www.youtube.com/watch?v=aaaaaaaaaaa"))
    assert _state(conn, uid) == (0, 2)


def test_the_same_link_failing_twice_at_the_same_moment_gives_one_upload(conn):
    uid = _user(conn)
    url = "https://www.youtube.com/watch?v=bbbbbbbbbbb"
    a, b = _job(conn, uid, url=url), _job(conn, uid, url=url)
    _parallel([lambda: _fail(a), lambda: _fail(b)])
    assert _state(conn, uid) == (0, 1)
    assert _counted(conn, uid) == 2


def test_the_same_link_pasted_after_the_sweep_gives_no_second_upload(conn):
    uid = _user(conn)
    url = "https://www.youtube.com/watch?v=aaaaaaaaaaa"
    first = _job(conn, uid, url=url)
    _fail(first)
    conn.execute("DELETE FROM jobs WHERE id = %s", (first,))
    conn.execute(
        "UPDATE usage_events SET created_at = created_at - interval '400 days' WHERE user_id = %s",
        (uid,),
    )
    conn.commit()
    second = _job(conn, uid, url=url)
    _fail(second)
    assert _state(conn, uid) == (0, 1)
    assert _message(conn, second) == SONG_ONLY


def test_a_link_that_gave_only_the_song_can_still_earn_its_upload(conn):
    """A song-only give-back (a paid plan then) does not use up the link's one upload."""
    uid = _user(conn, plan="pro")
    url = "https://www.youtube.com/watch?v=aaaaaaaaaaa"
    _fail(_job(conn, uid, url=url))
    conn.execute("UPDATE entitlements SET plan_code = 'free' WHERE user_id = %s", (uid,))
    conn.commit()
    _fail(_job(conn, uid, url=url))
    assert _state(conn, uid) == (0, 1)


@pytest.mark.parametrize("retries", [1, 2])
def test_a_retry_whose_first_try_was_swept_gives_no_upload(conn, retries):
    uid = _user(conn)
    root = _job(conn, uid)
    _fail(root)
    last = root
    for _ in range(retries):
        if last != root:
            _fail(last)
        last = _job(conn, uid, parent=last)
    conn.execute("DELETE FROM jobs WHERE id = %s", (root,))
    conn.commit()
    _fail(last)
    assert _state(conn, uid) == (0, 1)


@pytest.mark.parametrize("retries", [1, 2])
def test_a_retry_after_our_own_fault_still_earns_its_upload(conn, retries):
    uid = _user(conn)
    last = _job(conn, uid)
    for _ in range(retries):
        _fail(last, "FETCH_PROXY_FAILED")
        last = _job(conn, uid, parent=last)
    _fail(last)
    assert _state(conn, uid) == (0, 1)
    assert _message(conn, last) == BOTH


def test_a_free_retry_after_the_cap_spends_nothing_and_earns_nothing(conn):
    uid = _user(conn)
    for _ in range(CAP):
        _fail(_job(conn, uid))
    fourth = _job(conn, uid)
    _fail(fourth)
    _fail(_job(conn, uid, parent=fourth, record=False))
    assert _state(conn, uid) == (1, CAP)


# --------------------------------------------------------------------------- 5. true sentences
def test_no_upload_sentence_when_the_upload_only_paid_down_a_shortfall(conn):
    uid = _user(conn)
    conn.execute(
        "INSERT INTO credit_adjustments (user_id, credits_delta, reason) VALUES (%s, -2, 'refund')",
        (uid,),
    )
    conn.commit()
    jid = _job(conn, uid)
    _fail(jid)
    assert _state(conn, uid) == (0, 0)
    assert _message(conn, jid) == SONG_ONLY


# --------------------------------------------------------------------------- 6. errors and the sweep
def test_an_error_never_stops_the_failure_and_leaves_nothing_half_given(conn, monkeypatch):
    uid = _user(conn)
    jid = _job(conn, uid)
    with monkeypatch.context() as m:
        _break_giveback(m)
        _fail(jid)
    assert _one(conn, "SELECT status, error_code FROM jobs WHERE id = %s", jid) == (
        "failed",
        "DOWNLOAD_BLOCKED",
    )
    assert _state(conn, uid) == (1, 0), "song and upload land together or not at all"
    assert _message(conn, jid) == MSG
    assert _sweep() == (1, 1)
    assert _state(conn, uid) == (0, 1) and _message(conn, jid) == BOTH
    assert _sweep() == (0, 0)


@pytest.mark.parametrize(("age_min", "paid"), [(55, True), (65, False)])
def test_the_sweep_reaches_back_one_hour_only(conn, age_min, paid):
    """Links that failed before this shipped have the same unclaimed row: a deploy must not pay
    a week of them."""
    uid = _user(conn)
    jid = _job(conn, uid)
    conn.execute(
        "UPDATE jobs SET status='failed', error_code='DOWNLOAD_BLOCKED', error_message_user=%s,"
        " updated_at = now() - %s * interval '1 minute' WHERE id = %s",
        (MSG, age_min, jid),
    )
    conn.commit()
    assert _sweep() == ((1, 1) if paid else (0, 0))
    assert _state(conn, uid) == ((0, 1) if paid else (1, 0))


def test_the_sweep_never_pays_an_over_cap_failure_next_month(conn):
    uid = _user(conn, plan="pro")  # a paid period can span the month change
    for _ in range(CAP):
        _fail(_job(conn, uid))
    _fail(_job(conn, uid))
    conn.execute(
        "UPDATE usage_events SET created_at = created_at - interval '32 days' WHERE user_id = %s",
        (uid,),
    )
    conn.commit()
    assert _sweep() == (0, 0)
    assert _used(conn, uid) == 1


def test_concurrent_sweeps_give_it_once(conn, monkeypatch):
    uid = _user(conn)
    _job(conn, uid)
    jid = _job(conn, uid)
    with monkeypatch.context() as m:
        _break_giveback(m)
        _fail(jid)
    _parallel([_sweep] * 5)
    assert _state(conn, uid) == (1, 1)
    assert _message(conn, jid) == BOTH
