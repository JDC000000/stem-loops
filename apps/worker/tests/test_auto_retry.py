"""Auto-retry of a blocked link song (Jon, 2026-12-20: "yes, build the automatic retry").

A link job that YouTube blocks (DOWNLOAD_BLOCKED) or that times out (DOWNLOAD_TIMEOUT) goes
back in the queue ONCE, held for AUTO_RETRY_DELAY_SECONDS (default 900), instead of failing.
The claim query skips it until then. A second block fails it as before. No money moves:
these codes never restore an allowance unit, and the same job row is reused.

Integration tests against DATABASE_URL (skipped without it), plus pure env-parsing tests.
"""

from __future__ import annotations

import asyncio
import os
import uuid

import psycopg
import pytest

from worker import consumer, pipeline
from worker.errors import (
    DownloadBlockedError,
    DownloadTimeoutError,
    StemLoopsError,
    VideoGoneError,
)

DB = os.environ.get("DATABASE_URL")
needs_db = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")


# ── env parsing (pure) ──────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, 900),
        ("", 900),
        ("  ", 900),
        ("600", 600),
        ("0", 0),
        ("-5", 900),
        ("abc", 900),
        ("1.5", 900),
        ("3600", 3600),
        ("99999", 3600),
    ],
)
def test_delay_env_parsing(monkeypatch, raw, expected):
    if raw is None:
        monkeypatch.delenv("AUTO_RETRY_DELAY_SECONDS", raising=False)
    else:
        monkeypatch.setenv("AUTO_RETRY_DELAY_SECONDS", raw)
    assert pipeline._auto_retry_delay_s() == expected


def test_shipped_default_is_on_15_minutes_and_codes_are_exactly_block_and_timeout(monkeypatch):
    monkeypatch.delenv("AUTO_RETRY_DELAY_SECONDS", raising=False)
    assert pipeline.AUTO_RETRY_DELAY_DEFAULT_S == 900
    assert pipeline._auto_retry_delay_s() == 900
    assert frozenset({"DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT"}) == pipeline.AUTO_RETRY_CODES
    # Ours, and it restores the allowance on failure: a retry would have to charge again.
    assert "FETCH_PROXY_FAILED" not in pipeline.AUTO_RETRY_CODES


# ── DB helpers ──────────────────────────────────────────────────────────────────────────────


def _seed(status: str, input_kind: str = "youtube", owner: str | None = None) -> str:
    job_id = str(uuid.uuid4())
    owner = owner or f"auto-retry-{uuid.uuid4().hex[:8]}"
    with psycopg.connect(DB) as c:
        if input_kind == "youtube":
            c.execute(
                """
                INSERT INTO jobs(id, youtube_url, requested_stems, loop_length_bars, status,
                                 client_ip_hash, client_fingerprint, input_kind)
                VALUES(%s,'https://www.youtube.com/watch?v=autoretry00',%s,4,%s,%s,'test',
                       'youtube')
                """,
                (job_id, ["drums"], status, owner),
            )
        else:
            c.execute(
                """
                INSERT INTO jobs(id, upload_r2_key, requested_stems, loop_length_bars, status,
                                 client_ip_hash, client_fingerprint, input_kind)
                VALUES(%s,'uploads/autoretry.wav',%s,4,%s,%s,'test','upload')
                """,
                (job_id, ["drums"], status, owner),
            )
    return job_id


def _row(job_id: str) -> tuple:
    with psycopg.connect(DB) as c:
        return c.execute(
            "SELECT status, error_code, attempts FROM jobs WHERE id=%s", (job_id,)
        ).fetchone()


def _markers(job_id: str) -> list[dict]:
    with psycopg.connect(DB) as c:
        rows = c.execute(
            "SELECT stage, phase, detail FROM job_events WHERE job_id=%s"
            " AND detail ? 'auto_retry_until'",
            (job_id,),
        ).fetchall()
    return [{"stage": r[0], "phase": r[1], "detail": r[2]} for r in rows]


def _clear_queue() -> None:
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET status='failed' WHERE status IN ('queued','downloading')")


def _expire_marker(job_id: str) -> None:
    """Move the hold into the past, as if the delay had elapsed."""
    with psycopg.connect(DB) as c:
        c.execute(
            "UPDATE job_events SET detail = jsonb_set(detail, '{auto_retry_until}',"
            " to_jsonb(now() - interval '1 second'))"
            " WHERE job_id=%s AND detail ? 'auto_retry_until'",
            (job_id,),
        )


@pytest.fixture
def db(monkeypatch):
    if not DB:
        pytest.skip("DATABASE_URL not set")
    monkeypatch.setattr(pipeline, "DATABASE_URL", DB)
    monkeypatch.setenv("AUTO_RETRY_DELAY_SECONDS", "900")
    _clear_queue()
    yield
    _clear_queue()


# ── scheduling ──────────────────────────────────────────────────────────────────────────────


@needs_db
@pytest.mark.parametrize("code", ["DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT"])
@pytest.mark.parametrize("stage", ["downloading", "separating", "extracting", "uploading"])
def test_blocked_link_job_is_requeued_once_with_a_held_marker(db, code, stage):
    job_id = _seed(stage)
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, code)) is True
    status, error_code, attempts = _row(job_id)
    assert (status, error_code, attempts) == ("queued", None, 0)
    marks = _markers(job_id)
    assert len(marks) == 1
    assert marks[0]["stage"] == "downloading" and marks[0]["phase"] == "failed"
    assert marks[0]["detail"]["error_code"] == code
    with psycopg.connect(DB) as c:
        held = c.execute(
            "SELECT (detail->>'auto_retry_until')::timestamptz - now() FROM job_events"
            " WHERE job_id=%s AND detail ? 'auto_retry_until'",
            (job_id,),
        ).fetchone()[0]
    assert 890 <= held.total_seconds() <= 900


@needs_db
def test_requeue_refreshes_updated_at(db):
    """updated_at is the clock of the web stall panel and the fair-turn window."""
    job_id = _seed("downloading")
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET updated_at = now() - interval '2 hours' WHERE id=%s", (job_id,))
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is True
    with psycopg.connect(DB) as c:
        fresh = c.execute(
            "SELECT updated_at > now() - interval '1 minute' FROM jobs WHERE id=%s", (job_id,)
        ).fetchone()[0]
    assert fresh


@needs_db
def test_the_delay_comes_from_the_env(db, monkeypatch):
    monkeypatch.setenv("AUTO_RETRY_DELAY_SECONDS", "120")
    job_id = _seed("downloading")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is True
    with psycopg.connect(DB) as c:
        held = c.execute(
            "SELECT (detail->>'auto_retry_until')::timestamptz - now() FROM job_events"
            " WHERE job_id=%s AND detail ? 'auto_retry_until'",
            (job_id,),
        ).fetchone()[0]
    assert 110 <= held.total_seconds() <= 120


@needs_db
def test_only_once_a_second_block_is_not_requeued(db):
    job_id = _seed("downloading")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is True
    with psycopg.connect(DB) as c:  # the retry run claims it again
        c.execute("UPDATE jobs SET status='downloading' WHERE id=%s", (job_id,))
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is False
    assert _row(job_id)[0] == "downloading"
    assert len(_markers(job_id)) == 1


@needs_db
@pytest.mark.parametrize(
    "code",
    [
        "FETCH_PROXY_FAILED",
        "DOWNLOAD_PRIVATE",
        "DOWNLOAD_INVALID_URL",
        "DOWNLOAD_AGE_RESTRICTED",
        "SEPARATION_FAILED",
        "UPLOAD_FAILED",
        "INTERNAL_ERROR",
        "RATE_LIMITED",
    ],
)
def test_other_codes_are_never_requeued(db, code):
    job_id = _seed("downloading")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, code)) is False
    assert _row(job_id)[0] == "downloading"
    assert _markers(job_id) == []


@needs_db
def test_an_upload_job_is_never_requeued(db):
    job_id = _seed("downloading", input_kind="upload")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_TIMEOUT")) is False
    assert _row(job_id)[0] == "downloading"
    assert _markers(job_id) == []


@needs_db
@pytest.mark.parametrize("status", ["done", "failed", "queued"])
def test_a_job_not_in_flight_is_never_moved(db, status):
    job_id = _seed(status)
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is False
    assert _row(job_id)[0] == status
    assert _markers(job_id) == []


@needs_db
def test_off_when_the_delay_is_zero(db, monkeypatch):
    monkeypatch.setenv("AUTO_RETRY_DELAY_SECONDS", "0")
    job_id = _seed("downloading")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is False
    assert _row(job_id)[0] == "downloading"
    assert _markers(job_id) == []


@needs_db
def test_a_db_error_falls_back_to_failing(db, monkeypatch):
    monkeypatch.setattr(pipeline, "DATABASE_URL", "postgresql://nobody@127.0.0.1:1/none")
    assert (
        asyncio.run(pipeline._schedule_auto_retry(str(uuid.uuid4()), "DOWNLOAD_BLOCKED")) is False
    )


# ── the claim query honours the hold ────────────────────────────────────────────────────────


def _claim_one() -> str | None:
    with psycopg.connect(DB) as c:
        row = c.execute(consumer.CLAIM_SQL).fetchone()
    return str(row[0]) if row else None


@needs_db
def test_a_held_job_is_not_claimed_until_its_hold_passes(db):
    job_id = _seed("downloading")
    assert asyncio.run(pipeline._schedule_auto_retry(job_id, "DOWNLOAD_BLOCKED")) is True
    assert _claim_one() is None
    assert _row(job_id)[0] == "queued"
    _expire_marker(job_id)
    assert _claim_one() == job_id
    assert _row(job_id)[0] == "downloading"


@needs_db
def test_a_held_job_takes_no_turn_from_its_owners_other_songs(db):
    """The owner's next song is claimed at turn 1 while the held one waits."""
    owner = f"auto-retry-owner-{uuid.uuid4().hex[:8]}"
    held = _seed("downloading", owner=owner)
    assert asyncio.run(pipeline._schedule_auto_retry(held, "DOWNLOAD_BLOCKED")) is True
    other_owner = _seed("queued", owner=f"auto-retry-other-{uuid.uuid4().hex[:8]}")
    mine = _seed("queued", owner=owner)
    # `held` oldest; `mine` older than `other_owner`. With the hold counted as a turn, `mine`
    # would be its owner's turn 2 and go after `other_owner`; with no turn taken it goes first.
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET created_at = now() - interval '3 minutes' WHERE id=%s", (held,))
        c.execute("UPDATE jobs SET created_at = now() - interval '2 minutes' WHERE id=%s", (mine,))
        c.execute(
            "UPDATE jobs SET created_at = now() - interval '1 minute' WHERE id=%s", (other_owner,)
        )
    assert _claim_one() == mine
    assert _claim_one() == other_owner
    assert _claim_one() is None
    assert _row(held)[0] == "queued"


# ── through the real pipeline ───────────────────────────────────────────────────────────────


def _rig(monkeypatch, errors: list[StemLoopsError]) -> list[str]:
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    monkeypatch.delenv("STUB_MODE", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_URL", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_FILE", raising=False)
    calls: list[str] = []

    def fake_download(url, job_id, cap, meta=None):
        calls.append(job_id)
        raise errors.pop(0)

    monkeypatch.setattr(pipeline, "download_audio", fake_download)
    return calls


@needs_db
@pytest.mark.parametrize("err", [DownloadBlockedError, DownloadTimeoutError])
def test_pipeline_requeues_on_the_first_block_and_fails_on_the_second(db, monkeypatch, err):
    calls = _rig(monkeypatch, [err("first"), err("second")])
    job_id = _seed("downloading")

    asyncio.run(pipeline._run_pipeline(job_id))  # returns: requeued, nothing failed
    assert _row(job_id)[:2] == ("queued", None)
    assert len(_markers(job_id)) == 1

    _expire_marker(job_id)
    assert _claim_one() == job_id
    with pytest.raises(err):
        asyncio.run(pipeline._run_pipeline(job_id))
    assert _row(job_id)[:2] == ("failed", err.error_code)
    assert calls == [job_id, job_id]


@needs_db
def test_pipeline_with_auto_retry_off_fails_on_the_first_block(db, monkeypatch):
    monkeypatch.setenv("AUTO_RETRY_DELAY_SECONDS", "0")
    _rig(monkeypatch, [DownloadBlockedError("only")])
    job_id = _seed("downloading")
    with pytest.raises(DownloadBlockedError):
        asyncio.run(pipeline._run_pipeline(job_id))
    assert _row(job_id)[:2] == ("failed", "DOWNLOAD_BLOCKED")
    assert _markers(job_id) == []


@needs_db
def test_a_video_that_does_not_exist_fails_at_once_and_says_so(db, monkeypatch):
    calls = _rig(monkeypatch, [VideoGoneError("gone")])
    job_id = _seed("downloading")
    with pytest.raises(VideoGoneError):
        asyncio.run(pipeline._run_pipeline(job_id))
    assert _row(job_id)[:2] == ("failed", "DOWNLOAD_BLOCKED")
    with psycopg.connect(DB) as c:
        said = c.execute("SELECT error_message_user FROM jobs WHERE id=%s", (job_id,)).fetchone()[0]
    assert said.startswith(VideoGoneError.user_message)
    assert _markers(job_id) == [] and calls == [job_id]


@needs_db
def test_consumer_leaves_a_requeued_job_queued(db, monkeypatch):
    """claim_and_run must not fail a job the pipeline put back (it returns, not raises)."""
    with psycopg.connect(DB) as c:
        c.execute(
            "INSERT INTO kill_switches(scope, enabled) VALUES ('spend_global', false) "
            "ON CONFLICT (scope) DO UPDATE SET enabled = false"
        )
    _rig(monkeypatch, [DownloadBlockedError("first")])
    monkeypatch.setattr(consumer, "DATABASE_URL", DB)
    job_id = _seed("queued")
    assert asyncio.run(consumer.claim_and_run()) is True
    assert _row(job_id)[:2] == ("queued", None)
    assert asyncio.run(consumer.claim_and_run()) is False  # held: nothing to claim
