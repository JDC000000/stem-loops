"""Migration 048 (#915): job_allowance_debits.plan_code, the plan an allowance debit was spent under.

Every test builds its OWN scratch database (Supabase's default grants to the browser roles set
first, as in test_migrations_ledger_rls.py), runs the REAL runner, and reads the LIVE CATALOG:
the column's type / nullability / default, the FK to plans(code) and that it is validated, RLS
and the browser roles' privileges unchanged, the app role's column privileges, idempotency of the
file, and the down file's round trip. The shared database is never altered.
"""

from __future__ import annotations

import os
import time
import uuid
from collections.abc import Iterator
from pathlib import Path

import psycopg
import psycopg.sql
import pytest
from psycopg.conninfo import make_conninfo

import worker.migrate as migrate
from tests.test_chord_edits_schema import _not_local, _skip_or_fail

DB = os.environ.get("DATABASE_URL")
MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
UP = MIGRATIONS / "048_v3_job_allowance_debits_plan_code.sql"
DOWN = MIGRATIONS / "down" / "048_v3_job_allowance_debits_plan_code_down.sql"
FK = "job_allowance_debits_plan_code_fkey"
PRIVS = ("SELECT", "INSERT", "UPDATE", "REFERENCES")


@pytest.fixture(autouse=True)
def _require_local_database() -> None:
    if not DB:
        _skip_or_fail("DATABASE_URL not set")
    problem = _not_local(DB)
    if problem:
        _skip_or_fail(f"DATABASE_URL is not provably local ({problem})")


@pytest.fixture
def scratch(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    """A fresh database with Supabase's default grants, migrated by the real runner."""
    assert DB is not None
    name = f"m048_{uuid.uuid4().hex[:12]}"
    dsn = make_conninfo(DB, dbname=name)
    ident = psycopg.sql.Identifier(name)
    with psycopg.connect(DB, autocommit=True) as admin:
        for role in ("anon", "authenticated", "stemloops_app"):
            admin.execute(
                psycopg.sql.SQL(
                    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = {r}) "
                    "THEN EXECUTE format('CREATE ROLE %I NOLOGIN', {r}); END IF; END $$"
                ).format(r=psycopg.sql.Literal(role))
            )
        admin.execute(
            psycopg.sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(ident)
        )
        try:
            with psycopg.connect(dsn, autocommit=True) as c:
                c.execute(
                    "ALTER DEFAULT PRIVILEGES IN SCHEMA public "
                    "GRANT ALL ON TABLES TO anon, authenticated"
                )
            monkeypatch.setenv("DATABASE_URL", dsn)
            migrate.run()
            yield dsn
        finally:
            admin.execute(psycopg.sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(ident))


def _column(conn: psycopg.Connection) -> tuple | None:
    return conn.execute(
        "SELECT data_type, is_nullable, column_default FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'job_allowance_debits' "
        "AND column_name = 'plan_code'"
    ).fetchone()


def _fks(conn: psycopg.Connection) -> list[tuple]:
    return conn.execute(
        "SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint "
        "WHERE conrelid = 'public.job_allowance_debits'::regclass AND contype = 'f' "
        "AND pg_get_constraintdef(oid) LIKE '%plan_code%'"
    ).fetchall()


def _col_privs(conn: psycopg.Connection, role: str) -> list[str]:
    return [
        p
        for p in PRIVS
        if conn.execute(
            "SELECT has_column_privilege(%s, 'public.job_allowance_debits', 'plan_code', %s)",
            (role, p),
        ).fetchone()[0]
    ]


def _apply(dsn: str, path: Path) -> None:
    with psycopg.connect(dsn) as conn:
        for stmt in migrate.split_sql_statements(path.read_text()):
            conn.execute(stmt)
        conn.commit()


def _debit_fixture(conn: psycopg.Connection) -> tuple[str, str]:
    """A user (auth stub -> public.users trigger) and a job of theirs; returns (user_id, job_id)."""
    uid, jid = str(uuid.uuid4()), str(uuid.uuid4())
    conn.execute(
        "INSERT INTO auth.users (id, email) VALUES (%s, %s)", (uid, f"m048-{uid[:8]}@example.test")
    )
    conn.execute(
        "INSERT INTO jobs (id, youtube_url, requested_stems, loop_length_bars, status, "
        "client_ip_hash, client_fingerprint, user_id) VALUES "
        "(%s, 'https://youtu.be/dQw4w9WgXcQ', ARRAY['drums'], 4, 'queued', 'm048', '', %s)",
        (jid, uid),
    )
    return uid, jid


def test_fresh_migrate_adds_a_nullable_validated_fk_column_and_leaves_rls_and_grants(scratch):
    with psycopg.connect(scratch) as conn:
        assert _column(conn) == ("text", "YES", None)
        assert _fks(conn) == [(FK, True, "FOREIGN KEY (plan_code) REFERENCES plans(code)")]
        assert conn.execute(
            "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.job_allowance_debits'::regclass"
        ).fetchone() == (True,)
        # The browser roles still get nothing (042's REVOKE covers the new column too).
        assert _col_privs(conn, "anon") == []
        assert _col_privs(conn, "authenticated") == []
        # The app role can write and read it (the web route's INSERT), from the table grant.
        assert _col_privs(conn, "stemloops_app") == ["SELECT", "INSERT", "UPDATE"]
        assert conn.execute(
            "SELECT count(*) FROM public._migrations WHERE filename = %s", (UP.name,)
        ).fetchone() == (1,)
        assert "048" in (
            conn.execute(
                "SELECT col_description('public.job_allowance_debits'::regclass, attnum) "
                "FROM pg_attribute WHERE attrelid = 'public.job_allowance_debits'::regclass "
                "AND attname = 'plan_code'"
            ).fetchone()[0]
        )


def test_fk_accepts_null_and_a_real_plan_and_refuses_an_unknown_code(scratch):
    with psycopg.connect(scratch) as conn:
        uid, jid = _debit_fixture(conn)
        conn.execute(
            "INSERT INTO public.job_allowance_debits (job_id, user_id) VALUES (%s, %s)", (jid, uid)
        )
        assert conn.execute(
            "SELECT plan_code FROM public.job_allowance_debits WHERE job_id = %s", (jid,)
        ).fetchone() == (None,)
        conn.execute(
            "UPDATE public.job_allowance_debits SET plan_code = 'pro' WHERE job_id = %s", (jid,)
        )
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            conn.execute(
                "UPDATE public.job_allowance_debits SET plan_code = 'no-such-plan' WHERE job_id = %s",
                (jid,),
            )
        conn.rollback()


def test_the_file_is_idempotent_when_applied_again(scratch):
    _apply(scratch, UP)
    _apply(scratch, UP)
    with psycopg.connect(scratch) as conn:
        assert _column(conn) == ("text", "YES", None)
        assert _fks(conn) == [(FK, True, "FOREIGN KEY (plan_code) REFERENCES plans(code)")]


def test_down_drops_the_column_and_its_ledger_row_and_the_runner_reapplies_048(scratch):
    with psycopg.connect(scratch) as conn:
        uid, jid = _debit_fixture(conn)
        conn.execute(
            "INSERT INTO public.job_allowance_debits (job_id, user_id, plan_code) "
            "VALUES (%s, %s, 'studio')",
            (jid, uid),
        )
        conn.commit()
    _apply(scratch, DOWN)
    with psycopg.connect(scratch) as conn:
        assert _column(conn) is None
        assert _fks(conn) == []
        assert conn.execute(
            "SELECT count(*) FROM public._migrations WHERE filename = %s", (UP.name,)
        ).fetchone() == (0,)
        assert conn.execute(
            "SELECT count(*) FROM public.job_allowance_debits WHERE job_id = %s", (jid,)
        ).fetchone() == (1,), "the down file drops the column, never the debit rows"
    migrate.run()
    with psycopg.connect(scratch) as conn:
        assert _column(conn) == ("text", "YES", None)
        assert _fks(conn) == [(FK, True, "FOREIGN KEY (plan_code) REFERENCES plans(code)")]
        assert conn.execute(
            "SELECT plan_code FROM public.job_allowance_debits WHERE job_id = %s", (jid,)
        ).fetchone() == (None,), "re-applied 048 brings the column back empty (no backfill)"


def test_lock_timeout_is_the_first_statement_is_transaction_local_and_a_blocked_apply_fails_fast(
    scratch,
):
    """Review 27B R1 finding 2: the file holds ACCESS EXCLUSIVE until COMMIT, so a wait behind
    an open transaction must fail fast (lock_timeout 5 s, 55P03, nothing applied) instead of
    queueing job creation behind it; and the setting must not outlive the file's transaction."""
    stmts = list(migrate.split_sql_statements(UP.read_text()))
    code = [ln for ln in stmts[0].splitlines() if ln.strip() and not ln.lstrip().startswith("--")]
    first = "lock_timeout must be the file's first statement"
    assert code == ["SET LOCAL lock_timeout = '5s'"], first
    _apply(scratch, DOWN)
    with psycopg.connect(scratch) as blocker:
        blocker.execute("SELECT count(*) FROM public.job_allowance_debits").fetchone()
        # blocker's transaction stays open: it holds ACCESS SHARE on the table.
        with psycopg.connect(scratch, autocommit=True) as conn:
            # Backstop so a file without lock_timeout fails here instead of hanging the suite.
            conn.execute("SET statement_timeout = '20s'")
            conn.autocommit = False
            started = time.monotonic()
            with pytest.raises(psycopg.errors.LockNotAvailable):
                for stmt in stmts:
                    conn.execute(stmt)
            waited = time.monotonic() - started
            conn.rollback()
            assert 4.0 <= waited < 15.0, f"waited {waited:.1f} s, expected about 5 s"
            assert _column(conn) is None, "a failed apply leaves nothing behind"
            conn.rollback()
        blocker.rollback()
    with psycopg.connect(scratch) as conn:
        for stmt in stmts:
            conn.execute(stmt)
        assert conn.execute("SHOW lock_timeout").fetchone() == ("5s",)
        conn.commit()
        assert conn.execute("SHOW lock_timeout").fetchone() == ("0",), "SET LOCAL must not leak"
        assert _column(conn) == ("text", "YES", None)
