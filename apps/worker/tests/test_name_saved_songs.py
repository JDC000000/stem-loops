"""The one-off that names the parts of songs made before part names existed."""

from __future__ import annotations

import json
import os
import uuid

import numpy as np
import psycopg
import pytest

from tests.db_guard import refuse_unless_local, skip_or_fail
from worker import cleanup
from worker import name_saved_songs as names
from worker.structure import allin1_model as model
from worker.structure.parts import Heard

DB = os.environ.get("DATABASE_URL")
PARTS = [{"start_sec": 0, "end_sec": 9, "label": "verse", "confidence": 0.9}]


def _loops(first=0.5, bars=40, bpm=120.0):
    return [{"start_bar": b, "start_sec": first + b * 240 / bpm} for b in range(0, bars, 4)]


def _downbeats(first, seconds=80.0, bpm=120.0):
    curve = np.full(int(seconds * model.FPS), 0.01)
    for t in np.arange(first, seconds, 240 / bpm):
        curve[int(round(t * model.FPS))] = 0.6
    return curve


def test_bars_that_start_on_beat_one_are_kept():
    rows, moved = names.right_bars(_loops(), 120.0, _downbeats(0.5), 80.0)
    assert moved == 0
    assert [r["start_bar"] for r in rows] == list(range(len(rows)))
    assert [r["start_sec"] for r in rows[:3]] == pytest.approx([0.5, 2.5, 4.5])
    assert 78.0 <= rows[-1]["start_sec"] < 80.0


def test_bars_one_beat_off_are_put_right():
    rows, moved = names.right_bars(_loops(), 120.0, _downbeats(1.0), 80.0)
    assert moved == 1
    assert [r["start_sec"] for r in rows[:3]] == pytest.approx([1.0, 3.0, 5.0])


@pytest.mark.parametrize("loops,bpm", [([], 120.0), (_loops(), None), (_loops(), 0.0)])
def test_a_song_with_no_bars_or_tempo_is_not_moved(loops, bpm):
    assert names.right_bars(loops, bpm, _downbeats(1.0), 80.0) == (loops, 0)


def test_a_song_is_read_named_and_leaves_nothing_on_the_disk(monkeypatch, tmp_path):
    folder = tmp_path / "song"
    folder.mkdir()
    keys = []
    heard = Heard([model.Part(0, 80.0, "verse", ())], _downbeats(1.0), {}, 1.0)
    monkeypatch.setattr(names.tmpdirs, "mkdtemp", lambda prefix: str(folder))
    monkeypatch.setattr(names, "download_object", lambda key, path: keys.append(key) or path)
    waits = []
    monkeypatch.setattr(names, "_wait_until_idle", lambda: waits.append(len(keys)))
    monkeypatch.setattr(names, "listen", lambda job_id, paths: heard if len(paths) == 6 else None)
    got = {}
    monkeypatch.setattr(
        names, "song_parts", lambda job_id, h, bars, bpm: got.update(bars=bars, bpm=bpm) or PARTS
    )
    assert names.name_song("j", 120.0, _loops()) == PARTS
    assert sorted(keys) == sorted(
        f"j/_stems/dl/{s}.wav" for s in ("bass", "drums", "guitar", "keys", "other", "vocals")
    )
    assert (got["bars"][0]["start_sec"], got["bpm"]) == (pytest.approx(1.0), 120.0)
    assert not folder.exists()
    assert waits == [6], "it looks again for waiting songs after the download"


@pytest.fixture
def songs(monkeypatch):
    if not DB:
        skip_or_fail("DATABASE_URL is not set, so the song query cannot run")
    refuse_unless_local(("DATABASE_URL", DB))
    monkeypatch.setenv("SONG_PARTS", "")
    monkeypatch.setattr(names, "_wait_until_idle", lambda: None)
    ids: dict[str, str] = {}
    events: dict[str, int] = {}
    old, kept = "now() - interval '3 hours'", "now() + interval '300 days'"

    def add(c, tag, *, status="done", expires=kept, demo=False, ip="names-db", detail=None):
        ids[tag] = jid = str(uuid.uuid4())
        c.execute(
            "INSERT INTO jobs (id, youtube_url, status, client_ip_hash, client_fingerprint, "
            "loop_length_bars, is_demo, bpm, created_at, expires_at) "
            f"VALUES (%s, %s, %s, %s, '', 4, %s, 120, {old}, {expires})",
            (jid, f"https://names-db.invalid/{tag}", status, ip, demo),
        )
        for stage, ago in (("extracting", 60), ("extracting", 30), ("uploading", 10)):
            row = c.execute(
                "INSERT INTO job_events (job_id, stage, phase, detail, created_at) VALUES "
                "(%s, %s, 'completed', %s, now() - %s * interval '1 minute') RETURNING id",
                (jid, stage, json.dumps(detail) if detail else None, ago),
            ).fetchone()
            if ago == 30:
                events[tag] = row[0]

    with psycopg.connect(DB) as c:
        add(c, "plain")
        add(c, "with_detail", detail={"input_trim": 1})
        add(c, "breaks")
        add(c, "named", detail={"song_parts": []})
        add(c, "demo", demo=True)
        add(c, "failed", status="failed")
        add(c, "expired", expires="now() - interval '1 hour'")
        add(c, "purged", ip=cleanup.PURGED_MARKER)
    asked = []

    def name_song(job_id, bpm, loops):
        if job_id not in ids.values():
            return None  # another test's song in the shared database
        asked.append((job_id, bpm))
        if job_id == ids["breaks"]:
            raise RuntimeError("no such file")
        return PARTS

    monkeypatch.setattr(names, "name_song", name_song)
    yield ids, events, asked
    with psycopg.connect(DB) as c:
        c.execute("DELETE FROM jobs WHERE id = ANY(%s::uuid[])", (list(ids.values()),))


def _details(ids):
    with psycopg.connect(DB) as c:
        rows = c.execute(
            "SELECT id, detail FROM job_events WHERE job_id = ANY(%s::uuid[])",
            (list(ids.values()),),
        ).fetchall()
    return dict(rows)


def test_only_kept_finished_songs_without_names_are_named(songs):
    ids, events, asked = songs
    before = _details(ids)
    names.run(1000, write=False)
    assert {a[0] for a in asked} == {ids[t] for t in ("plain", "with_detail", "breaks")}
    assert {a[1] for a in asked} == {120.0}
    assert _details(ids) == before, "without --write nothing is saved"

    out = names.run(1000, write=True)
    assert out["saved"] == 2
    after = _details(ids)
    assert after.pop(events["plain"]) == {"song_parts": PARTS}
    assert after.pop(events["with_detail"]) == {"input_trim": 1, "song_parts": PARTS}
    assert after == {k: v for k, v in before.items() if k in after}, "nothing else changed"

    asked.clear()
    names.run(1000, write=True)
    assert {a[0] for a in asked} == {ids["breaks"]}, "a named song is not done twice"


def test_a_song_blanked_while_it_was_read_is_not_written(songs, monkeypatch):
    ids, events, _ = songs

    def blank(job_id, bpm, loops):
        with psycopg.connect(DB) as c:
            c.execute("UPDATE jobs SET client_ip_hash = 'purged' WHERE id = %s", (job_id,))
        return PARTS

    monkeypatch.setattr(
        names, "name_song", lambda j, b, lp: blank(j, b, lp) if j == ids["plain"] else None
    )
    assert names.run(1000, write=True)["saved"] == 0
    assert _details(ids)[events["plain"]] is None


def test_it_waits_while_a_song_is_queued_or_running(songs, monkeypatch):
    monkeypatch.undo()
    monkeypatch.setenv("DATABASE_URL", DB)
    ids, _, _ = songs
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET status = 'separating' WHERE id = %s", (ids["plain"],))
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        with psycopg.connect(DB) as c:
            c.execute("UPDATE jobs SET status = 'done' WHERE id = %s", (ids["plain"],))

    monkeypatch.setattr(names.time, "sleep", sleep)
    with psycopg.connect(DB) as c:
        others = c.execute(
            "SELECT count(*) FROM jobs WHERE status NOT IN ('done', 'failed', 'separating') "
            "AND expires_at > now()"
        ).fetchone()[0]
    if others:
        pytest.skip("another test left a waiting job in the shared database")
    names._wait_until_idle()
    assert slept == [names.IDLE_POLL_SEC]


def test_it_waits_before_every_song_and_turns_the_model_on(songs, monkeypatch):
    waits = []
    monkeypatch.setattr(names, "_wait_until_idle", lambda: waits.append(1))
    out = names.run(1000, write=False)
    assert len(waits) == out["songs"] >= 3
    assert os.environ["SONG_PARTS"] == "1"


def test_names_saved_meanwhile_are_not_overwritten(songs, monkeypatch):
    ids, events, _ = songs

    def other_run(job_id, bpm, loops):
        if job_id != ids["plain"]:
            return None
        with psycopg.connect(DB) as c:
            c.execute(
                """UPDATE job_events SET detail = '{"song_parts": []}' WHERE id = %s""",
                (events["plain"],),
            )
        return PARTS

    monkeypatch.setattr(names, "name_song", other_run)
    assert names.run(1000, write=True)["saved"] == 0
    assert _details(ids)[events["plain"]] == {"song_parts": []}


def test_a_waiting_row_past_its_expiry_does_not_hold_the_run(songs, monkeypatch):
    monkeypatch.undo()
    monkeypatch.setenv("DATABASE_URL", DB)
    ids, _, _ = songs

    def sleep(seconds):
        raise AssertionError("waited for an expired row")

    monkeypatch.setattr(names.time, "sleep", sleep)
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET status = 'queued' WHERE id = %s", (ids["expired"],))
    names._wait_until_idle()


def test_newest_first_and_skip_gets_past_songs_that_cannot_be_named(songs):
    ids, _, asked = songs
    with psycopg.connect(DB) as c:
        for i, tag in enumerate(("with_detail", "breaks", "plain")):
            c.execute(
                "UPDATE jobs SET created_at = now() + %s * interval '1 day' WHERE id = %s",
                (3 - i, ids[tag]),
            )
    names.run(1, write=False)
    names.run(1, write=False, skip=2)
    assert [a[0] for a in asked] == [ids["with_detail"], ids["plain"]]


def test_bars_that_start_one_beat_late_move_back():
    loops = [{"start_bar": b, "start_sec": 1.0 + b * 2} for b in range(8, 40, 4)]
    rows, moved = names.right_bars(loops, 120.0, _downbeats(0.5), 80.0)
    assert moved == -1
    assert [r["start_sec"] for r in rows[:2]] == pytest.approx([0.5, 2.5])


def test_a_tempo_that_drifts_keeps_its_own_bars():
    starts = [0.5]
    for i in range(9):
        starts.append(starts[-1] + 8.0 + i * 0.1)
    loops = [{"start_bar": 4 * i, "start_sec": t} for i, t in enumerate(starts)]
    curve = np.full(int(90 * model.FPS), 0.01)
    for t in np.interp(np.arange(37), np.arange(0, 40, 4), starts):
        curve[int(round(t * model.FPS))] = 0.6
    rows, moved = names.right_bars(loops, 120.0, curve, 80.0)
    assert moved == 0
    assert [rows[4 * i]["start_sec"] for i in range(9)] == pytest.approx(starts[:9])
