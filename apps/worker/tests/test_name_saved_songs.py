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


def _part(start, label, confidence):
    return {"start_sec": start, "end_sec": start + 10, "label": label, "confidence": confidence}


NAMED = [
    _part(0, "intro", 0.9),
    _part(10, "solo", 0.4),
    _part(20, "solo", 0.6),
    _part(30, "solo", 0.5),
    _part(40, "verse", 0.3),
]
AGAIN = [
    _part(0, "verse", 0.8),
    _part(10, "instrumental", 0.35),
    _part(20, "instrumental", 0.5),
    _part(30, "solo", 0.45),
    _part(40, "chorus", 0.7),
]
RENAMED = [NAMED[0], _part(10, "instrumental", 0.35), *NAMED[2:]]


def test_only_a_weak_solo_that_is_no_longer_one_gets_the_new_name_and_score():
    assert names.without_weak_solos(NAMED, AGAIN) == RENAMED


def test_a_song_cut_differently_now_is_left_alone():
    assert names.without_weak_solos(NAMED, AGAIN[:-1]) is None
    assert names.without_weak_solos(NAMED, [{**AGAIN[0], "start_sec": 1}, *AGAIN[1:]]) is None
    assert names.without_weak_solos(NAMED, [*AGAIN[:-1], _part(41, "chorus", 0.7)]) is None
    assert names.without_weak_solos(NAMED, [*AGAIN[:-1], {**AGAIN[-1], "end_sec": 51}]) is None


@pytest.mark.parametrize(("sung", "found"), [(0.2, PARTS), (0.25, []), (0.6, [])])
def test_only_a_song_with_little_singing_is_named_when_asked(monkeypatch, sung, found):
    power = {s: np.ones(160) for s in ("drums", "bass", "guitar", "keys", "other")}
    power["vocals"] = np.where(np.arange(160) < 160 * sung, 1.0, 0.0)
    heard = Heard([model.Part(0, 80.0, "verse", ())], _downbeats(0.5), power, 1.0)
    monkeypatch.setattr(names, "download_object", lambda key, path: path)
    monkeypatch.setattr(names, "_wait_until_idle", lambda: None)
    monkeypatch.setattr(names, "listen", lambda job_id, paths: heard)
    monkeypatch.setattr(names, "song_parts", lambda *a: PARTS)
    assert names.name_song("j", 120.0, _loops(), unsung_only=True) == found
    assert names.name_song("j", 120.0, _loops()) == PARTS


@pytest.fixture
def weak(songs, monkeypatch):
    """The owner's ``named`` has a weak solo, ``with_detail`` only a sure one; the songs that must
    not be read (hidden ones, ``plain`` of someone else) have a weak one too."""
    ids, events, _ = songs
    sure = [_part(0, "solo", 0.6), _part(10, "verse", 0.2)]
    owner, other = str(uuid.uuid4()), str(uuid.uuid4())
    with psycopg.connect(DB) as c:
        for user in (owner, other):
            c.execute(
                "INSERT INTO auth.users (id, email, aud, role, encrypted_password, "
                "email_confirmed_at, created_at, updated_at) "
                "VALUES (%s, %s, 'authenticated', 'authenticated', 'x', now(), now(), now())",
                (user, f"{user}@names-db.invalid"),
            )
            c.execute(
                "INSERT INTO users (id, email) VALUES (%s, %s) ON CONFLICT (id) DO NOTHING",
                (user, f"{user}@names-db.invalid"),
            )
        for tag, jid in ids.items():
            c.execute(
                "UPDATE jobs SET user_id = %s WHERE id = %s",
                (other if tag == "plain" else owner, jid),
            )
        for tag, parts in {
            **dict.fromkeys(("named", "plain", "demo", "failed", "expired", "purged"), NAMED),
            "with_detail": sure,
        }.items():
            c.execute(
                "UPDATE job_events SET detail = %s WHERE id = %s",
                (json.dumps({"input_trim": 1, "song_parts": parts}), events[tag]),
            )
    asked = []

    def name_song(job_id, bpm, loops, unsung_only=False):
        asked.append((job_id, bpm, loops, unsung_only, os.environ["SONG_PARTS"]))
        return AGAIN

    monkeypatch.setattr(names, "name_song", name_song)
    yield ids, events, asked, owner
    with psycopg.connect(DB) as c:
        c.execute("DELETE FROM jobs WHERE id = ANY(%s::uuid[])", (list(ids.values()),))
        c.execute("DELETE FROM auth.users WHERE id = ANY(%s::uuid[])", ([owner, other],))


def _counts(**some):
    zero = {"songs": 1, "sung": 0, "same": 0, "renamed": 0, "saved": 0, "skipped": 0}
    return {**zero, **some}


def test_weak_solos_are_renamed_in_one_owners_kept_songs_only(weak, monkeypatch, capsys):
    ids, events, asked, owner = weak
    waits = []
    monkeypatch.setattr(names, "_wait_until_idle", lambda: waits.append(1))
    with psycopg.connect(DB) as c:
        c.execute(
            "INSERT INTO loops (id, job_id, stem, start_bar, bar_count, start_sec, end_sec, "
            "r2_key, filename, section_label, energy_class) "
            "VALUES (%s, %s, 'drums', 0, 4, 0.5, 8.5, %s, 'l.wav', 'verse', 'mid')",
            (str(uuid.uuid4()), ids["named"], f"{ids['named']}/l.wav"),
        )
    before = _details(ids)
    assert names.rename_weak_solos(owner, 1000, write=False) == _counts(renamed=1)
    assert asked == [(ids["named"], 120.0, [{"start_bar": 0, "start_sec": 0.5}], True, "1")]
    assert waits == [1], "songs people are waiting for come first"
    assert _details(ids) == before, "without --write nothing is saved"
    shown = capsys.readouterr()
    assert shown.out == f"{ids['named'][:8]} 10s:solo(0.4)>instrumental\n"
    assert "saved_song_renaming" not in shown.err

    assert names.rename_weak_solos(owner, 1000, write=True) == _counts(renamed=1, saved=1)
    after = _details(ids)
    assert after.pop(events["named"]) == {"input_trim": 1, "song_parts": RENAMED}
    assert after == {k: v for k, v in before.items() if k in after}, "nothing else changed"
    log = capsys.readouterr().err
    assert f'event_id\\": {events["named"]}, \\"solos\\": [[10, 0.4]]' in log, "all an undo needs"
    assert "not_renamed" not in log

    # 0:30 is still a weak solo: the song is read again and not changed.
    assert names.rename_weak_solos(owner, 1000, write=True) == _counts(same=1)


def test_the_newest_songs_come_first_up_to_the_limit(weak):
    ids, events, asked, owner = weak
    with psycopg.connect(DB) as c:
        c.execute(
            "UPDATE job_events SET detail = %s WHERE id = %s",
            (json.dumps({"song_parts": NAMED}), events["with_detail"]),
        )
        c.execute(
            "UPDATE jobs SET created_at = now() + interval '1 day' WHERE id = %s",
            (ids["with_detail"],),
        )
    names.rename_weak_solos(owner, 1, write=False)
    assert [a[0] for a in asked] == [ids["with_detail"]]
    names.rename_weak_solos(owner, 2, write=False)
    assert [a[0] for a in asked[1:]] == [ids["with_detail"], ids["named"]]


def test_fractional_seconds_and_scores_are_matched_exactly(weak, monkeypatch, capsys):
    ids, events, _, owner = weak

    def part(start, end, label, confidence):
        return {"start_sec": start, "end_sec": end, "label": label, "confidence": confidence}

    saved = (
        '[{"start_sec": 0.433, "end_sec": 12.345, "label": "solo", "confidence": 0.599},'
        ' {"start_sec": 12.345, "end_sec": 200.010, "label": "solo", "confidence": 0.60}]'
    )
    with psycopg.connect(DB) as c:
        c.execute(
            "UPDATE job_events SET detail = jsonb_build_object('song_parts', %s::jsonb) "
            "WHERE id = %s",
            (saved, events["named"]),
        )
    again = [part(0.433, 12.345, "instrumental", 0.5), part(12.345, 200.01, "instrumental", 0.5)]
    monkeypatch.setattr(names, "name_song", lambda *a, **k: again)
    assert names.rename_weak_solos(owner, 1000, write=True)["saved"] == 1
    assert _details(ids)[events["named"]] == {
        "song_parts": [again[0], part(12.345, 200.01, "solo", 0.6)]
    }
    assert 'solos\\": [[0.433, 0.599]]' in capsys.readouterr().err


def _name_a_part(job_id, owner):
    with psycopg.connect(DB) as c:
        c.execute(
            "INSERT INTO song_part_fixes (job_id, user_id, start_ms, name) "
            "VALUES (%s, %s, 20000, 'Main riff')",
            (job_id, owner),
        )


def test_a_song_whose_owner_named_a_part_is_not_read(weak):
    ids, _, asked, owner = weak
    _name_a_part(ids["named"], owner)
    assert names.rename_weak_solos(owner, 1000, write=True) == _counts(songs=0)
    assert asked == []


@pytest.mark.parametrize("change", ["purged", "named again", "cleared", "owner named a part"])
def test_a_song_changed_while_it_was_read_keeps_the_change(weak, monkeypatch, capsys, change):
    ids, events, _, owner = weak

    def meanwhile(job_id, bpm, loops, unsung_only):
        if change == "owner named a part":
            _name_a_part(job_id, owner)
            return AGAIN
        with psycopg.connect(DB) as c:
            if change == "purged":
                c.execute("UPDATE jobs SET client_ip_hash = 'purged' WHERE id = %s", (job_id,))
            else:
                detail = json.dumps({"song_parts": PARTS}) if change == "named again" else None
                c.execute(
                    "UPDATE job_events SET detail = %s WHERE id = %s", (detail, events["named"])
                )
        return AGAIN

    monkeypatch.setattr(names, "name_song", meanwhile)
    kept = {"named again": {"song_parts": PARTS}, "cleared": None}
    assert names.rename_weak_solos(owner, 1000, write=True) == _counts(renamed=1)
    want = kept.get(change, {"input_trim": 1, "song_parts": NAMED})
    assert _details(ids)[events["named"]] == want
    assert "saved_song_not_renamed" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("found", "counted"),
    [([], "sung"), (None, "skipped"), (AGAIN[:-1], "skipped"), (RuntimeError("gone"), "skipped")],
)
def test_a_song_that_is_sung_or_cannot_be_matched_is_only_counted(
    weak, monkeypatch, found, counted
):
    ids, events, _, owner = weak

    def name_song(*args, **kwargs):
        if isinstance(found, Exception):
            raise found
        return found

    monkeypatch.setattr(names, "name_song", name_song)
    assert names.rename_weak_solos(owner, 1000, write=True) == _counts(**{counted: 1})
    assert _details(ids)[events["named"]]["song_parts"] == NAMED


@pytest.mark.parametrize(
    ("argv", "called"),
    [
        ([], ("run", 3, False, 0)),
        (["--limit", "7", "--skip", "2", "--write"], ("run", 7, True, 2)),
        (["--weak-solos", "--user", "u", "--limit", "7"], ("weak", "u", 7, False)),
        (["--weak-solos", "--user", "u", "--write"], ("weak", "u", 3, True)),
        (["--weak-solos"], None),
        (["--user", "u", "--write"], None),
        (["--weak-solos", "--user", "u", "--skip", "2"], None),
    ],
)
def test_the_command_picks_the_right_job(monkeypatch, argv, called):
    got = []
    monkeypatch.setattr("sys.argv", ["name_saved_songs", *argv])
    monkeypatch.setattr(names, "_step_aside", lambda: None)
    monkeypatch.setattr(names, "run", lambda *a: got.append(("run", *a)))
    monkeypatch.setattr(names, "rename_weak_solos", lambda *a: got.append(("weak", *a)))
    if called is None:
        with pytest.raises(SystemExit):
            names.main()
        assert got == []
    else:
        names.main()
        assert got == [called]


def test_the_first_naming_gives_the_model_the_songs_own_bars(songs, monkeypatch):
    ids, _, _ = songs
    with psycopg.connect(DB) as c:
        c.execute(
            "INSERT INTO loops (id, job_id, stem, start_bar, bar_count, start_sec, end_sec, "
            "r2_key, filename, section_label, energy_class) "
            "VALUES (%s, %s, 'drums', 0, 4, 1.5, 9.5, %s, 'l.wav', 'verse', 'mid')",
            (str(uuid.uuid4()), ids["plain"], f"{ids['plain']}/l.wav"),
        )
    got = {}
    monkeypatch.setattr(names, "name_song", lambda job_id, bpm, loops: got.update({job_id: loops}))
    names.run(1000, write=False)
    assert got[ids["plain"]] == [{"start_bar": 0, "start_sec": 1.5}]


def test_the_old_scores_are_logged_before_the_save(weak, monkeypatch):
    ids, events, _, owner = weak
    seen = []
    log = names.log_structured

    def logged(level, event, **fields):
        if event == "saved_song_renaming":
            seen.append(_details(ids)[events["named"]]["song_parts"])
        log(level, event, **fields)

    monkeypatch.setattr(names, "log_structured", logged)
    assert names.rename_weak_solos(owner, 1000, write=True)["saved"] == 1
    assert seen == [NAMED], "a run that dies in the save must not lose the old scores"


def test_a_renamed_part_keeps_everything_but_its_name_and_score():
    saved = [{**NAMED[0]}, {**NAMED[1], "kept": 1}, *NAMED[2:]]
    found = [AGAIN[0], {**AGAIN[1], "new": 2}, *AGAIN[2:]]
    assert names.without_weak_solos(saved, found)[1] == {**RENAMED[1], "kept": 1}
