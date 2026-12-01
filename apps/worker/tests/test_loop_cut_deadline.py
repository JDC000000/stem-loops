"""Issue #670: the loop cut has a wall-clock deadline.

No Postgres needed: `psycopg.AsyncConnection.connect` is replaced by an in-memory fake that
understands exactly the three statements loop_cutter issues (claim, close, close-if-running),
including the `AND status='running'` guard. Nothing here asserts a wall-clock upper bound; the
deadline is injected tiny and the hung "download" blocks on an Event that the fake restart hook
(and teardown) releases, so there is no sleep race.
"""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest

from worker import loop_cutter
from worker.shutdown import drain

REQ, JOB = "11111111-0000-4000-8000-000000000001", "22222222-0000-4000-8000-000000000002"


class FakeDB:
    def __init__(self):
        self.row = {"status": "queued", "code": None, "loops": None}
        self.statements: list[str] = []

    def connect(self, *_a, **_k):
        db = self

        class Conn:
            async def __aenter__(self_):
                return self_

            async def __aexit__(self_, *_e):
                return False

            async def commit(self_):
                return None

            async def execute(self_, sql, params=None):
                db.statements.append(sql)
                if "SET status='running'" in sql:
                    db.row["status"] = "running"

                    async def fetchone():
                        return (REQ, JOB)

                    return SimpleNamespace(fetchone=fetchone)
                if "UPDATE loop_requests SET status=%s" in sql:
                    if "AND status='running'" in sql and db.row["status"] != "running":
                        return None
                    status, loops, code, _id = params
                    db.row.update(status=status, loops=loops, code=code)
                    return None
                raise AssertionError(f"unexpected SQL: {sql}")

        async def _connect():
            return Conn()

        return _connect()


@pytest.fixture
def db(monkeypatch):
    fake = FakeDB()
    monkeypatch.setattr(loop_cutter.psycopg.AsyncConnection, "connect", fake.connect)
    monkeypatch.setattr(loop_cutter.sentry_sdk, "capture_exception", lambda *_a, **_k: None)
    monkeypatch.delenv("LOOP_CUT_WALL_SECONDS", raising=False)
    return fake


@pytest.fixture
def hang(monkeypatch):
    """A download that blocks until released. Released by the restart hook and at teardown."""
    gate = threading.Event()
    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda _j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda _j, _s: gate.wait() or {})
    yield gate
    gate.set()


def _restart_recorder(gate=None):
    calls: list[int] = []

    def restart():
        calls.append(1)
        if gate is not None:
            gate.set()  # let the stuck thread finish so asyncio.run can shut down

    return restart, calls


# ── the deadline ────────────────────────────────────────────────────────────


def test_hung_download_closes_failed_internal_error_and_restarts(db, hang):
    restart, calls = _restart_recorder(hang)
    assert asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)) is True
    assert db.row == {"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}
    assert calls == [1]


def test_timeout_does_not_overwrite_a_request_the_reaper_already_closed(db, monkeypatch, hang):
    def reaped_then_uncut(_j):
        db.row.update(status="failed", code="REAPED", loops=None)
        return ["drums"]

    monkeypatch.setattr(loop_cutter, "_uncut_stems", reaped_then_uncut)
    restart, calls = _restart_recorder(hang)
    asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05))
    assert db.row == {"status": "failed", "code": "REAPED", "loops": None}
    assert calls == [1]  # still restarts: the thread is hung either way


def test_restart_runs_after_the_request_is_closed(db, hang):
    seen = []

    def restart():
        seen.append(dict(db.row))
        hang.set()

    asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05))
    assert seen == [{"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}]


def test_default_restart_is_the_consumer_hook(monkeypatch):
    from worker import consumer

    called = []
    monkeypatch.setattr(consumer, "_restart_process", lambda: called.append(1))
    loop_cutter._default_restart()
    assert called == [1]


# ── the drain budget (QA-63) ────────────────────────────────────────────────


@pytest.fixture
def drained(monkeypatch):
    drain.reset()
    monkeypatch.setenv("WORKER_DRAIN_SECONDS", "0.05")
    yield drain
    drain.reset()


def test_drain_budget_expiry_requeues_without_failing_or_restarting(db, hang, drained):
    restart, calls = _restart_recorder(hang)

    async def run():
        asyncio.get_running_loop().call_later(0.02, drained.request, "SIGTERM")
        try:
            return await loop_cutter.claim_and_cut(restart=restart, wall_seconds=60)
        finally:
            hang.set()  # free the stuck thread, else asyncio.run waits 300 s to join it

    assert asyncio.run(run()) is True
    assert db.row == {"status": "queued", "code": None, "loops": 0}
    assert calls == []  # the process is exiting anyway; no wall-timeout restart


def test_drain_requeue_does_not_overwrite_a_closed_request(db, monkeypatch, hang, drained):
    def reaped_then_uncut(_j):
        db.row.update(status="failed", code="REAPED", loops=None)
        return ["drums"]

    monkeypatch.setattr(loop_cutter, "_uncut_stems", reaped_then_uncut)

    async def run():
        asyncio.get_running_loop().call_later(0.02, drained.request, "SIGTERM")
        try:
            return await loop_cutter.claim_and_cut(wall_seconds=60)
        finally:
            hang.set()

    asyncio.run(run())
    assert db.row == {"status": "failed", "code": "REAPED", "loops": None}


def test_cut_finishing_inside_the_drain_budget_is_done(db, monkeypatch, drained):
    async def fake_cut(_j):
        drained.request("SIGTERM")
        return 3

    monkeypatch.setattr(loop_cutter, "_cut_request", fake_cut)
    assert asyncio.run(loop_cutter.claim_and_cut(wall_seconds=60)) is True
    assert db.row == {"status": "done", "code": None, "loops": 3}


# ── unchanged behaviour ─────────────────────────────────────────────────────


def test_normal_cut_closes_done_and_does_not_restart(db, monkeypatch):
    async def fake_cut(_j):
        return 7

    monkeypatch.setattr(loop_cutter, "_cut_request", fake_cut)
    restart, calls = _restart_recorder()
    assert asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=60)) is True
    assert db.row == {"status": "done", "code": None, "loops": 7}
    assert calls == []


@pytest.mark.parametrize("exc", [RuntimeError("boom"), TimeoutError("socket timed out")])
def test_ordinary_exception_fails_without_restart(db, monkeypatch, exc):
    async def boom(_j):
        raise exc

    monkeypatch.setattr(loop_cutter, "_cut_request", boom)
    restart, calls = _restart_recorder()
    assert asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=60)) is True
    assert db.row == {"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}
    assert calls == []
    # the plain close, not the guarded one, as before
    assert not any("AND status='running'" in s for s in db.statements)


# ── the budget ──────────────────────────────────────────────────────────────


def test_default_budget_is_600_and_below_stale():
    assert loop_cutter.LOOP_CUT_WALL_DEFAULT == 600.0
    assert loop_cutter.STALE_SECONDS == 900
    assert loop_cutter._cut_wall_timeout() == 600.0 < loop_cutter.STALE_SECONDS


def test_claim_and_cut_uses_the_default_budget_when_nothing_injected(db, monkeypatch):
    budgets = []
    real = asyncio.timeout

    def rec(delay):
        budgets.append(delay)
        return real(delay)

    monkeypatch.setattr(
        loop_cutter, "asyncio", SimpleNamespace(timeout=rec, to_thread=asyncio.to_thread)
    )

    async def fake_cut(_j):
        return 0

    monkeypatch.setattr(loop_cutter, "_cut_request", fake_cut)
    asyncio.run(loop_cutter.claim_and_cut())
    assert budgets == [600.0]


@pytest.mark.parametrize(
    "raw", ["abc", "0", "-5", "inf", "-inf", "nan", "900", "901", "1e9", "0.0"]
)
def test_invalid_or_out_of_range_env_falls_back(monkeypatch, raw):
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", raw)
    assert loop_cutter._cut_wall_timeout() == 600.0


@pytest.mark.parametrize("raw,want", [("42", 42.0), (" 120 ", 120.0), ("899", 899.0), ("", 600.0)])
def test_valid_env_is_honoured(monkeypatch, raw, want):
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", raw)
    assert loop_cutter._cut_wall_timeout() == want


def test_budget_stays_below_a_lowered_stale_threshold(monkeypatch):
    monkeypatch.setattr(loop_cutter, "STALE_SECONDS", 300)
    assert loop_cutter._cut_wall_timeout() == 200.0 < 300
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", "400")
    assert loop_cutter._cut_wall_timeout() == 200.0
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", "250")
    assert loop_cutter._cut_wall_timeout() == 250.0
