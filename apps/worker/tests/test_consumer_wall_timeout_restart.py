"""Issue #672: consumer.claim_and_run must restart the process after a wall timeout even if
mark_failed raises (a DB blip). DB-free: the claim, the brake, the pipeline and mark_failed are
all faked, so this runs without DATABASE_URL."""

from __future__ import annotations

import asyncio

import pytest

from worker import consumer


class _Cursor:
    async def fetchone(self):
        return ("job-1",)


class _Conn:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, *a, **k):
        return _Cursor()

    async def commit(self):
        return None


@pytest.fixture
def events(monkeypatch) -> list[str]:
    """Ordered record of mark_failed / restart calls; claim and brake are faked."""
    log: list[str] = []

    async def connect(*a, **k):
        return _Conn()

    class _Brake:
        engaged = False

    async def brake(_url):
        return _Brake()

    monkeypatch.setattr(consumer.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(consumer, "brake_state", brake)
    monkeypatch.setattr(consumer, "_restart_process", lambda: log.append("restart"))
    monkeypatch.setenv("JOB_WALL_TIMEOUT_SECONDS", "0.05")
    return log


def _hang(monkeypatch) -> None:
    async def hung(job_id: str) -> None:
        await asyncio.sleep(5)  # bounded: a regression fails instead of hanging

    monkeypatch.setattr(consumer, "run_pipeline", hung)


def test_restart_runs_even_when_mark_failed_raises(events, monkeypatch):
    _hang(monkeypatch)

    async def boom(*a, **k):
        events.append("mark_failed")
        raise ConnectionError("db blip")

    monkeypatch.setattr(consumer, "mark_failed", boom)
    with pytest.raises(ConnectionError):
        asyncio.run(consumer.claim_and_run())
    assert events == ["mark_failed", "restart"]
    assert events.count("restart") == 1


def test_normal_wall_timeout_restarts_once_after_mark_failed(events, monkeypatch):
    _hang(monkeypatch)

    async def ok(job_id, code, msg):
        events.append(f"mark_failed:{code}:{msg == consumer.JOB_WALL_TIMEOUT_MESSAGE}")

    monkeypatch.setattr(consumer, "mark_failed", ok)
    assert asyncio.run(consumer.claim_and_run()) is True
    assert events == ["mark_failed:INTERNAL_ERROR:True", "restart"]


def test_a_pipeline_raised_timeout_fails_the_job_without_restarting(events, monkeypatch):
    async def socket_timeout(job_id: str) -> None:
        raise TimeoutError("timed out")

    async def ok(job_id, code, msg):
        events.append("mark_failed")

    monkeypatch.setattr(consumer, "run_pipeline", socket_timeout)
    monkeypatch.setattr(consumer, "mark_failed", ok)
    assert asyncio.run(consumer.claim_and_run()) is True
    assert events == ["mark_failed"]
