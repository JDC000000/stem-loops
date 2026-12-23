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
import re
import sqlite3
from datetime import UTC, datetime, timedelta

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


class _Clock:
    """J-6: the injectable clock the retry sweeps' report throttle reads."""

    def __init__(self, now: float = 1000.0):
        self.now = now

    def __call__(self) -> float:
        return self.now


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    c = _Clock()
    monkeypatch.setattr(reaper, "_clock", c)
    return c


@pytest.fixture(autouse=True)
def refund_reported(monkeypatch):
    reported = reaper._ReportMap()
    monkeypatch.setattr(reaper, "_refund_retry_reported", reported)
    return reported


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
            raise Boom("b" * 500)
        return True

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (2, 1)
    assert len(captured) == 1 and isinstance(captured[0], Boom)
    (ev,) = _events(capsys)
    assert ev["level"] == "ERROR" and ev["event"] == "reaper_refund_retry_error"
    assert json.loads(ev["detail"])["job_id"] == "a"
    assert json.loads(ev["detail"])["error"] == "b" * 200  # cut to 200 chars
    # a's savepoint rolled back, b's released, and the batch still committed
    assert conn.log == ["savepoint", "rollback_to", "savepoint", "restore:b:reaper_refund_retry",
                        "release", "commit"]  # fmt: skip


def test_select_error_never_raises_and_rolls_back(monkeypatch, captured, capsys):
    conn = _Conn([], select_error=Boom("s" * 500))
    _patch(monkeypatch, None)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (0, 0)
    assert conn.log == ["rollback"]
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_refund_retry_error" and ev["level"] == "ERROR"
    detail = json.loads(ev["detail"])
    assert detail["job_id"] is None and detail["error"] == "s" * 200


def test_commit_error_never_raises_and_reports_nothing_refunded(monkeypatch, captured, capsys):
    conn = _Conn(["a"], commit_error=Boom("c" * 500))

    async def refund(c, job_id):
        return True

    _patch(monkeypatch, refund)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (1, 0)
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_refund_retry_error" and ev["level"] == "ERROR"
    detail = json.loads(ev["detail"])
    assert detail["job_id"] is None and detail["error"] == "c" * 200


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
        "ORDER BY j.id::text = ANY(%(reported)s), j.updated_at DESC, j.id",
    ):
        assert frag in sql
    assert params["reported"] == []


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

    async def restore_sweep(conn):
        return 5, 2

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    monkeypatch.setattr(reaper, "_retry_failed_restores", restore_sweep)
    result = asyncio.run(reaper.reap_stale_jobs())
    assert result == {
        "requeued": 0,
        "failed": 0,
        "expired_queued": 0,
        "refund_retried": 3,
        "allowance_restore_retried": 2,
    }
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_swept"
    assert json.loads(ev["detail"])["refund_retried"] == 3
    assert json.loads(ev["detail"])["allowance_restore_retried"] == 2


@pytest.mark.parametrize(("refunds", "restores"), [(1, 0), (0, 1)])
def test_reap_stale_jobs_reports_when_only_one_sweep_did_something(
    monkeypatch, capsys, refunds, restores
):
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
        return refunds, refunds

    async def restore_sweep(conn):
        return restores, restores

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    monkeypatch.setattr(reaper, "_retry_failed_restores", restore_sweep)
    asyncio.run(reaper.reap_stale_jobs())
    (ev,) = _events(capsys)
    detail = json.loads(ev["detail"])
    assert (detail["refund_retried"], detail["allowance_restore_retried"]) == (refunds, restores)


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


# --- behavioural pins for the sweep SELECT, the connection lifecycle and the rollback guard ---


def _pg_to_sqlite(sql: str, params: dict) -> tuple[str, dict]:
    """Run the real _REFUND_RETRY_SELECT text on SQLite: only the three Postgres-only idioms
    it uses are rewritten (ANY/ALL over a bound list, ::casts, now() - interval). Anything left
    over fails loudly, so the stand-in cannot silently stop executing the real predicate."""
    bound: dict = {}

    def expand(op):
        def sub(m):
            name = m.group(1)
            names = []
            for i, v in enumerate(params[name]):
                bound[f"{name}_{i}"] = v
                names.append(f":{name}_{i}")
            return f"{op} ({', '.join(names)})"

        return sub

    sql = re.sub(r"=\s*ANY\(%\((\w+)\)s\)", expand("IN"), sql)
    sql = re.sub(r"<>\s*ALL\(%\((\w+)\)s\)", expand("NOT IN"), sql)
    sql = re.sub(r"now\(\)\s*-\s*%\(window\)s::interval", ":cutoff", sql)
    sql = sql.replace("::text", "")
    sql = re.sub(r"%\((\w+)\)s", r":\1", sql)
    assert "::" not in sql and "now()" not in sql and "ANY(" not in sql and "ALL(" not in sql
    assert params["window"] == "7 days"
    cutoff = datetime.now(UTC) - timedelta(days=7)
    bound["cutoff"] = cutoff.strftime("%Y-%m-%d %H:%M:%S")
    bound["provider"] = params["provider"]
    bound["limit"] = params["limit"]
    return sql, bound


class _SqlConn(_Conn):
    """A connection whose execute() really evaluates the SELECT against seeded tables."""

    def __init__(self, db):
        super().__init__([])
        self.db = db

    async def execute(self, sql, params=None):
        self.selects.append((sql, params))
        q, bound = _pg_to_sqlite(sql, params)
        return _Cur([tuple(r) for r in self.db.execute(q, bound).fetchall()])


def _ago(**kw) -> str:
    t = datetime.now(UTC) - timedelta(**kw)
    return t.strftime("%Y-%m-%d %H:%M:%S")


def _seed():
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE jobs (id TEXT, status TEXT, error_code TEXT,
                           replicate_prediction_id TEXT, updated_at TEXT);
        CREATE TABLE credit_consumption (job_id TEXT);
        CREATE TABLE credit_adjustments (provider TEXT, provider_event_id TEXT);
        """)

    def job(jid, status="failed", code=None, pred=None, ago=None, cc=True, refunded=False):
        db.execute(
            "INSERT INTO jobs VALUES (?,?,?,?,?)",
            (jid, status, code, pred, _ago(**(ago or {"hours": 1}))),
        )
        if cc:
            db.execute("INSERT INTO credit_consumption VALUES (?)", (jid,))
        if refunded:
            db.execute("INSERT INTO credit_adjustments VALUES (?,?)", (reaper.REFUND_PROVIDER, jid))

    # owed (must be selected), with distinct ages so the order is observable
    job("ours_paid_old", code="SEPARATION_FAILED", pred="p", ago={"days": 3})
    job("ours_paid_new", code="UPLOAD_FAILED", pred="p", ago={"minutes": 5})
    job("no_pred_userfault", code="BAD_AUDIO", pred=None, ago={"hours": 2})
    job("no_pred_nocode", code=None, pred=None, ago={"days": 1})
    # never owed / not candidates
    job("user_paid", code="EXTRACTION_FAILED", pred="p")
    job("too_long", code="UPLOAD_TOO_LONG", pred=None)
    job("done", status="done", code=None, pred=None)
    job("running", status="separating", code=None, pred=None)
    job("outside_window", code="SEPARATION_FAILED", pred="p", ago={"days": 8})
    job("already_refunded", code="SEPARATION_FAILED", pred="p", refunded=True)
    job("link_no_cc", code="SEPARATION_FAILED", pred="p", cc=False)
    return db


def test_select_picks_exactly_the_owed_unrefunded_jobs_newest_first(monkeypatch):
    seen: list[str] = []

    async def refund(c, job_id):
        seen.append(job_id)
        return True

    _patch(monkeypatch, refund)
    conn = _SqlConn(_seed())
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (4, 4)
    assert seen == ["ours_paid_new", "no_pred_userfault", "no_pred_nocode", "ours_paid_old"]


def test_select_limit_keeps_the_newest_candidates(monkeypatch):
    seen: list[str] = []

    async def refund(c, job_id):
        seen.append(job_id)
        return True

    _patch(monkeypatch, refund)
    monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 2)
    asyncio.run(reaper._retry_failed_refunds(_SqlConn(_seed())))
    assert seen == ["ours_paid_new", "no_pred_userfault"]


class _OpenTrackingConn:
    def __init__(self):
        self.open = False

    async def execute(self, sql, params=None):
        return _Cur([])

    async def commit(self):
        pass

    async def __aenter__(self):
        self.open = True
        return self

    async def __aexit__(self, *a):
        self.open = False
        return False


def test_sweep_runs_while_the_connection_is_still_open(monkeypatch):
    conn = _OpenTrackingConn()
    calls: list[tuple[object, bool]] = []

    async def connect(url):
        return conn

    async def sweep(c):
        calls.append((c, c.open))
        return 0, 0

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    asyncio.run(reaper.reap_stale_jobs())
    assert calls == [(conn, True)]
    assert conn.open is False


def test_rollback_failure_on_a_lost_connection_does_not_escape(monkeypatch, captured):
    class _Lost(_Conn):
        async def rollback(self):
            self.log.append("rollback")
            raise Boom("connection lost")

    conn = _Lost([], select_error=Boom("select"))
    _patch(monkeypatch, None)
    assert asyncio.run(reaper._retry_failed_refunds(conn)) == (0, 0)
    assert conn.log == ["rollback"]
    assert len(captured) == 1 and str(captured[0]) == "select"  # rollback error not re-reported


def test_sweep_runs_after_the_last_commit_and_before_the_connection_closes(monkeypatch):
    """The sweep must not share a transaction with the expired-queued failures and refunds: if
    its SELECT errors, _safe_rollback would throw that work away (C-06). Order is pinned."""
    order: list[str] = []

    class _C:
        async def execute(self, sql, params=None):
            order.append("execute")
            return _Cur([])

        async def commit(self):
            order.append("commit")

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            order.append("close")
            return False

    async def connect(url):
        return _C()

    async def sweep(conn):
        order.append("sweep")
        return 0, 0

    async def restore_sweep(conn):
        order.append("restore_sweep")
        return 0, 0

    monkeypatch.setattr(reaper.psycopg.AsyncConnection, "connect", connect)
    monkeypatch.setattr(reaper, "_retry_failed_refunds", sweep)
    monkeypatch.setattr(reaper, "_retry_failed_restores", restore_sweep)
    asyncio.run(reaper.reap_stale_jobs())
    assert order == [
        "execute", "commit", "execute", "commit", "execute", "commit", "sweep", "restore_sweep",
        "close",
    ]  # fmt: skip


_MSG = "".join(f"{i:03d}" for i in range(200))  # 600 chars, no two 200-char windows equal


def test_error_is_cut_from_the_front_on_every_branch(monkeypatch, captured, capsys):
    async def refund(c, job_id):
        if job_id == "a":
            raise Boom(_MSG)
        return True

    _patch(monkeypatch, refund)
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    asyncio.run(reaper._retry_failed_refunds(_Conn([], select_error=Boom(_MSG))))
    asyncio.run(reaper._retry_failed_refunds(_Conn(["b"], commit_error=Boom(_MSG))))
    evs = _events(capsys)
    assert [json.loads(e["detail"])["error"] for e in evs] == [_MSG[:200]] * 3


@pytest.mark.parametrize("where", ["select", "job", "commit", "rollback"])
def test_cancellation_is_never_swallowed(monkeypatch, captured, where):
    class _C(_Conn):
        async def execute(self, sql, params=None):
            if where == "select":
                raise asyncio.CancelledError
            if where == "rollback":
                raise Boom("select")
            return _Cur([("a",)])

        async def commit(self):
            if where == "commit":
                raise asyncio.CancelledError

        async def rollback(self):
            raise asyncio.CancelledError

    async def refund(c, job_id):
        if where == "job":
            raise asyncio.CancelledError
        return True

    _patch(monkeypatch, refund)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(reaper._retry_failed_refunds(_C([])))
    assert len(captured) == (1 if where == "rollback" else 0)


# --- #699: the allowance-restore retry sweep (offline; real-DB pins in test_allowance_restore) ---


@pytest.fixture
def fresh_reported(monkeypatch):
    reported = reaper._ReportMap()
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reported)
    return reported


def _patch_restore(monkeypatch, fn):
    monkeypatch.setattr(reaper, "restore_allowance_if_owed", fn)


def test_restore_sweep_counts_only_restores_this_call_made(monkeypatch, captured, fresh_reported):
    conn = _Conn(["a", "b", "c"])

    async def restore(c, job_id):
        c.log.append(f"restore:{job_id}")
        return None if job_id == "b" else "allowance"

    _patch_restore(monkeypatch, restore)
    assert asyncio.run(reaper._retry_failed_restores(conn)) == (3, 2)
    assert conn.log == ["restore:a", "restore:b", "restore:c", "commit"]
    assert captured == []


def test_restore_sweep_select_is_bounded_and_keyed_on_the_unrestored_debit(
    monkeypatch, fresh_reported
):
    conn = _Conn([])
    _patch_restore(monkeypatch, None)
    asyncio.run(reaper._retry_failed_restores(conn))
    ((sql, params),) = conn.selects
    assert params == {
        "window": "7 days",
        "link_giveback_codes": ["DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT"],
        "link_giveback_window": "1 hour",
        "our_fault_codes": list(job_failure.OUR_FAULT_CODES),
        "never_refunded_codes": list(job_failure.NEVER_REFUNDED_CODES),
        "limit": 50,
        "reported": [],
    }
    for frag in (
        "JOIN job_allowance_debits d ON d.job_id = j.id",
        "j.status = 'failed'",
        "j.updated_at > now() - %(window)s::interval",
        "j.error_code IS NOT NULL",
        "j.error_code = ANY(%(our_fault_codes)s) OR " + job_failure.PRE_SEPARATION_UPLOAD_SQL,
        "d.restored_at IS NULL",
        "j.user_id = d.user_id",
        "ORDER BY j.id::text = ANY(%(reported)s), j.updated_at DESC, j.id",
        "LIMIT %(limit)s",
    ):
        assert frag in sql


def test_a_job_that_keeps_failing_is_reported_once_then_again_after_it_left(
    monkeypatch, captured, capsys, fresh_reported
):
    async def restore(c, job_id):
        if job_id == "a":
            raise Boom("r" * 500)
        return "trial"

    _patch_restore(monkeypatch, restore)
    for _ in range(3):
        assert asyncio.run(reaper._retry_failed_restores(_Conn(["a", "b"]))) == (2, 1)
    assert len(captured) == 1 and isinstance(captured[0], Boom)
    (ev,) = _events(capsys)
    assert ev["level"] == "ERROR" and ev["event"] == "reaper_allowance_retry_error"
    assert json.loads(ev["detail"]) == {"job_id": "a", "error": "r" * 200}
    # "a" left the candidate set (restored by another path): forgotten, so the set stays bounded
    asyncio.run(reaper._retry_failed_restores(_Conn(["b"])))
    assert fresh_reported == {}
    # ... and a new error for it later is reported again.
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"])))
    assert len(captured) == 2


def test_restore_sweep_errors_on_two_jobs_are_each_reported(monkeypatch, captured, fresh_reported):
    async def restore(c, job_id):
        raise Boom(job_id)

    _patch_restore(monkeypatch, restore)
    assert asyncio.run(reaper._retry_failed_restores(_Conn(["a", "b"]))) == (2, 0)
    assert sorted(str(e) for e in captured) == ["a", "b"]


def test_restore_sweep_select_error_never_raises_rolls_back_and_reports_once(
    monkeypatch, captured, capsys, fresh_reported
):
    _patch_restore(monkeypatch, None)
    for _ in range(3):
        conn = _Conn([], select_error=Boom("s" * 500))
        assert asyncio.run(reaper._retry_failed_restores(conn)) == (0, 0)
        assert conn.log == ["rollback"]
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert ev["event"] == "reaper_allowance_retry_error"
    assert json.loads(ev["detail"]) == {"job_id": None, "error": "s" * 200}
    # A good SELECT clears it, so the next outage is reported again.
    asyncio.run(reaper._retry_failed_restores(_Conn([])))
    asyncio.run(reaper._retry_failed_restores(_Conn([], select_error=Boom("again"))))
    assert len(captured) == 2


def test_restore_sweep_commit_error_never_raises_reports_once_and_counts_nothing(
    monkeypatch, captured, capsys, fresh_reported
):
    async def restore(c, job_id):
        return "allowance"

    _patch_restore(monkeypatch, restore)
    for _ in range(3):
        conn = _Conn(["a"], commit_error=Boom("c" * 500))
        assert asyncio.run(reaper._retry_failed_restores(conn)) == (1, 0)
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert json.loads(ev["detail"]) == {"job_id": None, "error": "c" * 200}
    # A good commit clears it.
    assert asyncio.run(reaper._retry_failed_restores(_Conn(["a"]))) == (1, 1)
    assert fresh_reported == {}
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"], commit_error=Boom("again"))))
    assert len(captured) == 2


@pytest.mark.parametrize("where", ["select", "job", "commit"])
def test_restore_sweep_never_swallows_cancellation(monkeypatch, captured, fresh_reported, where):
    class _C(_Conn):
        async def execute(self, sql, params=None):
            if where == "select":
                raise asyncio.CancelledError
            return _Cur([("a",)])

        async def commit(self):
            if where == "commit":
                raise asyncio.CancelledError

    async def restore(c, job_id):
        if where == "job":
            raise asyncio.CancelledError
        return None

    _patch_restore(monkeypatch, restore)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(reaper._retry_failed_restores(_C([])))
    assert captured == []


def test_fail_job_docstring_points_at_the_restore_sweep():
    assert "_retry_failed_restores" in inspect.getdoc(job_failure.fail_job)


def test_a_select_outage_and_a_commit_outage_are_reported_separately(
    monkeypatch, captured, fresh_reported
):
    async def restore(c, job_id):
        return None

    _patch_restore(monkeypatch, restore)
    asyncio.run(reaper._retry_failed_restores(_Conn([], select_error=Boom("select"))))
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"], commit_error=Boom("commit"))))
    assert [str(e) for e in captured] == ["select", "commit"]


# --- #784: the refund sweep reports each persistent error once (per day since J-6, below) ---


def _refund_raising_for(monkeypatch, *bad):
    calls: list[str] = []

    async def refund(c, job_id):
        calls.append(job_id)
        if job_id in bad:
            raise Boom(job_id * 300)
        return True

    _patch(monkeypatch, refund)
    return calls


def test_784_a_refund_that_keeps_failing_is_reported_once_then_again_after_it_left(
    monkeypatch, captured, capsys, refund_reported
):
    calls = _refund_raising_for(monkeypatch, "a")
    for _ in range(3):
        assert asyncio.run(reaper._retry_failed_refunds(_Conn(["a", "b"]))) == (2, 1)
    assert calls == ["a", "b"] * 3  # still retried on every sweep
    assert len(captured) == 1 and isinstance(captured[0], Boom)
    (ev,) = _events(capsys)
    assert ev["level"] == "ERROR" and ev["event"] == "reaper_refund_retry_error"
    assert json.loads(ev["detail"]) == {"job_id": "a", "error": "a" * 200}
    assert refund_reported.keys() == {"a"}
    # the next SELECT passes what was reported, so the job sorts last
    conn = _Conn(["b"])
    asyncio.run(reaper._retry_failed_refunds(conn))
    assert conn.selects[0][1]["reported"] == ["a"]
    # "a" left the candidates (fewer than LIMIT rows): forgotten, reported again next time
    assert refund_reported == {}
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert len(captured) == 2


def test_784_refund_errors_on_two_jobs_are_each_reported(monkeypatch, captured, refund_reported):
    _refund_raising_for(monkeypatch, "a", "b")
    for _ in range(2):
        assert asyncio.run(reaper._retry_failed_refunds(_Conn(["b", "a"]))) == (2, 0)
    assert [str(e)[:1] for e in captured] == ["b", "a"]
    assert reaper._allowance_retry_reported.keys().isdisjoint(refund_reported)  # separate maps


def test_784_reported_keys_are_passed_sorted(monkeypatch, refund_reported):
    _refund_raising_for(monkeypatch)
    refund_reported.update(dict.fromkeys(("c", "a", "b"), reaper._clock()))
    conn = _Conn([])
    asyncio.run(reaper._retry_failed_refunds(conn))
    assert conn.selects[0][1]["reported"] == ["a", "b", "c"]


def test_784_a_full_batch_does_not_forget_jobs_it_left_out(monkeypatch, captured, refund_reported):
    _refund_raising_for(monkeypatch, "a")
    monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 2)
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert refund_reported.keys() == {"a"}
    # two healthy candidates fill the batch; "a" was left out but is still a candidate
    asyncio.run(reaper._retry_failed_refunds(_Conn(["x", "y"])))
    assert refund_reported.keys() == {"a"}
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert len(captured) == 1
    # one row short of the limit: every candidate was seen, so the set is pruned
    asyncio.run(reaper._retry_failed_refunds(_Conn(["x"])))
    assert refund_reported == {}


def test_784_refund_select_error_is_reported_once_until_a_good_select(
    monkeypatch, captured, capsys, refund_reported
):
    _refund_raising_for(monkeypatch)
    monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 1)
    for _ in range(3):
        conn = _Conn([], select_error=Boom("s" * 500))
        assert asyncio.run(reaper._retry_failed_refunds(conn)) == (0, 0)
        assert conn.log == ["rollback"]
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert json.loads(ev["detail"]) == {"job_id": None, "error": "s" * 200}
    # a good SELECT clears it even when the batch is full
    asyncio.run(reaper._retry_failed_refunds(_Conn(["x"])))
    assert refund_reported == {}
    asyncio.run(reaper._retry_failed_refunds(_Conn([], select_error=Boom("again"))))
    assert len(captured) == 2


def test_784_refund_commit_error_is_reported_once_until_a_good_commit(
    monkeypatch, captured, capsys, refund_reported
):
    _refund_raising_for(monkeypatch)
    for _ in range(3):
        conn = _Conn(["a"], commit_error=Boom("c" * 500))
        assert asyncio.run(reaper._retry_failed_refunds(conn)) == (1, 0)
    assert len(captured) == 1
    (ev,) = _events(capsys)
    assert json.loads(ev["detail"]) == {"job_id": None, "error": "c" * 200}
    assert asyncio.run(reaper._retry_failed_refunds(_Conn(["a"]))) == (1, 1)
    assert refund_reported == {}
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"], commit_error=Boom("again"))))
    assert len(captured) == 2


def test_784_a_refund_select_outage_and_commit_outage_are_reported_separately(
    monkeypatch, captured
):
    _refund_raising_for(monkeypatch)
    asyncio.run(reaper._retry_failed_refunds(_Conn([], select_error=Boom("select"))))
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"], commit_error=Boom("commit"))))
    assert [str(e) for e in captured] == ["select", "commit"]


def test_784_a_reported_job_sorts_after_every_unreported_candidate(monkeypatch, refund_reported):
    seen: list[str] = []

    async def refund(c, job_id):
        seen.append(job_id)
        return True

    _patch(monkeypatch, refund)
    monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 2)
    refund_reported["ours_paid_new"] = reaper._clock()
    asyncio.run(reaper._retry_failed_refunds(_SqlConn(_seed())))
    assert seen == ["no_pred_userfault", "no_pred_nocode"]


def test_784_the_allowance_sweep_full_batch_does_not_forget_either(
    monkeypatch, captured, fresh_reported
):
    async def restore(c, job_id):
        if job_id == "a":
            raise Boom("a")
        return None

    _patch_restore(monkeypatch, restore)
    monkeypatch.setattr(reaper, "ALLOWANCE_RETRY_LIMIT", 1)
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"])))
    conn = _Conn(["x"])
    asyncio.run(reaper._retry_failed_restores(conn))
    assert conn.selects[0][1]["reported"] == ["a"] and fresh_reported.keys() == {"a"}
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"])))
    assert len(captured) == 1
    asyncio.run(reaper._retry_failed_restores(_Conn([])))
    assert fresh_reported == {}


# --- J-6: a failure that keeps failing is reported again once per day, per key ---

DAY = 24 * 3600


def test_j6_the_throttle_is_one_day_on_a_monotonic_clock():
    import time

    assert reaper.REPORT_EVERY_SECONDS == DAY
    assert reaper.REPORTED_MAX_KEYS == 100_000
    # the real module default (the autouse fixture swaps it only inside tests)
    src = inspect.getsource(reaper)
    assert "_clock: Callable[[], float] = time.monotonic" in src
    assert callable(time.monotonic)


def _sweep_kind(monkeypatch, kind, *bad):
    """Run one of the two retry sweeps with `bad` job ids raising Boom(job_id)."""
    if kind == "refund":
        _refund_raising_for(monkeypatch, *bad)
        return reaper._retry_failed_refunds, reaper._refund_retry_reported

    async def restore(c, job_id):
        if job_id in bad:
            raise Boom(job_id)
        return None

    _patch_restore(monkeypatch, restore)
    reported = reaper._ReportMap()
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reported)
    return reaper._retry_failed_restores, reported


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_a_job_that_keeps_failing_is_reported_again_each_day_never_each_sweep(
    monkeypatch, captured, capsys, clock, kind
):
    sweep, reported = _sweep_kind(monkeypatch, kind, "a")
    capsys.readouterr()
    times: list[float] = []

    def run_until(t_end: float) -> None:
        while clock.now < t_end:
            before = len(captured)
            asyncio.run(sweep(_Conn(["a", "b"])))
            if len(captured) > before:
                times.append(clock.now)
            clock.now += 60  # one sweep a minute

    start = clock.now
    run_until(start + 3 * DAY + 1)
    assert times == [start, start + DAY, start + 2 * DAY, start + 3 * DAY]
    assert all(str(e)[:1] == "a" for e in captured)
    assert len(_events(capsys)) == 4  # one log line per Sentry report, not per sweep
    assert reported.keys() == {"a"}


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_the_day_boundary_is_exact(monkeypatch, captured, clock, kind):
    sweep, _ = _sweep_kind(monkeypatch, kind, "a")
    asyncio.run(sweep(_Conn(["a"])))
    clock.now += DAY - 0.001
    asyncio.run(sweep(_Conn(["a"])))
    assert len(captured) == 1
    clock.now += 0.001
    asyncio.run(sweep(_Conn(["a"])))
    assert len(captured) == 2
    # the day restarts from the second report, not from the first
    clock.now += DAY - 0.001
    asyncio.run(sweep(_Conn(["a"])))
    assert len(captured) == 2


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_keys_are_throttled_independently(monkeypatch, captured, clock, kind):
    sweep, _ = _sweep_kind(monkeypatch, kind, "a", "b")
    asyncio.run(sweep(_Conn(["a"])))
    clock.now += DAY / 2
    asyncio.run(sweep(_Conn(["a", "b"])))  # "b" is new: reported now; "a" is not due
    assert [str(e)[:1] for e in captured] == ["a", "b"]
    clock.now += DAY / 2
    asyncio.run(sweep(_Conn(["a", "b"])))  # "a" due again, "b" only half a day old
    assert [str(e)[:1] for e in captured] == ["a", "b", "a"]


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_a_select_outage_is_reported_again_each_day(monkeypatch, captured, clock, kind):
    sweep, _ = _sweep_kind(monkeypatch, kind)
    for _ in range(3):
        asyncio.run(sweep(_Conn([], select_error=Boom("s"))))
        clock.now += DAY / 2
    assert len(captured) == 2  # t=0 and t=1 day; t=0.5 day was throttled


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_a_commit_outage_is_reported_again_each_day(monkeypatch, captured, clock, kind):
    sweep, _ = _sweep_kind(monkeypatch, kind)
    for _ in range(3):
        asyncio.run(sweep(_Conn(["x"], commit_error=Boom("c"))))
        clock.now += DAY / 2
    assert len(captured) == 2


@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_an_expired_report_is_pruned_and_no_longer_sorts_last(
    monkeypatch, captured, clock, kind
):
    sweep, reported = _sweep_kind(monkeypatch, kind, "a")
    if kind == "refund":
        monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 1)
    else:
        monkeypatch.setattr(reaper, "ALLOWANCE_RETRY_LIMIT", 1)
    asyncio.run(sweep(_Conn(["a"])))  # full batch: never pruned by the candidate rule
    clock.now += DAY - 1
    # #902: this full batch holds the reported "a", so the sort-last group was reached and the
    # map is not over its bound (see test_902_* for a day of batches with no room)
    conn = _Conn(["a"])
    asyncio.run(sweep(conn))
    assert conn.selects[0][1]["reported"] == ["a"] and reported.keys() == {"a"}
    assert reported.saturated_since is None
    clock.now += 1
    conn = _Conn(["x"])
    asyncio.run(sweep(conn))
    assert conn.selects[0][1]["reported"] == [] and reported == {}


def test_j6_reporting_prunes_every_expired_key_not_only_its_own(monkeypatch, captured, clock):
    _refund_raising_for(monkeypatch, "new")
    reaper._refund_retry_reported.update({"old1": clock.now, "old2": clock.now + 1})
    clock.now += DAY + 0.5  # old1 expired, old2 half a second short
    reaper._report_refund_retry_error_once("new", "new", Boom("n"))
    assert reaper._refund_retry_reported == {"old2": 1001.0, "new": clock.now}
    assert len(captured) == 1


def test_j6_the_map_never_holds_more_than_the_cap_and_drops_the_oldest(
    monkeypatch, captured, clock
):
    monkeypatch.setattr(reaper, "REPORTED_MAX_KEYS", 3)
    reported = reaper._refund_retry_reported
    for i, key in enumerate(["k1", "k2", "k3", "k4", "k5"]):
        clock.now = 1000.0 + [5, 1, 3, 4, 6][i]  # k2 is the oldest report, then k3
        reaper._report_refund_retry_error_once(key, key, Boom(key))
        assert len(reported) <= 3
    assert reported == {"k1": 1005.0, "k4": 1004.0, "k5": 1006.0}
    assert len(captured) == 5  # every new key was reported; the cap only evicts
    # an evicted key that errors again is reported (early), a kept one is not
    reaper._report_refund_retry_error_once("k1", "k1", Boom("k1"))
    reaper._report_refund_retry_error_once("k2", "k2", Boom("k2"))
    assert [str(e) for e in captured[5:]] == ["k2"]


def test_j6_the_two_sweeps_throttle_separately(monkeypatch, captured, clock):
    _refund_raising_for(monkeypatch, "a")
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reaper._ReportMap())
    reaper._report_refund_retry_error_once("a", "a", Boom("refund"))
    reaper._report_allowance_retry_error_once("a", "a", Boom("allowance"))
    assert [str(e) for e in captured] == ["refund", "allowance"]


def test_j6_review_b1_the_cap_is_above_the_bound_expiry_already_allows():
    """J-6 review B1: eviction at the cap undoes sort-last (an evicted job that still fails
    sorts first again), so the cap must never be reached in normal operation. Expiry already
    bounds each map at LIMIT keys per sweep x sweeps per REPORT_EVERY_SECONDS, plus the two
    batch keys; the cap must sit above that, with room for the extra sweep at worker start."""
    from worker import consumer

    limit = max(reaper.REFUND_RETRY_LIMIT, reaper.ALLOWANCE_RETRY_LIMIT)
    sweeps_per_window = reaper.REPORT_EVERY_SECONDS // consumer.REAP_INTERVAL
    assert (limit, sweeps_per_window) == (50, 1440)  # production values
    assert limit * (sweeps_per_window + 1) + 2 < reaper.REPORTED_MAX_KEYS  # 72,052


class _OrderedConn(_Conn):
    """A fake that orders and limits candidates like both retry SELECTs do:
    ORDER BY id = ANY(reported), updated_at DESC, id LIMIT limit.
    `newest_first` is the candidate ids already in (updated_at DESC, id) order."""

    def __init__(self, newest_first: list[str]):
        super().__init__([])
        self.newest_first = newest_first

    async def execute(self, sql, params=None):
        reported = set(params["reported"])
        fresh = [i for i in self.newest_first if i not in reported]
        batch = (fresh + [i for i in self.newest_first if i in reported])[: params["limit"]]
        return _Cur([(i,) for i in batch])


@pytest.mark.parametrize("n_failing", [1050, 3000])  # 1050: just over the old 1000-key cap
@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_j6_review_b1_with_more_failing_jobs_than_the_old_cap_a_healthy_job_is_still_served(
    monkeypatch, captured, clock, kind, n_failing
):
    """More jobs keep failing than the old 1000-key cap, and one healthy owed job is OLDER than
    all of them (it sorts after every unreported failing job). Real LIMIT (50), real cap, a
    sweep a minute for two days: the healthy job is refunded / restored as soon as every
    failing job has been reported once, no key is ever reported twice inside a day, and every
    failing key is reported again on day two. With the old cap the healthy job was never
    retried and the 50 newest-evicted keys were reported every sweep."""
    failing = [f"f{i:05d}" for i in range(n_failing)]
    pool = [*failing, "healthy"]  # newest first: the healthy job is the oldest candidate
    served: list[float] = []

    async def work(job_id):
        if job_id != "healthy":
            raise Boom(job_id)
        served.append(clock.now)
        pool.remove("healthy")  # refunded / restored: it leaves the candidates

    if kind == "refund":

        async def refund(c, job_id):
            await work(job_id)
            return True

        _patch(monkeypatch, refund)
        sweep, reported = reaper._retry_failed_refunds, reaper._refund_retry_reported
        limit = reaper.REFUND_RETRY_LIMIT
    else:

        async def restore(c, job_id):
            await work(job_id)
            return "allowance"

        _patch_restore(monkeypatch, restore)
        reported = reaper._ReportMap()
        monkeypatch.setattr(reaper, "_allowance_retry_reported", reported)
        sweep, limit = reaper._retry_failed_restores, reaper.ALLOWANCE_RETRY_LIMIT
    assert limit == 50

    report_times: dict[str, list[float]] = {}
    start = clock.now

    async def two_days():
        max_size = 0
        for _ in range(2 * 1440):  # two whole days, the last sweep 60 s before day three
            before = len(captured)
            await sweep(_OrderedConn(pool))
            for exc in captured[before:]:
                report_times.setdefault(str(exc), []).append(clock.now)
            max_size = max(max_size, len(reported))
            clock.now += 60
        return max_size

    max_size = asyncio.run(two_days())

    sweeps_to_report_all = -(-n_failing // limit)
    assert served == [start + 60 * sweeps_to_report_all]  # retried once, then gone
    assert set(report_times) == set(failing)  # every failing job reported, nothing else
    for key, times in report_times.items():
        assert all(b - a >= DAY for a, b in zip(times, times[1:], strict=False)), key
        assert len(times) == 2 and times[0] < start + DAY <= times[1], key  # once a day
    assert len(captured) == 2 * n_failing  # not 50 a sweep
    assert max_size <= n_failing < reaper.REPORTED_MAX_KEYS


def test_j6_report_once_alone_re_reports_its_own_expired_key_at_the_exact_boundary(captured, clock):
    """The throttle checks the key's own age, not only what the sweep-start prune left: a
    report is due exactly REPORT_EVERY_SECONDS after the last one (e.g. when the clock moves
    past the boundary between the sweep's SELECT and the job's error)."""
    reported = reaper._refund_retry_reported
    t0 = clock.now
    reaper._report_refund_retry_error_once("a", "a", Boom("a"))
    clock.now = t0 + DAY - 0.001
    reaper._report_refund_retry_error_once("a", "a", Boom("a"))
    assert len(captured) == 1 and reported == {"a": t0}
    clock.now = t0 + DAY
    reaper._report_refund_retry_error_once("a", "a", Boom("a"))
    assert len(captured) == 2 and reported == {"a": t0 + DAY}


def test_j6_review_b1_a_throttled_hit_does_not_scan_the_map(captured, clock):
    """With the cap at 100,000 a map can hold ~72,000 keys; a sweep of failing jobs must not
    scan it once per job. A throttled hit returns before pruning, so another expired key is
    still there afterwards (the next sweep's _recently_reported, or the next report, drops it)."""
    reported = reaper._refund_retry_reported
    reported.update({"old": clock.now - DAY, "a": clock.now - 1})
    reaper._report_refund_retry_error_once("a", "a", Boom("a"))  # throttled
    assert captured == [] and reported.keys() == {"old", "a"}
    assert reaper._recently_reported(reported) == ["a"]


# --- #902: past its bound, expiry must not starve an older owed job ---


def _ordered_sweep(monkeypatch, kind, pool, served, clock):
    """Both sweeps over an _OrderedConn pool: every id but "healthy" raises; the healthy one is
    refunded / restored and leaves the pool. Returns (sweep, reported map, limit)."""

    async def work(job_id):
        if job_id != "healthy":
            raise Boom(job_id)
        served.append(clock.now)
        pool.remove("healthy")

    if kind == "refund":

        async def refund(c, job_id):
            await work(job_id)
            return True

        _patch(monkeypatch, refund)
        return reaper._retry_failed_refunds, reaper._refund_retry_reported, 50

    async def restore(c, job_id):
        await work(job_id)
        return "allowance"

    _patch_restore(monkeypatch, restore)
    reported = reaper._ReportMap()
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reported)
    return reaper._retry_failed_restores, reported, 50


@pytest.mark.parametrize("gap", [60, 90])  # 90: sweeps further apart than the window assumes
@pytest.mark.parametrize("extra", [-50, -1, 0, 1, 3 * 350])  # failing jobs: the bound + extra
@pytest.mark.parametrize("kind", ["refund", "allowance"])
def test_902_scaled_down_repro_at_the_bound_the_older_healthy_job_is_still_retried(
    monkeypatch, captured, capsys, clock, kind, extra, gap
):
    """#902 (Fable R2 N1), scaled down: a report window of 10 minutes, LIMIT 50, so the bound is
    50 x (sweeps per window) keys (500 at a sweep a minute, 350 at one per 90 s). N failing
    jobs plus one healthy owed job OLDER than all of them. Before #902, N failing jobs starved
    the healthy job forever (their expired keys refilled every batch). Now it is retried at the
    sweep where every failing job has been reported once, exactly as below the bound."""
    window = 600
    monkeypatch.setattr(reaper, "REPORT_EVERY_SECONDS", window)
    limit = 50
    bound = limit * -(-window // gap)
    n_failing = bound + extra
    failing = [f"f{i:05d}" for i in range(n_failing)]
    pool = [*failing, "healthy"]
    served: list[float] = []
    sweep, reported, limit = _ordered_sweep(monkeypatch, kind, pool, served, clock)

    reports: dict[str, list[float]] = {}
    start = clock.now

    async def run(sweeps: int):
        for _ in range(sweeps):
            before = len(captured)
            await sweep(_OrderedConn(pool))
            for exc in captured[before:]:
                key = "<overflow>" if isinstance(exc, reaper.RetryReportOverflow) else str(exc)
                reports.setdefault(key, []).append(clock.now)
            clock.now += gap

    asyncio.run(run(n_failing // limit + 3 * -(-window // gap) + 5))

    assert served == [start + gap * (n_failing // limit)]  # retried once, then gone
    assert set(reports) - {"<overflow>"} == set(failing)
    overflow_events = [e["event"] for e in _events(capsys) if "every batch was full" in e["detail"]]
    assert overflow_events == [f"reaper_{kind}_retry_error"] * len(reports.get("<overflow>", []))
    for key, times in reports.items():
        assert all(b - a >= window for a, b in zip(times, times[1:], strict=False)), key
    if n_failing <= bound - limit:
        assert "<overflow>" not in reports  # below the bound nothing changes
    elif n_failing < bound:
        # a last batch of exactly LIMIT unreported jobs (49 failing + the healthy one) cannot
        # tell that nothing was left out: the pause starts once, one sweep early, harmlessly
        assert reports["<overflow>"] == [start + gap * -(-window // gap)]
    else:
        # the first sweep after a whole window of full, unreported batches
        assert reports["<overflow>"][0] == start + gap * -(-window // gap)


def test_902_over_the_bound_nothing_expires_and_overflow_is_reported_once_a_window(
    captured, capsys, clock
):
    reported = reaper._refund_retry_reported
    reported.update({"old": clock.now - DAY, "a": clock.now - 1})
    reported.saturated_since = clock.now - DAY  # a whole day of full, unreported batches
    sent: list[tuple] = []

    def report(key, job_id, exc):
        sent.append((key, job_id, type(exc).__name__))
        reaper._report_refund_retry_error_once(key, job_id, exc)

    capsys.readouterr()
    assert reaper._recently_reported(reported, report) == ["<overflow>", "a", "old"]
    assert sent == [("<overflow>", None, "RetryReportOverflow")]
    assert len(captured) == 1 and isinstance(captured[0], reaper.RetryReportOverflow)
    assert "every batch was full of unreported jobs" in str(captured[0])
    events = _events(capsys)
    assert [e["event"] for e in events] == ["reaper_refund_retry_error"]
    # a real report of another key while over: still nothing expires
    reaper._report_refund_retry_error_once("b", "b", Boom("b"))
    assert reported.keys() == {"<overflow>", "a", "old", "b"}
    # later in the same window: no second <overflow>
    clock.now += DAY - 1
    assert "old" in reaper._recently_reported(reported, report)
    assert len(captured) == 2 and len(sent) == 2  # the call was throttled by the key
    # one window after the first: reported again
    clock.now += 1
    reaper._recently_reported(reported, report)
    assert len(captured) == 3 and isinstance(captured[2], reaper.RetryReportOverflow)


def test_902_just_under_a_window_of_full_batches_still_expires(captured, clock):
    reported = reaper._refund_retry_reported
    reported.update({"old": clock.now - DAY})
    reported.saturated_since = clock.now - DAY + 0.001
    sent: list = []
    assert reaper._recently_reported(reported, lambda *a: sent.append(a)) == []
    assert sent == [] and captured == []


def test_902_the_sweep_start_alone_reports_no_overflow_without_a_reporter(captured, clock):
    reported = reaper._refund_retry_reported
    reported.update({"old": clock.now - DAY})
    reported.saturated_since = clock.now - DAY
    assert reaper._recently_reported(reported) == ["old"]
    assert captured == []


@pytest.mark.parametrize(
    "ids, held, expected",
    [
        (["x", "y"], set(), "now"),  # full batch, nothing reported in it: starts the run
        (["x", "r"], {"r"}, None),  # full batch that reached a reported job: room
        (["x"], set(), None),  # short batch: room
        (["r"], {"r"}, None),  # short batch of a reported job
    ],
)
def test_902_the_batch_decides_whether_the_map_is_saturated(clock, ids, held, expected):
    reported = reaper._ReportMap({k: clock.now for k in held})
    reported.saturated_since = None
    reaper._forget_after_good_select(reported, ids, 2)
    assert reported.saturated_since == (clock.now if expected == "now" else None)
    # a run that already started keeps its start (or ends), never restarts
    reported.saturated_since = 5.0
    reported.update({k: clock.now for k in held})
    clock.now += 60
    reaper._forget_after_good_select(reported, ids, 2)
    assert reported.saturated_since == (5.0 if expected == "now" else None)


def test_902_the_two_sweeps_track_their_bound_separately(monkeypatch, captured, clock):
    monkeypatch.setattr(reaper, "_allowance_retry_reported", reaper._ReportMap())
    reaper._forget_after_good_select(reaper._refund_retry_reported, ["x"], 1)
    assert reaper._refund_retry_reported.saturated_since == clock.now
    assert reaper._allowance_retry_reported.saturated_since is None
    assert reaper._ReportMap().saturated_since is None


@pytest.mark.parametrize(
    "interval, ok, bound",
    [
        ("60", True, None),  # production default: 50 x 1441 + 2 = 72,052
        ("44", True, None),  # 50 x 1965 + 2 = 98,252
        ("43", False, 100_552),  # 50 x 2011 + 2: above the 100,000 cap
        ("1", False, 4_320_052),
        ("0", False, None),  # a sweep every loop: no bound at all
        ("-5", False, None),
        ("abc", False, None),
        ("", False, None),
        ("1e3", False, None),  # not an int: consumer.REAP_INTERVAL refuses it too
        ("60.0", False, None),
        ("inf", False, None),
        (" 60 ", True, None),  # int() strips whitespace, like consumer.REAP_INTERVAL
    ],
)
def test_902_the_cap_is_checked_against_the_configured_interval(capsys, interval, ok, bound):
    capsys.readouterr()
    assert reaper._check_report_cap(interval) is ok
    events = _events(capsys)
    if ok:
        assert events == []
    else:
        assert [e["event"] for e in events] == ["reaper_report_cap_below_bound"]
        assert [e["level"] for e in events] == ["ERROR"]
        assert json.loads(events[0]["detail"]) == {
            "interval": interval,
            "bound": bound,
            "cap": 100_000,
        }


def test_902_a_bound_equal_to_the_cap_is_refused(monkeypatch, capsys):
    monkeypatch.setattr(reaper, "REPORTED_MAX_KEYS", 72_052)  # the bound at 60 s
    assert reaper._check_report_cap("60") is False
    monkeypatch.setattr(reaper, "REPORTED_MAX_KEYS", 72_053)
    assert reaper._check_report_cap("60") is True


@pytest.mark.parametrize("interval, logged", [("43", True), ("60", False), (None, False)])
def test_902_the_import_checks_the_env_override_and_never_crashes(interval, logged):
    """REAPER_INTERVAL_SECONDS is read at import, like consumer.REAP_INTERVAL (same variable,
    same default). A value that breaks the cap is one clear log line; the module still loads."""
    import os
    import subprocess
    import sys
    from pathlib import Path

    from worker import consumer

    env = {k: v for k, v in os.environ.items() if k != "REAPER_INTERVAL_SECONDS"}
    if interval is not None:
        env["REAPER_INTERVAL_SECONDS"] = interval
    src_dir = Path(reaper.__file__).resolve().parents[1]
    env["PYTHONPATH"] = str(src_dir)
    out = subprocess.run(
        [sys.executable, "-c", "import worker.reaper as r; print(r.REPORTED_MAX_KEYS)"],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == "100000"
    assert ("reaper_report_cap_below_bound" in out.stderr) is logged
    reaper_src = inspect.getsource(reaper)
    consumer_src = inspect.getsource(consumer)
    read = 'os.environ.get("REAPER_INTERVAL_SECONDS", "60")'
    assert f"_check_report_cap({read})" in reaper_src and read in consumer_src
