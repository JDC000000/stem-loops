"""Migration 049 (29B founding-member offer): public.founding_redemptions.

Every test builds its OWN scratch database with Supabase's default grants to the browser roles set
first (the test_048 pattern), runs the REAL runner, and reads the LIVE CATALOG: the table, its
unique key, RLS on with the backend-only policy, the browser roles' privileges REVOKED (load-bearing
under Supabase's defaults), the app role's grants, idempotency of the file, and the down file's
round trip. The shared database is never altered. The web side (the insert SQL, the count, the
per-user read, ON DELETE SET NULL) is pinned in apps/web/test/founding-redemptions-pg.test.mjs.
"""

from __future__ import annotations

import os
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
UP = MIGRATIONS / "049_v3_founding_redemptions.sql"
DOWN = MIGRATIONS / "down" / "049_v3_founding_redemptions_down.sql"
PRIVS = ("SELECT", "INSERT", "UPDATE", "DELETE")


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
    name = f"m049_{uuid.uuid4().hex[:12]}"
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
                c.execute(
                    "ALTER DEFAULT PRIVILEGES IN SCHEMA public "
                    "GRANT ALL ON SEQUENCES TO anon, authenticated"
                )
            monkeypatch.setenv("DATABASE_URL", dsn)
            migrate.run()
            yield dsn
        finally:
            admin.execute(psycopg.sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(ident))


def _privs(conn: psycopg.Connection, role: str) -> list[str]:
    return [
        p
        for p in PRIVS
        if conn.execute(
            "SELECT has_table_privilege(%s, 'public.founding_redemptions', %s)", (role, p)
        ).fetchone()[0]
    ]


def _seq_usage(conn: psycopg.Connection, role: str) -> bool:
    return conn.execute(
        "SELECT has_sequence_privilege(%s, 'public.founding_redemptions_id_seq', 'USAGE')", (role,)
    ).fetchone()[0]


def _apply(dsn: str, path: Path) -> None:
    with psycopg.connect(dsn) as conn:
        for stmt in migrate.split_sql_statements(path.read_text()):
            conn.execute(stmt)
        conn.commit()


def _shape(conn: psycopg.Connection) -> dict:
    cols = conn.execute(
        "SELECT column_name, data_type, is_nullable FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'founding_redemptions' ORDER BY ordinal_position"
    ).fetchall()
    cons = conn.execute(
        "SELECT contype, pg_get_constraintdef(oid) FROM pg_constraint "
        "WHERE conrelid = 'public.founding_redemptions'::regclass ORDER BY contype, conname"
    ).fetchall()
    pols = conn.execute(
        "SELECT policyname FROM pg_policies WHERE tablename = 'founding_redemptions' ORDER BY 1"
    ).fetchall()
    return {"cols": cols, "cons": cons, "pols": pols}


EXPECTED_COLS = [
    ("id", "bigint", "NO"),
    ("created_at", "timestamp with time zone", "NO"),
    ("user_id", "uuid", "YES"),
    ("provider", "text", "NO"),
    ("provider_subscription_id", "text", "NO"),
    ("coupon_id", "text", "NO"),
]
EXPECTED_CONS = [
    ("f", "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL"),
    ("p", "PRIMARY KEY (id)"),
    ("u", "UNIQUE (provider, provider_subscription_id)"),
]


def test_fresh_migrate_creates_a_backend_only_table(scratch):
    with psycopg.connect(scratch) as conn:
        shape = _shape(conn)
        assert shape["cols"] == EXPECTED_COLS
        assert shape["cons"] == EXPECTED_CONS
        assert ("stemloops_app_all",) in shape["pols"]
        assert conn.execute(
            "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.founding_redemptions'::regclass"
        ).fetchone() == (True,)
        # Supabase grants the browser roles ALL on new tables; 049's REVOKE takes it away.
        assert _privs(conn, "anon") == []
        assert _privs(conn, "authenticated") == []
        assert not _seq_usage(conn, "anon")
        assert not _seq_usage(conn, "authenticated")
        # The web (stemloops_app) reads the count and inserts, nothing more: 011's default
        # privileges grant it UPDATE and DELETE too, and 049 REVOKEs them (append-only).
        assert _privs(conn, "stemloops_app") == ["SELECT", "INSERT"]
        assert _seq_usage(conn, "stemloops_app")
        assert conn.execute(
            "SELECT count(*) FROM public._migrations WHERE filename = %s", (UP.name,)
        ).fetchone() == (1,)


def test_one_row_per_subscription(scratch):
    with psycopg.connect(scratch) as conn:
        ins = (
            "INSERT INTO public.founding_redemptions (user_id, provider, provider_subscription_id, "
            "coupon_id) VALUES (NULL, 'stripe', 'sub_1', 'founding100')"
        )
        conn.execute(ins)
        with pytest.raises(psycopg.errors.UniqueViolation):
            conn.execute(ins)
        conn.rollback()


def test_the_file_is_idempotent_when_applied_again(scratch):
    _apply(scratch, UP)
    _apply(scratch, UP)
    with psycopg.connect(scratch) as conn:
        assert _shape(conn)["cols"] == EXPECTED_COLS
        assert _shape(conn)["cons"] == EXPECTED_CONS
        assert _privs(conn, "anon") == []


def test_down_drops_the_table_and_its_ledger_row_and_the_runner_reapplies_049(scratch):
    _apply(scratch, DOWN)
    with psycopg.connect(scratch) as conn:
        assert conn.execute("SELECT to_regclass('public.founding_redemptions')").fetchone() == (
            None,
        )
        assert conn.execute(
            "SELECT count(*) FROM public._migrations WHERE filename = %s", (UP.name,)
        ).fetchone() == (0,)
    migrate.run()
    with psycopg.connect(scratch) as conn:
        assert _shape(conn)["cols"] == EXPECTED_COLS
        assert conn.execute("SELECT count(*) FROM public.founding_redemptions").fetchone() == (0,)


def test_the_app_role_cannot_update_or_delete_a_counted_sale_and_set_null_still_works(scratch):
    """Under 011's default privileges (CRUD for stemloops_app), 049 leaves the app append-only."""
    uid = str(uuid.uuid4())
    with psycopg.connect(scratch) as conn:
        assert conn.execute(
            "SELECT has_table_privilege('stemloops_app', 'public.founding_redemptions', 'UPDATE'),"
            " has_table_privilege('stemloops_app', 'public.founding_redemptions', 'DELETE'),"
            " has_table_privilege('stemloops_app', 'public.users', 'DELETE')"
        ).fetchone() == (False, False, True), "precondition: 011 grants the app DELETE on users"
        # auth stub -> the handle_new_user trigger writes public.users.
        conn.execute(
            "INSERT INTO auth.users (id, email) VALUES (%s, %s)",
            (uid, f"m049-{uid[:8]}@example.test"),
        )
        conn.execute("SET ROLE stemloops_app")
        conn.execute(
            "INSERT INTO public.founding_redemptions (user_id, provider, provider_subscription_id, "
            "coupon_id) VALUES (%s, 'stripe', 'sub_app', 'founding100') "
            "ON CONFLICT (provider, provider_subscription_id) DO NOTHING",
            (uid,),
        )
        assert conn.execute("SELECT count(*) FROM public.founding_redemptions").fetchone() == (1,)
        for stmt in (
            "UPDATE public.founding_redemptions SET coupon_id = 'x'",
            "DELETE FROM public.founding_redemptions",
        ):
            conn.execute("SAVEPOINT s")
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(stmt)
            conn.execute("ROLLBACK TO SAVEPOINT s")
        # Deleting the account (as the app) keeps the sale counted, anonymous.
        conn.execute("DELETE FROM public.users WHERE id = %s", (uid,))
        assert conn.execute(
            "SELECT user_id, coupon_id FROM public.founding_redemptions"
        ).fetchall() == [(None, "founding100")]
        conn.execute("RESET ROLE")
        conn.rollback()
