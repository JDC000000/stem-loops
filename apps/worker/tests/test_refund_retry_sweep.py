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


@pytest.fixture(autouse=True)
def refund_reported(monkeypatch):
    reported: set[str] = set()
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
    reported: set[str] = set()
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
    assert fresh_reported == set()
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
    assert fresh_reported == set()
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


# --- #784: the refund sweep reports each persistent error once per process ---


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
    assert refund_reported == {"a"}
    # the next SELECT passes what was reported, so the job sorts last
    conn = _Conn(["b"])
    asyncio.run(reaper._retry_failed_refunds(conn))
    assert conn.selects[0][1]["reported"] == ["a"]
    # "a" left the candidates (fewer than LIMIT rows): forgotten, reported again next time
    assert refund_reported == set()
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert len(captured) == 2


def test_784_refund_errors_on_two_jobs_are_each_reported(monkeypatch, captured, refund_reported):
    _refund_raising_for(monkeypatch, "a", "b")
    for _ in range(2):
        assert asyncio.run(reaper._retry_failed_refunds(_Conn(["b", "a"]))) == (2, 0)
    assert [str(e)[:1] for e in captured] == ["b", "a"]
    assert reaper._allowance_retry_reported.isdisjoint(refund_reported)  # separate sets


def test_784_reported_keys_are_passed_sorted(monkeypatch, refund_reported):
    _refund_raising_for(monkeypatch)
    refund_reported.update({"c", "a", "b"})
    conn = _Conn([])
    asyncio.run(reaper._retry_failed_refunds(conn))
    assert conn.selects[0][1]["reported"] == ["a", "b", "c"]


def test_784_a_full_batch_does_not_forget_jobs_it_left_out(monkeypatch, captured, refund_reported):
    _refund_raising_for(monkeypatch, "a")
    monkeypatch.setattr(reaper, "REFUND_RETRY_LIMIT", 2)
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert refund_reported == {"a"}
    # two healthy candidates fill the batch; "a" was left out but is still a candidate
    asyncio.run(reaper._retry_failed_refunds(_Conn(["x", "y"])))
    assert refund_reported == {"a"}
    asyncio.run(reaper._retry_failed_refunds(_Conn(["a"])))
    assert len(captured) == 1
    # one row short of the limit: every candidate was seen, so the set is pruned
    asyncio.run(reaper._retry_failed_refunds(_Conn(["x"])))
    assert refund_reported == set()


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
    assert refund_reported == set()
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
    assert refund_reported == set()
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
    refund_reported.add("ours_paid_new")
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
    assert conn.selects[0][1]["reported"] == ["a"] and fresh_reported == {"a"}
    asyncio.run(reaper._retry_failed_restores(_Conn(["a"])))
    assert len(captured) == 1
    asyncio.run(reaper._retry_failed_restores(_Conn([])))
    assert fresh_reported == set()
