"""btc_compare_backfill against a REAL Postgres (skips without DATABASE_URL; local only).

The prod failure (24A, #414): on the Supabase pooler the startup ``options`` are not
applied, so the pre-fix session setup left the transaction read-write and the script stopped
with ``ReadOnlyViolation``. Here the pooler is modelled by dropping ``options`` before
psycopg connects. Read-only: the only write attempted is refused by the SERVER.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

import psycopg
import pytest

DB = os.environ.get("DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "btc_compare_backfill.py"
_spec = importlib.util.spec_from_file_location("btc_compare_backfill_pg", _SCRIPT)
bcb = importlib.util.module_from_spec(_spec)
sys.modules["btc_compare_backfill_pg"] = bcb
_spec.loader.exec_module(bcb)


def _pooler_connect(dsn, **kw):
    kw.pop("options", None)  # what the pooler does to the startup options
    return psycopg.connect(dsn, **kw)


@pytest.mark.parametrize("connect", [None, _pooler_connect], ids=["direct", "pooler"])
def test_real_session_is_read_only_and_server_refuses_a_write(connect):
    db = bcb.connect_read_only(DB, connect=connect)
    try:
        assert db.query(bcb.VERIFY_SQL) == [("on",)]
        assert db.query(bcb.JOBS_SQL, ("2999-01-01",)) == []
        with pytest.raises(bcb.ReadOnlyViolation):
            db.query("CREATE TABLE btc_backfill_must_not_exist (i int)")
        # past the script guard, the server itself refuses: the transaction is read-only
        with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
            db._conn.execute("CREATE TABLE btc_backfill_must_not_exist (i int)")
    finally:
        db.close()


def test_real_main_runs_end_to_end_on_a_pooler_connection(monkeypatch, capsys):
    monkeypatch.setattr(bcb, "_KLANGIO_CONSTRUCTED", 0)
    undos = []
    real_install = bcb.install_klangio_guard
    monkeypatch.setattr(bcb, "install_klangio_guard", lambda: undos.append(real_install()))
    db = bcb.connect_read_only(DB, connect=_pooler_connect)
    deps = bcb.Deps(
        db=db,
        r2=bcb.ReadOnlyR2(object(), "bucket"),  # never reached: no job is newer than 2999
        btc_runner=lambda *_a: pytest.fail("BTC must not run"),
        chooser=len,
        prober=len,
        preferred="x",
    )
    try:
        assert bcb.main(["--since", "2999-01-01"], deps=deps) == 0
    finally:
        db.close()
        for undo in undos:
            undo()
    out = capsys.readouterr()
    assert out.out.startswith("summary songs=0 "), out
    assert "fatal" not in out.err
