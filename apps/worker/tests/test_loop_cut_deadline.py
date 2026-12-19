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


def test_production_default_restart_runs_when_nothing_is_injected(db, hang, monkeypatch):
    """No `restart=`: the wall branch must reach consumer._restart_process, after the close."""
    from worker import consumer

    seen = []

    def fake_restart_process():
        seen.append(dict(db.row))
        hang.set()

    monkeypatch.setattr(consumer, "_restart_process", fake_restart_process)
    # Backstop: if the restart is never called (the bug), free the thread so the test FAILS on
    # the assertion below instead of hanging asyncio.run's thread join.
    backstop = threading.Timer(1.0, hang.set)
    backstop.start()
    try:
        assert asyncio.run(loop_cutter.claim_and_cut(wall_seconds=0.05)) is True
    finally:
        backstop.cancel()
    assert seen == [{"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}]


@pytest.fixture
def logged(monkeypatch):
    out: list[tuple] = []
    monkeypatch.setattr(loop_cutter, "log_structured", lambda *a, **k: out.append((a, k)))
    return out


def test_wall_expiry_logs_the_timeout_at_error(db, hang, logged):
    restart, _ = _restart_recorder(hang)
    asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05))
    hits = [(a, k) for a, k in logged if a[1] == "loop_cut_wall_timeout"]
    assert len(hits) == 1
    assert hits[0][0][0] == "ERROR"
    assert hits[0][1]["request_id"] == REQ and hits[0][1]["budget_s"] == 0.05


def test_ordinary_failure_logs_loop_request_failed_at_error(db, monkeypatch, logged):
    def boom(_j):
        raise ValueError("bad wav")

    monkeypatch.setattr(loop_cutter, "_uncut_stems", boom)
    asyncio.run(loop_cutter.claim_and_cut(wall_seconds=5))
    hits = [(a, k) for a, k in logged if a[1] == "loop_request_failed"]
    assert len(hits) == 1 and hits[0][0][0] == "ERROR"
    assert hits[0][1]["error_type"] == "ValueError" and hits[0][1]["error"] == "bad wav"


# ── the drain budget (QA-63) ────────────────────────────────────────────────


@pytest.fixture
def drained(monkeypatch):
    drain.reset()
    monkeypatch.setenv("WORKER_DRAIN_SECONDS", "0.05")
    yield drain
    drain.reset()


def test_drain_budget_expiry_requeues_without_failing_or_restarting(db, hang, drained, logged):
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
    hits = [(a, k) for a, k in logged if a[1] == "loop_request_released_for_drain"]
    assert len(hits) == 1 and hits[0][0][0] == "WARN" and hits[0][1]["request_id"] == REQ
    assert not [1 for a, _k in logged if a[1] in ("loop_request_failed", "loop_cut_wall_timeout")]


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


def test_wall_expiry_during_unexpired_drain_fails_and_restarts(db, hang, drained, monkeypatch):
    monkeypatch.setenv("WORKER_DRAIN_SECONDS", "60")  # requested, budget nowhere near spent
    restart, calls = _restart_recorder(hang)

    async def run():
        drained.request("SIGTERM")
        return await loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)

    assert asyncio.run(run()) is True
    assert db.row == {"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}
    assert calls == [1]


def test_cut_raised_timeout_during_unexpired_drain_is_a_plain_fail(db, drained, monkeypatch):
    monkeypatch.setenv("WORKER_DRAIN_SECONDS", "60")

    async def boom(_j):
        drained.request("SIGTERM")
        raise TimeoutError("socket timed out")

    monkeypatch.setattr(loop_cutter, "_cut_request", boom)
    restart, calls = _restart_recorder()
    assert asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=60)) is True
    assert db.row == {"status": "failed", "code": "INTERNAL_ERROR", "loops": 0}
    assert calls == []


def test_restart_still_runs_when_the_close_raises(db, hang, monkeypatch):
    async def broken_close(*_a, **_k):
        raise RuntimeError("db blip")

    monkeypatch.setattr(loop_cutter, "_close_if_running", broken_close)
    restart, calls = _restart_recorder(hang)
    with pytest.raises(RuntimeError, match="db blip"):
        asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05))
    assert calls == [1]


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
    logged = []
    monkeypatch.setattr(loop_cutter, "log_structured", lambda *a, **k: logged.append((a, k)))
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", raw)
    assert loop_cutter._cut_wall_timeout() == 600.0
    assert logged == [(("WARN", "env_float_invalid"), {"name": "LOOP_CUT_WALL_SECONDS"})]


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


# ── mutant-driven additions ─────────────────────────────────────────────────


def test_nothing_queued_returns_false_and_cuts_nothing(db, monkeypatch):
    async def no_row(self, sql, params=None):
        return SimpleNamespace(fetchone=_none)

    async def _none():
        return None

    cut = []

    async def fake_cut(_j):
        cut.append(1)
        return 1

    monkeypatch.setattr(loop_cutter, "_cut_request", fake_cut)
    real_connect = db.connect

    def connect(*a, **k):
        conn_coro = real_connect(*a, **k)

        async def _c():
            conn = await conn_coro
            conn.execute = lambda sql, params=None: no_row(conn, sql, params)
            return conn

        return _c()

    monkeypatch.setattr(loop_cutter.psycopg.AsyncConnection, "connect", connect)
    assert asyncio.run(loop_cutter.claim_and_cut(wall_seconds=60)) is False
    assert cut == []
    assert db.row["status"] == "queued"


def test_cut_runs_inside_a_tmpdir_job_scope(db, monkeypatch):
    events = []

    class Scope:
        def __enter__(self):
            events.append("enter")

        def __exit__(self, *_e):
            events.append("exit")
            return False

    async def fake_cut(_j):
        events.append("cut")
        return 1

    monkeypatch.setattr(loop_cutter.tmpdirs, "job_scope", lambda: Scope())
    monkeypatch.setattr(loop_cutter, "_cut_request", fake_cut)
    asyncio.run(loop_cutter.claim_and_cut(wall_seconds=60))
    assert events == ["enter", "cut", "exit"]


def test_default_equal_to_stale_is_pulled_strictly_below(monkeypatch):
    monkeypatch.setattr(loop_cutter, "STALE_SECONDS", 600)  # == LOOP_CUT_WALL_DEFAULT
    assert loop_cutter._cut_wall_timeout() == 400.0


def test_blank_env_is_unset_not_invalid(monkeypatch):
    warned = []
    monkeypatch.setattr(loop_cutter, "log_structured", lambda *a, **k: warned.append(a))
    monkeypatch.setenv("LOOP_CUT_WALL_SECONDS", "   ")
    assert loop_cutter._cut_wall_timeout() == 600.0
    assert warned == []


# ---- #1023 R2 (fable): a cut that is only WAITING for the CPU gate must not restart ----
def test_gate_wait_past_the_wall_budget_requeues_and_does_not_restart(db, monkeypatch, logged):
    """The gate holder is a live job in another slot. Restarting would kill it; no thread of
    this cut is hung. The request goes back to 'queued' and nothing is cut."""
    from worker import pipeline

    monkeypatch.setattr(pipeline, "_CPU_GATE", asyncio.Semaphore(1))
    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda _j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda _j, _s: {"drums": "x.wav"})
    cuts: list[str] = []
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", lambda j, _p: cuts.append(j) or 1)
    restart, calls = _restart_recorder()

    async def scenario():
        async with pipeline._CPU_GATE:  # another slot's job is extracting
            return await loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)

    assert asyncio.run(scenario()) is True
    assert (db.row["status"], db.row["code"], calls, cuts) == ("queued", None, [], [])
    assert "loop_cut_gate_wait_timeout" in [a[1] for a, _k in logged]


def test_hung_decode_under_the_gate_still_fails_and_restarts(db, monkeypatch):
    """Once the gate is held the decode thread is real work: a hang there is still cut."""
    from worker import pipeline

    monkeypatch.setattr(pipeline, "_CPU_GATE", asyncio.Semaphore(1))
    release = threading.Event()
    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda _j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda _j, _s: {"drums": "x.wav"})
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", lambda _j, _p: release.wait(5) or 0)
    restart, calls = _restart_recorder(release)
    try:
        assert asyncio.run(loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)) is True
    finally:
        release.set()
    assert (db.row["status"], db.row["code"], len(calls)) == ("failed", "INTERNAL_ERROR", 1)


# ---- #1023 R3 (fable): the gate-wait mark must not leak into the next cut on the same task ----
def test_gate_wait_mark_does_not_leak_into_the_next_cut(db, monkeypatch):
    """poll_loop calls claim_and_cut from one task, so the context variable outlives a call.
    After a gate-wait requeue, a later cut whose stem download hangs must still fail + restart."""
    from worker import pipeline

    monkeypatch.setattr(pipeline, "_CPU_GATE", asyncio.Semaphore(1))
    release = threading.Event()
    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda _j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda _j, _s: {"drums": "x.wav"})
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", lambda _j, _p: 1)
    restart, calls = _restart_recorder(release)

    async def scenario():
        async with pipeline._CPU_GATE:  # first pass: only waiting for the gate
            await loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)
        first = (db.row["status"], list(calls))
        monkeypatch.setattr(loop_cutter, "_download_stems", lambda _j, _s: release.wait(5) or {})
        await loop_cutter.claim_and_cut(restart=restart, wall_seconds=0.05)  # second: hung thread
        return first

    try:
        assert asyncio.run(scenario()) == ("queued", [])
    finally:
        release.set()
    assert (db.row["status"], db.row["code"], len(calls)) == ("failed", "INTERNAL_ERROR", 1)
