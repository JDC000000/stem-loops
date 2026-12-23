"""Bandmate chord snapshots (JON 30B-KEEPCHORDS; cleanup.py "SET CHORDS").

A bandmate who joined a shared set keeps a song's chord chart after the OWNER's audio expires:
the retention sweep writes `set-chords/<item_id>.json` (contract v1) just before it deletes the
owner's song, and a capped clean-up pass deletes the snapshot once nobody may read it.

Pinned here:
  * without a database (always runs): the snapshot step never raises and never blocks the
    delete; a database without 043/044/051 is tolerated (logged once); `_job_id_of` and the
    orphan sweep never touch `set-chords/`; the clean-up refuses to run unbound.
  * against a REAL local Postgres (skipped without DATABASE_URL): the real sweep over an
    in-memory R2 -- the exact v1 JSON, who gets one and who does not, a failed write still
    deletes the audio and the row, and each clean-up reason.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
import pytest
from psycopg import errors as pg_errors

from tests.db_guard import refuse_unless_local
from worker import cleanup
from worker.storage import r2_uploader

DB = os.environ.get("DATABASE_URL")
needs_db = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")
EMAIL_LIKE = "test-setchords-%@example.com"
PROBE = "setchords-probe"
CHORDS = {"version": 1, "segments": [{"start_sec": 0.0, "end_sec": 2.5, "label": "A:min"}]}


class FakeR2:
    """key -> (body, LastModified). The r2_uploader helpers the sweep uses, in memory."""

    def __init__(self):
        self.objs: dict[str, tuple[bytes, datetime]] = {}
        self.fail_put: Exception | None = None
        self.fail_get: Exception | None = None
        self.puts: list[str] = []
        self.deleted_prefixes: list[str] = []

    def put(self, key: str, body: bytes = b"x", age_hours: float = 0.0) -> None:
        self.objs[key] = (body, datetime.now(UTC) - timedelta(hours=age_hours))

    def age(self, key: str, hours: float) -> None:
        self.objs[key] = (self.objs[key][0], datetime.now(UTC) - timedelta(hours=hours))

    def delete_prefix(self, prefix):
        self.deleted_prefixes.append(prefix)
        keys = [k for k in self.objs if k.startswith(prefix)]
        for k in keys:
            del self.objs[k]
        return len(keys)

    def list_older(self, cutoff, limit=2000, start_after=""):
        return [k for k in sorted(self.objs) if k > start_after and self.objs[k][1] < cutoff][
            :limit
        ]

    def delete_objects(self, keys):
        for k in keys:
            self.objs.pop(k, None)
        return len(keys)

    def get_object_bytes(self, key):
        if self.fail_get:
            raise self.fail_get
        hit = self.objs.get(key)
        return None if hit is None else hit[0]

    def put_json_object(self, key, body):
        if self.fail_put:
            raise self.fail_put
        self.puts.append(key)
        self.put(key, body)

    def doc(self, item_id) -> dict:
        return json.loads(self.objs[r2_uploader.set_chords_r2_key(str(item_id))][0])


def _patch_r2(monkeypatch, fake: FakeR2) -> None:
    for name, fn in (
        ("delete_prefix", fake.delete_prefix),
        ("list_objects_older_than", fake.list_older),
        ("delete_objects", fake.delete_objects),
        ("get_object_bytes", fake.get_object_bytes),
        ("put_json_object", fake.put_json_object),
    ):
        monkeypatch.setattr(cleanup, name, fn)


@pytest.fixture(autouse=True)
def _fresh_cursor(monkeypatch):
    """Every test starts the clean-up pass at the start of the prefix (it is process state)."""
    monkeypatch.setattr(cleanup, "_set_chords_cursor", r2_uploader.SET_CHORDS_PREFIX)


@pytest.fixture
def logs(monkeypatch):
    seen: list[tuple[str, str, dict]] = []
    monkeypatch.setattr(cleanup, "log_structured", lambda lvl, ev, **kw: seen.append((lvl, ev, kw)))
    return seen


# ----------------------------------------------------------------------------- no database


def test_job_id_of_never_names_a_job_for_a_snapshot_key():
    item = str(uuid.uuid4())
    key = r2_uploader.set_chords_r2_key(item)
    assert key == f"set-chords/{item}.json"
    assert cleanup._job_id_of(key) == ""
    assert cleanup._job_id_of(key.upper()) == ""
    assert not r2_uploader.job_object_prefixes(item)[0].startswith("set-chords")
    assert all(not p.startswith("set-chords") for p in r2_uploader.job_object_prefixes(item))
    # It sorts after every job key, which is what lets the clean-up list it with StartAfter.
    for k in (f"{'f' * 8}-0000-0000-0000-000000000000/x", f"jobs/{item}/play.chords.json"):
        assert k < r2_uploader.SET_CHORDS_PREFIX


class _OrphanConn:
    """The orphan pass's two SELECTs: no job is live or known."""

    async def execute(self, sql, params=None):
        class Cur:
            async def fetchall(_self):
                return []

        return Cur()


def test_orphan_sweep_never_deletes_a_snapshot(monkeypatch):
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, cleanup.orphan_sweep_binding())
    cleanup._reset_orphan_brake()
    snap = r2_uploader.set_chords_r2_key(str(uuid.uuid4()))
    stray = f"{uuid.uuid4()}/_input.mp3"
    fake.put(snap, b"{}", age_hours=24 * 30)
    fake.put(stray, age_hours=48)
    try:
        n = asyncio.run(cleanup._sweep_orphaned_objects(_OrphanConn(), float("inf")))
    finally:
        cleanup._reset_orphan_brake()
    assert n == 1 and stray not in fake.objs, "control: a real orphan is still deleted"
    assert snap in fake.objs, "a 30-day-old snapshot is not an orphan"


class _Cur:
    def __init__(self, rows=None):
        self._rows = rows or []

    async def fetchall(self):
        return self._rows

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class FakeConn:
    """Scripted: candidate SELECT returns `job_ids`; statements matching `fail` raise."""

    def __init__(self, job_ids=(), fail: dict[str, BaseException] | None = None):
        self.job_ids = list(job_ids)
        self.fail = fail or {}
        self.log: list[str] = []

    async def execute(self, sql, params=None):
        s = " ".join(sql.split())
        self.log.append(s)
        for frag, exc in self.fail.items():
            if frag in s:
                raise exc
        if s.upper().startswith("SELECT ID::TEXT FROM JOBS"):
            return _Cur([(j,) for j in self.job_ids])
        return _Cur()

    async def commit(self):
        self.log.append("COMMIT")

    async def rollback(self):
        self.log.append("ROLLBACK")


@pytest.mark.parametrize(
    "exc", [pg_errors.UndefinedColumn("no shared_job_id"), pg_errors.UndefinedTable("no 044")]
)
def test_unmigrated_database_snapshot_step_is_skipped_and_logged_once(monkeypatch, logs, exc):
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    monkeypatch.setattr(cleanup, "_set_chords_unmigrated_reported", False)
    cleanup._failed.clear()
    conn = FakeConn(["j1", "j2"], fail={"FROM set_list_songs s": exc})
    assert asyncio.run(cleanup._sweep_expired_jobs(conn, float("inf"))) == (2, 0, 0)
    assert conn.log.count("ROLLBACK TO SAVEPOINT set_chords_snapshot") == 2
    assert [ev for _l, ev, _k in logs].count("set_chords_unmigrated") == 1
    assert fake.deleted_prefixes == ["j1/", "jobs/j1/", "j2/", "jobs/j2/"]


def test_snapshot_query_failure_warns_and_the_job_is_still_swept(monkeypatch, logs):
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    cleanup._failed.clear()
    conn = FakeConn(["j1"], fail={"FROM set_list_songs s": RuntimeError("statement timeout")})
    assert asyncio.run(cleanup._sweep_expired_jobs(conn, float("inf"))) == (1, 0, 0)
    warn = [(lvl, kw) for lvl, ev, kw in logs if ev == "set_chords_snapshot_failed"]
    assert warn and warn[0][0] == "WARN" and warn[0][1]["job_id"] == "j1"
    assert "item_id" in warn[0][1]
    # The snapshot ran first, rolled back to its own savepoint, then the normal transaction.
    i = conn.log.index("ROLLBACK TO SAVEPOINT set_chords_snapshot")
    assert conn.log.index("DELETE FROM jobs WHERE id = %s") > i
    assert "COMMIT" in conn.log and "ROLLBACK" not in conn.log


def test_clean_up_refuses_to_run_unbound_or_braked(monkeypatch):
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    fake.put(r2_uploader.set_chords_r2_key(str(uuid.uuid4())), b"not json", age_hours=5)
    monkeypatch.delenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, raising=False)
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, "0000000000000000")
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, cleanup.orphan_sweep_binding())
    monkeypatch.setattr(cleanup, "_orphan_brake_tripped", True)
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    assert len(fake.objs) == 1
    monkeypatch.setattr(cleanup, "_orphan_brake_tripped", False)
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 1, "control"


def test_clean_up_tolerates_missing_tables_and_logs_once(monkeypatch, logs):
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, cleanup.orphan_sweep_binding())
    monkeypatch.setattr(cleanup, "_orphan_brake_tripped", False)
    monkeypatch.setattr(cleanup, "_set_chords_unmigrated_reported", False)
    item, owner = str(uuid.uuid4()), str(uuid.uuid4())
    body = json.dumps(
        {
            "v": 1,
            "item_id": item,
            "owner_id": owner,
            "input_kind": "youtube",
            "youtube_url": "https://youtu.be/x",
            "job_created_at": "2026-12-01T00:00:00.000000+00:00",
        }
    ).encode()
    fake.put(r2_uploader.set_chords_r2_key(item), body, age_hours=5)
    conn = FakeConn(fail={"library_entries": pg_errors.UndefinedTable("no 043")})
    for _ in range(2):
        assert asyncio.run(cleanup._sweep_set_chords(conn, float("inf"))) == 0
    assert len(fake.objs) == 1, "nothing is deleted without the tables to check against"
    assert [ev for _l, ev, _k in logs].count("set_chords_unmigrated") == 1
    assert "ROLLBACK TO SAVEPOINT set_chords_gc" in conn.log


def test_parse_rejects_every_malformed_shape():
    item, owner = str(uuid.uuid4()), str(uuid.uuid4())
    key = r2_uploader.set_chords_r2_key(item)
    good = {
        "v": 1,
        "item_id": item,
        "owner_id": owner,
        "input_kind": "upload",
        "youtube_url": None,
        "job_created_at": "2026-12-20T18:04:11.123456+00:00",
    }
    assert cleanup._parse_set_chords(key, json.dumps(good).encode()) == good
    for bad in (
        b"not json",
        b"[]",
        b"\xff\xfe",
        json.dumps({**good, "v": 2}).encode(),
        json.dumps({**good, "item_id": str(uuid.uuid4())}).encode(),  # not the key's item
        json.dumps({**good, "owner_id": "nope"}).encode(),
        json.dumps({**good, "input_kind": "demo"}).encode(),
        json.dumps({**good, "job_created_at": "2026-12-20T18:04:11"}).encode(),  # no offset
        json.dumps({**good, "job_created_at": "yesterday"}).encode(),
        json.dumps({**good, "input_kind": "youtube"}).encode(),  # a link with no url
    ):
        assert cleanup._parse_set_chords(key, bad) is None, bad


# ----------------------------------------------------------------------------- real database


def _purge(c: Any) -> None:
    c.rollback()
    like = "(SELECT id FROM public.users WHERE email LIKE %s)"
    c.execute(f"DELETE FROM public.set_lists WHERE user_id IN {like}", (EMAIL_LIKE,))
    c.execute(
        f"DELETE FROM public.jobs WHERE client_ip_hash = %s OR user_id IN {like}",
        (PROBE, EMAIL_LIKE),
    )
    c.execute(f"DELETE FROM public.library_entries WHERE user_id IN {like}", (EMAIL_LIKE,))
    c.execute("DELETE FROM public.users WHERE email LIKE %s", (EMAIL_LIKE,))
    c.execute("DELETE FROM auth.users WHERE email LIKE %s", (EMAIL_LIKE,))
    c.commit()


@pytest.fixture
def env(monkeypatch):
    refuse_unless_local(("DATABASE_URL", DB))
    fake = FakeR2()
    monkeypatch.setattr(cleanup, "DATABASE_URL", DB)
    _patch_r2(monkeypatch, fake)
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, cleanup.orphan_sweep_binding())
    cleanup._reset_orphan_brake()
    monkeypatch.setattr(cleanup, "_set_chords_cursor", r2_uploader.SET_CHORDS_PREFIX)
    cleanup._failed.clear()
    with psycopg.connect(DB) as c:  # type: ignore[arg-type]
        _purge(c)
        yield c, fake
        _purge(c)
    cleanup._failed.clear()
    cleanup._reset_orphan_brake()


def _user(c: Any, tag: str) -> uuid.UUID:
    uid = uuid.uuid4()
    c.execute(
        "INSERT INTO auth.users (id, email, aud, role, encrypted_password, "
        "email_confirmed_at, created_at, updated_at) "
        "VALUES (%s, %s, 'authenticated', 'authenticated', 'x', now(), now(), now())",
        (uid, f"test-setchords-{tag}-{uid.hex[:8]}@example.com"),
    )
    c.commit()
    return uid


def _job(
    c: Any,
    fake: FakeR2,
    user,
    *,
    url: str | None = "https://youtu.be/kc000000001",
    status: str = "done",
    demo: bool = False,
    chords: bool = True,
    loops: bool = True,
    key: str | None = "A minor",
) -> str:
    jid = str(uuid.uuid4())
    upload = url is None
    age_h = 7 * 24 + 1  # past the 24 h and the signed-in Free 7 days on any date
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, youtube_url, upload_r2_key, original_filename, "
        "  status, client_ip_hash, client_fingerprint, user_id, loop_length_bars, title, "
        "  bpm, musical_key, created_at, expires_at) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, '', %s, 4, 'Song', 120, %s, "
        "  now() - (%s * interval '1 hour'), now() - (%s * interval '1 hour') + interval '24 hours')",
        (
            jid,
            "upload" if upload else "youtube",
            url,
            f"{jid}/_input.mp3" if upload else None,
            "take.wav" if upload else None,
            status,
            PROBE,
            user,
            key,
            age_h,
            age_h,
        ),
    )
    if demo:
        c.execute("UPDATE public.jobs SET is_demo = true WHERE id = %s", (jid,))
    if loops:
        # Inserted out of order: the snapshot must hold readChart's ORDER BY start_sec, stem.
        for stem, start, end, label, conf in (
            ("drums", "8.5", "16.25", "chorus", 0.75),
            ("bass", "0", "8.5", "intro", None),
            ("drums", "0", "8.5", "intro", 0.5),
        ):
            c.execute(
                "INSERT INTO public.loops (id, job_id, stem, section_label, energy_class, "
                "  start_sec, end_sec, start_bar, bar_count, bpm, r2_key, filename, "
                "  section_confidence) "
                "VALUES (%s, %s, %s, %s, 'mid', %s, %s, 0, 4, 120.5, %s, 'x.wav', %s)",
                (uuid.uuid4(), jid, stem, label, start, end, f"{jid}/{stem}/{start}.wav", conf),
            )
    c.commit()
    fake.put(f"{jid}/_stems/play/drums.opus")
    if chords:
        fake.put(r2_uploader.play_chords_r2_key(jid), json.dumps(CHORDS).encode())
    return jid


def _item(c: Any, list_owner, shared_job: str | None, *, url="https://youtu.be/kc000000001") -> str:
    lid = c.execute(
        "INSERT INTO public.set_lists (user_id, name) VALUES (%s, %s) RETURNING id::text",
        (list_owner, f"Band {uuid.uuid4().hex[:6]}"),
    ).fetchone()[0]
    item = c.execute(
        "INSERT INTO public.set_list_songs (set_list_id, source, youtube_url, title, position, "
        "  shared_job_id) VALUES (%s, %s, %s, 'Song', 0, %s) RETURNING item_id::text",
        (lid, "link" if url else "upload", url, shared_job),
    ).fetchone()[0]
    c.commit()
    return item


def _sweep() -> dict:
    out: dict = {}
    for _ in range(10):
        res = asyncio.run(cleanup.sweep_expired())
        for k, v in res.items():
            out[k] = out.get(k, 0) + v
        if res["jobs"] == 0 and res["anonymised"] == 0:
            return out
    raise AssertionError("the sweep never went quiet")


def _exists(c: Any, jid: str) -> bool:
    return c.execute("SELECT 1 FROM public.jobs WHERE id = %s", (jid,)).fetchone() is not None


def _snap_key(item: str) -> str:
    return r2_uploader.set_chords_r2_key(item)


@needs_db
def test_snapshot_has_the_exact_v1_shape_and_the_audio_still_goes(env):
    c, fake = env
    owner, mate = _user(c, "owner"), _user(c, "mate")
    j = _job(c, fake, owner)
    created = c.execute("SELECT created_at FROM public.jobs WHERE id = %s", (j,)).fetchone()[0]
    item = _item(c, mate, j)
    before = datetime.now(UTC)
    _sweep()
    assert not _exists(c, j)
    assert not [k for k in fake.objs if k.startswith((f"{j}/", f"jobs/{j}/"))], "audio deleted"
    doc = fake.doc(item)
    written_at = doc.pop("written_at")
    assert datetime.fromisoformat(written_at) >= before - timedelta(seconds=1)
    assert datetime.fromisoformat(written_at).utcoffset() == timedelta(0)
    assert doc == {
        "v": 1,
        "item_id": item,
        "owner_id": str(owner),
        "job_id": j,
        "job_created_at": created.astimezone(UTC).isoformat(timespec="microseconds"),
        "input_kind": "youtube",
        "youtube_url": "https://youtu.be/kc000000001",
        "musical_key": "A minor",
        "chords": CHORDS,
        "loops": [
            {
                "section_label": "intro",
                "start_sec": "0",
                "end_sec": "8.5",
                "bar_count": 4,
                "bpm": "120.5",
                "section_confidence": None,
            },
            {
                "section_label": "intro",
                "start_sec": "0",
                "end_sec": "8.5",
                "bar_count": 4,
                "bpm": "120.5",
                "section_confidence": 0.5,
            },
            {
                "section_label": "chorus",
                "start_sec": "8.5",
                "end_sec": "16.25",
                "bar_count": 4,
                "bpm": "120.5",
                "section_confidence": 0.75,
            },
        ],
    }
    # job_created_at always carries microseconds and an offset; and it is the library entry's
    # first_created_at, as the web side compares it (::timestamptz).
    assert len(doc["job_created_at"]) == len("2026-12-20T18:04:11.123456+00:00")
    assert (
        c.execute(
            "SELECT count(*) FROM public.library_entries WHERE user_id = %s "
            "  AND first_created_at = %s::timestamptz",
            (owner, doc["job_created_at"]),
        ).fetchone()[0]
        == 1
    )


@needs_db
def test_upload_snapshot_has_no_url_and_matches_the_upload_entry(env):
    c, fake = env
    owner, mate = _user(c, "owner"), _user(c, "mate")
    j = _job(c, fake, owner, url=None, key=None)
    item = _item(c, mate, j, url=None)
    _sweep()
    doc = fake.doc(item)
    assert (doc["input_kind"], doc["youtube_url"], doc["musical_key"]) == ("upload", None, None)
    assert (
        c.execute(
            "SELECT count(*) FROM public.library_entries WHERE user_id = %s AND input_kind = 'upload' "
            "  AND first_created_at = %s::timestamptz",
            (owner, doc["job_created_at"]),
        ).fetchone()[0]
        == 1
    )


@needs_db
def test_one_snapshot_per_bandmate_item_none_for_the_owners_own_list(env):
    c, fake = env
    owner, a, b = _user(c, "owner"), _user(c, "a"), _user(c, "b")
    j = _job(c, fake, owner)
    own = _item(c, owner, j)
    ia, ib = _item(c, a, j), _item(c, b, j)
    _sweep()
    assert sorted(fake.puts) == sorted([_snap_key(ia), _snap_key(ib)])
    assert _snap_key(own) not in fake.objs


@needs_db
def test_no_snapshot_for_a_failed_job_or_a_missing_chord_file(env):
    c, fake = env
    owner, mate = _user(c, "owner"), _user(c, "mate")
    failed = _job(c, fake, owner, status="failed", url="https://youtu.be/kcfailed001")
    nochords = _job(c, fake, owner, chords=False, url="https://youtu.be/kcnochord01")
    i1 = _item(c, mate, failed, url="https://youtu.be/kcfailed001")
    i2 = _item(c, mate, nochords, url="https://youtu.be/kcnochord01")
    _sweep()
    assert fake.puts == []
    assert not _exists(c, failed) and not _exists(c, nochords), "both still swept"
    assert _snap_key(i1) not in fake.objs and _snap_key(i2) not in fake.objs


@needs_db
def test_no_snapshot_for_demo_purged_or_tombstoned_owner(env):
    """The filter itself (a demo is never a sweep candidate, so call the step directly)."""
    c, fake = env
    owner, gone, mate = _user(c, "owner"), _user(c, "gone"), _user(c, "mate")
    demo = _job(c, fake, owner, demo=True, url="https://youtu.be/kcdemo00001")
    shell = _job(c, fake, owner, url="https://youtu.be/kcshell0001")
    c.execute("UPDATE public.jobs SET client_ip_hash = 'purged' WHERE id = %s", (shell,))
    tomb = _job(c, fake, gone, url="https://youtu.be/kctomb00001")
    for jid, url in ((demo, "kcdemo00001"), (shell, "kcshell0001"), (tomb, "kctomb00001")):
        _item(c, mate, jid, url=f"https://youtu.be/{url}")
    c.execute("UPDATE public.users SET deleted_at = now() WHERE id = %s", (gone,))
    c.commit()
    control = _job(c, fake, owner, url="https://youtu.be/kcctrl00001")
    _item(c, mate, control, url="https://youtu.be/kcctrl00001")

    async def run(jid):
        async with await psycopg.AsyncConnection.connect(DB) as ac:
            n = await cleanup._snapshot_set_chords(ac, jid)
            await ac.commit()
            return n

    assert [asyncio.run(run(j)) for j in (demo, shell, tomb)] == [0, 0, 0]
    assert fake.puts == []
    assert asyncio.run(run(control)) == 1, "control"


@needs_db
@pytest.mark.parametrize("where", ["put", "get"])
def test_a_failed_snapshot_still_deletes_the_audio_and_the_row(env, logs, where):
    c, fake = env
    owner, mate = _user(c, "owner"), _user(c, "mate")
    j = _job(c, fake, owner)
    item = _item(c, mate, j)
    if where == "put":
        fake.fail_put = RuntimeError("r2 put 503")
    else:
        fake.fail_get = RuntimeError("r2 get 503")
    _sweep()
    assert not _exists(c, j), "the row is deleted on time"
    assert not [k for k in fake.objs if k.startswith((f"{j}/", f"jobs/{j}/"))], "audio deleted"
    assert _snap_key(item) not in fake.objs
    warns = [(lvl, kw) for lvl, ev, kw in logs if ev == "set_chords_snapshot_failed"]
    assert warns and all(lvl == "WARN" for lvl, _ in warns)
    assert {(kw["job_id"], kw["item_id"]) for _l, kw in warns} == {(j, item)}


# ---- clean-up pass


def _snapshot_for(c: Any, fake: FakeR2, *, url: str | None = "https://youtu.be/kc000000001"):
    owner, mate = _user(c, "owner"), _user(c, "mate")
    j = _job(c, fake, owner, url=url)
    item = _item(c, mate, j, url=url)
    _sweep()
    assert _snap_key(item) in fake.objs
    fake.age(_snap_key(item), 2)
    return owner, mate, item


@needs_db
@pytest.mark.parametrize("url", ["https://youtu.be/kc000000001", None], ids=["link", "upload"])
def test_clean_up_keeps_a_snapshot_with_its_library_entry(env, url):
    c, fake = env
    _o, _m, item = _snapshot_for(c, fake, url=url)
    assert _sweep()["set_chords_deleted"] == 0
    assert _snap_key(item) in fake.objs


@needs_db
def test_clean_up_skips_young_snapshots(env):
    c, fake = env
    _o, _m, item = _snapshot_for(c, fake)
    c.execute("DELETE FROM public.set_list_songs WHERE item_id = %s", (item,))
    c.commit()
    fake.age(_snap_key(item), 0.5)
    assert _sweep()["set_chords_deleted"] == 0, "younger than an hour: not looked at"
    assert _snap_key(item) in fake.objs
    fake.age(_snap_key(item), 1.5)
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs


def _reasons(logs) -> list[str]:
    return [kw["reason"] for _l, ev, kw in logs if ev == "set_chords_deleted"]


@needs_db
def test_clean_up_deletes_when_the_bandmate_drops_the_item(env, logs):
    c, fake = env
    _o, _m, item = _snapshot_for(c, fake)
    c.execute("DELETE FROM public.set_list_songs WHERE item_id = %s", (item,))
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs and _reasons(logs) == ["no_item"]


@needs_db
def test_clean_up_deletes_when_the_owner_removes_the_song(env, logs):
    c, fake = env
    owner, _m, item = _snapshot_for(c, fake)
    c.execute("DELETE FROM public.library_entries WHERE user_id = %s", (owner,))
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs and _reasons(logs) == ["no_library_entry"]


@needs_db
def test_clean_up_deletes_an_upload_whose_entry_is_a_different_song(env, logs):
    c, fake = env
    owner, _m, item = _snapshot_for(c, fake, url=None)
    c.execute(
        "UPDATE public.library_entries SET first_created_at = first_created_at "
        "  + interval '1 microsecond' WHERE user_id = %s",
        (owner,),
    )
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _reasons(logs) == ["no_library_entry"]


@needs_db
def test_clean_up_deletes_when_the_owner_is_tombstoned_or_missing(env, logs):
    c, fake = env
    owner, mate, item = _snapshot_for(c, fake)
    # Tombstoned: deleted_at set, the account row still there (deletion in progress).
    c.execute("UPDATE public.users SET deleted_at = now() WHERE id = %s", (owner,))
    c.commit()
    # Missing: a snapshot naming an owner the database has never had.
    ghost_item = _item(c, mate, None, url="https://youtu.be/kcghost0001")
    doc = fake.doc(item)
    doc.update(item_id=ghost_item, owner_id=str(uuid.uuid4()))
    fake.put(_snap_key(ghost_item), json.dumps(doc).encode(), age_hours=2)
    assert _sweep()["set_chords_deleted"] == 2
    assert _snap_key(item) not in fake.objs and _snap_key(ghost_item) not in fake.objs
    assert sorted(_reasons(logs)) == ["owner_gone", "owner_gone"]


@needs_db
def test_clean_up_deletes_an_unparseable_snapshot(env, logs):
    c, fake = env
    key = _snap_key(str(uuid.uuid4()))
    fake.put(key, b"{not json", age_hours=2)
    assert _sweep()["set_chords_deleted"] == 1
    assert key not in fake.objs and _reasons(logs) == ["unparseable"]


@needs_db
def test_clean_up_pages_past_kept_snapshots(env, monkeypatch, logs):
    c, fake = env
    monkeypatch.setattr(cleanup, "SET_CHORDS_LIST_BATCH", 2)
    _o, _m, kept = _snapshot_for(c, fake)
    _o2, _m2, kept2 = _snapshot_for(c, fake)
    bad = [_snap_key(str(uuid.uuid4())) for _ in range(3)]
    for k in bad:
        fake.put(k, b"x", age_hours=2)
    assert _sweep()["set_chords_deleted"] == 3
    assert _snap_key(kept) in fake.objs and _snap_key(kept2) in fake.objs
    assert not [k for k in bad if k in fake.objs]


# ---- R1 additions (PR 1099: fable + sonnet rows, de-duplicated)


def _late_key(n: int) -> str:
    """A snapshot key that sorts after the random item ids the tests make."""
    return _snap_key(f"ffffffff-ffff-4fff-bfff-{n:012x}")


def _bound(monkeypatch) -> FakeR2:
    fake = FakeR2()
    _patch_r2(monkeypatch, fake)
    monkeypatch.setenv(cleanup.ORPHAN_SWEEP_BINDING_ENV, cleanup.orphan_sweep_binding())
    monkeypatch.setattr(cleanup, "_orphan_brake_tripped", False)
    return fake


def test_clean_up_never_touches_a_key_outside_the_prefix(monkeypatch):
    fake = _bound(monkeypatch)
    fake.put(_late_key(1), b"not json", age_hours=5)
    others = ["set-chords0/x.json", "tmp/not-a-snapshot", "uploads/zz.json", "zz"]
    for other in others:
        fake.put(other, b"not json", age_hours=5)
    reads: list[str] = []
    real_get = fake.get_object_bytes

    def get(key):
        reads.append(key)
        return real_get(key)

    monkeypatch.setattr(cleanup, "get_object_bytes", get)
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 1
    assert sorted(fake.objs) == others
    assert reads == [_late_key(1)], "nothing outside set-chords/ is even read"


def test_clean_up_stops_at_its_cap_and_at_the_deadline(monkeypatch):
    fake = _bound(monkeypatch)
    monkeypatch.setattr(cleanup, "MAX_SET_CHORDS_CHECKED_PER_SWEEP", 2)
    for n in range(3):
        fake.put(_late_key(n), b"not json", age_hours=5)
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), 0.0)) == 0, "deadline passed"
    assert len(fake.objs) == 3
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 2, "cap"
    assert sorted(fake.objs) == [_late_key(2)]
    assert cleanup._set_chords_cursor == _late_key(1), "resumes after the last key checked"
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 1
    assert cleanup._set_chords_cursor == r2_uploader.SET_CHORDS_PREFIX, "end: starts over"


def test_clean_up_keeps_a_snapshot_it_could_not_read(monkeypatch, logs):
    fake = _bound(monkeypatch)
    fake.put(_late_key(1), b"not json", age_hours=5)
    fake.fail_get = RuntimeError("r2 get 503")
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    assert _late_key(1) in fake.objs
    assert [ev for _l, ev, _k in logs] == ["set_chords_read_failed"]


def test_clean_up_failure_never_escapes_the_sweep(monkeypatch, logs):
    _bound(monkeypatch)

    def boom(*a, **k):
        raise RuntimeError("r2 list 503")

    monkeypatch.setattr(cleanup, "list_objects_older_than", boom)
    conn = FakeConn()
    assert asyncio.run(cleanup._sweep_set_chords_best_effort(conn, float("inf"))) == 0
    assert conn.log == ["ROLLBACK"]
    assert [(lvl, ev) for lvl, ev, _k in logs] == [("ERROR", "set_chords_sweep_failed")]


@pytest.mark.parametrize("code", ["NoSuchKey", "404", "SlowDown", "AccessDenied"])
def test_get_object_bytes_is_none_only_for_a_missing_key(monkeypatch, code):
    from botocore.exceptions import ClientError

    class C:
        def get_object(self, **kw):
            raise ClientError({"Error": {"Code": code}}, "GetObject")

    monkeypatch.setenv("R2_BUCKET_NAME", "b")
    monkeypatch.setattr(r2_uploader, "_r2", lambda: C())
    if code in ("NoSuchKey", "404"):
        assert r2_uploader.get_object_bytes("k") is None
    else:
        with pytest.raises(ClientError):
            r2_uploader.get_object_bytes("k")


@needs_db
def test_one_failed_put_does_not_cost_the_other_bandmate(env, monkeypatch, logs):
    c, fake = env
    owner, a, b = _user(c, "owner"), _user(c, "a"), _user(c, "b")
    j = _job(c, fake, owner)
    first, second = sorted([_item(c, a, j), _item(c, b, j)])
    real_put = fake.put_json_object

    def put(key, body):
        if key == _snap_key(first):
            raise RuntimeError("r2 put 503")
        real_put(key, body)

    monkeypatch.setattr(cleanup, "put_json_object", put)
    _sweep()
    assert not _exists(c, j)
    assert fake.puts == [_snap_key(second)]
    assert _snap_key(first) not in fake.objs and _snap_key(second) in fake.objs
    assert [kw["item_id"] for _l, ev, kw in logs if ev == "set_chords_snapshot_failed"] == [first]


@needs_db
def test_clean_up_keeps_a_real_snapshot_it_cannot_read(env, logs):
    c, fake = env
    _o, _m, item = _snapshot_for(c, fake)
    fake.fail_get = RuntimeError("r2 get 503")
    assert _sweep()["set_chords_deleted"] == 0
    assert _snap_key(item) in fake.objs
    assert "set_chords_read_failed" in [ev for _l, ev, _k in logs]


@needs_db
def test_clean_up_deletes_a_link_when_the_owner_kept_only_another_song(env, logs):
    c, fake = env
    owner, _m, item = _snapshot_for(c, fake)
    c.execute(
        "UPDATE public.library_entries SET youtube_url = 'https://youtu.be/kcother0001' "
        "WHERE user_id = %s",
        (owner,),
    )
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs and _reasons(logs) == ["no_library_entry"]


@needs_db
def test_clean_up_another_users_entry_for_the_same_link_does_not_keep_it(env, logs):
    c, fake = env
    owner, mate, item = _snapshot_for(c, fake)
    c.execute("UPDATE public.library_entries SET user_id = %s WHERE user_id = %s", (mate, owner))
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs and _reasons(logs) == ["no_library_entry"]


@needs_db
def test_clean_up_deletes_an_upload_when_only_a_link_entry_has_its_timestamp(env, logs):
    c, fake = env
    owner, _m, item = _snapshot_for(c, fake, url=None)
    c.execute(
        "UPDATE public.library_entries SET input_kind = 'youtube', original_filename = NULL, "
        "  youtube_url = 'https://youtu.be/kcother0002' WHERE user_id = %s",
        (owner,),
    )
    c.commit()
    assert _sweep()["set_chords_deleted"] == 1
    assert _snap_key(item) not in fake.objs and _reasons(logs) == ["no_library_entry"]


@needs_db
def test_clean_up_pages_past_a_full_batch_of_kept_snapshots(env, monkeypatch):
    c, fake = env
    monkeypatch.setattr(cleanup, "SET_CHORDS_LIST_BATCH", 2)
    kept = [_snapshot_for(c, fake)[2] for _ in range(2)]
    fake.put(_late_key(1), b"not json", age_hours=2)
    assert _sweep()["set_chords_deleted"] == 1
    assert _late_key(1) not in fake.objs and all(_snap_key(k) in fake.objs for k in kept)


@needs_db
def test_clean_up_cap_resumes_so_later_dead_snapshots_are_reached(env, monkeypatch):
    c, fake = env
    monkeypatch.setattr(cleanup, "MAX_SET_CHORDS_CHECKED_PER_SWEEP", 2)
    kept = [_snapshot_for(c, fake)[2] for _ in range(2)]
    dead = _late_key(1)  # sorts after every kept one
    fake.put(dead, b"x", age_hours=2)
    first = asyncio.run(cleanup.sweep_expired())["set_chords_deleted"]
    assert first == 0 and dead in fake.objs, "the cap stops this pass at the two kept ones"
    assert asyncio.run(cleanup.sweep_expired())["set_chords_deleted"] == 1
    assert dead not in fake.objs and all(_snap_key(k) in fake.objs for k in kept)


@needs_db
def test_clean_up_cursor_wraps_to_the_start_of_the_prefix(env, monkeypatch, logs):
    c, fake = env
    monkeypatch.setattr(cleanup, "MAX_SET_CHORDS_CHECKED_PER_SWEEP", 2)
    items = sorted(_snapshot_for(c, fake)[2] for _ in range(3))
    for _ in range(2):  # pass 1 checks items 0 and 1, pass 2 checks item 2 and hits the end
        assert asyncio.run(cleanup.sweep_expired())["set_chords_deleted"] == 0
    c.execute("DELETE FROM public.set_list_songs WHERE item_id = %s", (items[0],))
    c.commit()
    assert asyncio.run(cleanup.sweep_expired())["set_chords_deleted"] == 1, "back at the start"
    assert _snap_key(items[0]) not in fake.objs and _reasons(logs) == ["no_item"]


def test_clean_up_cap_on_a_batch_boundary_resumes_after_that_batch(monkeypatch):
    """Production shape: the cap (2000) is a whole number of listing batches (4 x 500)."""
    fake = _bound(monkeypatch)
    monkeypatch.setattr(cleanup, "SET_CHORDS_LIST_BATCH", 2)
    monkeypatch.setattr(cleanup, "MAX_SET_CHORDS_CHECKED_PER_SWEEP", 2)
    for n in range(5):
        fake.put(_late_key(n), b"not json", age_hours=5)
    reads: list[str] = []

    def get(key):
        reads.append(key)
        raise RuntimeError("r2 get 503")  # every snapshot is kept, so only the cursor moves

    monkeypatch.setattr(cleanup, "get_object_bytes", get)
    for _ in range(3):
        assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    assert reads == [_late_key(n) for n in range(5)], "each key once, none skipped or redone"
    assert cleanup._set_chords_cursor == r2_uploader.SET_CHORDS_PREFIX, "end: starts over"
    reads.clear()
    assert asyncio.run(cleanup._sweep_set_chords(FakeConn(), float("inf"))) == 0
    assert reads == [_late_key(0), _late_key(1)], "the next cycle starts at the first key"
