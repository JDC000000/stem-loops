"""#697: the reaper retries refunds that errored after a job's failure committed. Offline.

fail_job commits the failure, then refunds in a second transaction; one DB blip there left the
credit kept forever. reaper._retry_failed_refunds re-runs refund_if_owed (and the isolated
allowance restore) for recently failed, unrefunded jobs, each in its own savepoint, and never
raises. Fakes only; the real-DB behaviour of REFUND_SQL is pinned by test_refund_reaped_jobs.py.
"""

from __future__ import annotations

import asyncio
import inspect
import json

import pytest

from worker import job_failure, reaper


class Boom(Exception):
    pass


class _Cur:
    def __init__(self, rows):
        self.rows = rows

    async def fetchall(self):
        return self.rows

    async def fetchone(self):
        return self.rows[0] if self.rows else None


class _Tx:
    def __init__(self, conn):
        self.conn = conn

    async def __aenter__(self):
        self.conn.log.append("savepoint")
        return self

    async def __aexit__(self, et, ev, tb):
        self.conn.log.append("release" if et is None else "rollback_to")
        return False


class _Conn:
    def __init__(self, ids, select_error=None, commit_error=None):
        self.ids = ids
        self.select_error = select_error
        self.commit_error = commit_error
        self.log: list[str] = []
        self.selects: list[tuple[str, dict]] = []

    async def execute(self, sql, params=None):
        self.selects.append((sql, params))
        if self.select_error:
            raise self.select_error
        return _Cur([(i,) for i in self.ids])

    def transaction(self):
        return _Tx(self)

    async def commit(self):
        self.log.append("commit")
        if self.commit_error:
            raise self.commit_error

    async def rollback(self):
        self.log.append("rollback")


@pytest.fixture
def captured(monkeypatch):
    sent: list[BaseException] = []
    monkeypatch.setattr(reaper.sentry_sdk, "capture_exception", sent.append)
    return sent


def _events(capsys) -> list[dict]:
    return [json.loads(line) for line in capsys.readouterr().err.splitlines() if line]


def _patch(monkeypatch, refund, restore=None):
    async def default_restore(conn, job_id, *, stage):
        conn.log.append(f"restore:{job_id}:{stage}")

    monkeypatch.setattr(reaper, "refund_if_owed", refund)
    monkeypatch.setattr(reaper, "restore_allowance_isolated", restore or default_restore)


def test_each_job_is_refunded_and_restored_in_its_own_savepoint(monkeypatch, captured):
    conn = _Conn(["a", "b"])

    async def refund(c, job_id):
        c.log.append(f"refund:{job_id}")
        return True

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (2, 2)
    assert conn.log == [
        "savepoint", "refund:a", "restore:a:reaper_refund_retry", "release",
        "savepoint", "refund:b", "restore:b:reaper_refund_retry", "release",
        "commit",
    ]  # fmt: skip
    assert captured == []


def test_only_refunds_this_call_made_are_counted(monkeypatch):
    conn = _Conn(["a", "b", "c"])

    async def refund(c, job_id):
        return job_id != "b"

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (3, 2)


def test_one_job_raising_is_logged_sentried_and_does_not_stop_the_rest(
    monkeypatch, captured, capsys
):
    conn = _Conn(["a", "b"])

    async def refund(c, job_id):
        if job_id == "a":
            raise Boom("blip")
        return True

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (2, 1)
    assert len(captured) == 1 and isinstance(captured[0], Boom)
    (ev,) = _events(capsys)
    assert ev["level"] == "ERROR" and ev["event"] == "reaper_refund_retry_error"
    assert json.loads(ev["detail"])["job_id"] == "a"
    # a's savepoint rolled back, b's released, and the batch still committed
    assert conn.log == ["savepoint", "rollback_to", "savepoint", "restore:b:reaper_refund_retry",
                        "release", "commit"]  # fmt: skip


def test_select_error_never_raises_and_rolls_back(monkeypatch, captured, capsys):
    conn = _Conn([], select_error=Boom("select"))
    _patch(monkeypatch, None)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (0, 0)
    assert conn.log == ["rollback"]
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_refund_retry_error"


def test_commit_error_never_raises_and_reports_nothing_refunded(monkeypatch, captured):
    conn = _Conn(["a"], commit_error=Boom("commit"))

    async def refund(c, job_id):
        return True

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (1, 0)
    assert len(captured) == 1


def test_select_is_bounded_and_keyed_on_the_refund_row(monkeypatch):
    conn = _Conn([])
    _patch(monkeypatch, None)
    asyncio.run(reaper._retry_failed_refunds(conn))
    ((sql, params),) = conn.selects
    assert params["limit"] == 50 and params["window"] == "7 days"
    assert params["provider"] == "worker_job_failed"
    assert params["our_fault_codes"] == list(job_failure.OUR_FAULT_CODES)
    assert params["never_refunded_codes"] == list(job_failure.NEVER_REFUNDED_CODES)
    for frag in (
        "j.status = 'failed'",
        "j.updated_at > now() - %(window)s::interval",
        "JOIN credit_consumption cc",
        "NOT EXISTS",
        "ca.provider_event_id = cc.job_id::text",
        "LIMIT %(limit)s",
        "j.replicate_prediction_id IS NULL",
        "<> ALL(%(never_refunded_codes)s)",
    ):
        assert frag in sql


def test_reap_stale_jobs_runs_the_sweep_last_and_reports_it(monkeypatch, capsys):
    class _C:
        def __init__(self):
            self.n = 0

        async def execute(self, sql, params=None):
            return _Cur([])

        async def commit(self):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

    async def connect(url):
        return _C()

    async def sweep(conn):
        return 4, 3

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    result = asyncio.run(reaper.reap_stale_jobs())
    assert result == {"requeued": 0, "failed": 0, "expired_queued": 0, "refund_retried": 3}
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_swept"
    assert json.loads(ev["detail"])["refund_retried"] == 3


def test_reap_stale_jobs_stays_silent_when_nothing_happened(monkeypatch, capsys):
    class _C:
        async def execute(self, sql, params=None):
            return _Cur([])

        async def commit(self):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

    async def connect(url):
        return _C()

    async def sweep(conn):
        return 0, 0

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    assert asyncio.run(reaper.reap_stale_jobs())["refund_retried"] == 0
    assert _events(capsys) == []


def test_fail_job_docstring_no_longer_claims_it_retries_itself():
    doc = inspect.getdoc(job_failure.fail_job)
    assert "so a refund that errored earlier is retried" not in doc
    assert "_retry_failed_refunds" in doc
