"""PLAY_SOONER: the owner may play the song while its parts, beats and loops are still found.

The song and its log are those of test_song_overlap (the real _run_pipeline and retain_stems).
The real _say_playable runs too: against a fake connection that logs "playable" when it commits,
and against Postgres for its SQL.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import threading
import time
import uuid

import psycopg
import pytest

from tests.db_guard import refuse_unless_local
from tests.test_song_overlap import JOB, SIX, _no_upload_after, _Song
from tests.test_song_overlap import song as _song_fixture  # noqa: F401 -- used by ``song``
from worker import pipeline
from worker.errors import ExtractionFailedError, UploadFailedError
from worker.job_failure import JobNoLongerActive

DB = os.environ.get("DATABASE_URL")
MARK = "play-sooner-test"
PLAYS = [f"put {stem} play" for stem in SIX]


class _Edge:
    """The database connection of _say_playable. ``opening`` runs inside connect."""

    def __init__(self, song: _Song):
        self.song = song
        self.asked = threading.Event()
        self.written = threading.Event()
        self.opening = None
        self.rowcount = 1

    async def connect(self, *_a, **_k):
        self.asked.set()
        if self.opening is not None:
            await self.opening()
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    async def execute(self, sql, params):
        assert (sql, params) == (pipeline._PLAYABLE_SQL, (JOB,))
        return self

    async def commit(self):
        self.song.log.append("playable")
        self.written.set()


@pytest.fixture
def song(_song_fixture, monkeypatch):  # noqa: F811
    s = _song_fixture
    for var in ("CHORDS_PROVIDER", "CHORDS_SHADOW_BTC", "SONG_PARTS"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("PLAY_SOONER", "1")
    s.edge = _Edge(s)
    monkeypatch.setattr(pipeline.psycopg.AsyncConnection, "connect", s.edge.connect)
    s.lines = []
    monkeypatch.setattr(
        pipeline, "log_structured", lambda level, event, **k: s.lines.append((level, event, k))
    )
    return s


CHORDS_OK = {"chords": "ok", "reason": None}


def _chords(song, outcome=CHORDS_OK, before=lambda: None):
    """The chord step: ``before`` runs inside it, ``outcome`` is what it returns."""

    def step(*_a, **_k):
        before()
        song.log.append("chords")
        return dict(outcome)

    song.mp.setattr(pipeline, "_maybe_run_chord_recognition", step)


def _wait_for_plays(song):
    end = time.monotonic() + 5
    while not set(PLAYS) <= set(song.log):
        assert time.monotonic() < end, "the play files go up beside the chords"
        time.sleep(0.005)


def _analysis_side(song):
    return [x for x in song.log if not x.startswith(("start ", "put "))]


def _upload_side(song):
    return [x for x in song.log if x.startswith("put ")]


def _said(song):
    return song.log.count("playable")


# ------------------------------------------------------------------ off


OLD_ROWS = [
    ("downloading",),
    ("separating",),
    ("extracting",),
    ("uploading",),
    ("done",),
]


@pytest.mark.parametrize("value", [None, "", "0", "yes"])
def test_off_is_the_order_of_today(song, value):
    if value is None:
        song.mp.delenv("PLAY_SOONER")
    else:
        song.mp.setenv("PLAY_SOONER", value)
    song.mp.setenv("STEM_FILES_AT_ONCE", "1")  # one thread: the order of the files is exact
    song.run()
    assert _analysis_side(song) == ["extract", "extracted", "chords", "loops"]
    assert _upload_side(song) == [
        f"put {stem} {kind}" for stem in sorted(SIX) for kind in ("play", "download")
    ]
    assert [r for r in song.rows if len(r) == 1] == OLD_ROWS
    assert [r[:3] for r in song.rows if r[0] == "extracting" and len(r) > 1] == [
        ("extracting", "started", 70),
        ("extracting", "completed", 100),
    ]


@pytest.mark.parametrize(
    "env",
    [
        {"CHORDS_PROVIDER": "klangio"},
        {"CHORDS_PROVIDER": ""},
        {"CHORDS_SHADOW_BTC": "1"},
        {"SONG_OVERLAP": "0"},
    ],
    ids=["paid chords", "no chords", "shadow", "no overlap"],
)
def test_on_changes_nothing_without_our_own_chords_and_the_overlap(song, env):
    for name, value in env.items():
        song.mp.setenv(name, value)
    song.mp.setenv("STEM_FILES_AT_ONCE", "1")
    _chords(song)
    song.run()
    assert _analysis_side(song) == ["extract", "extracted", "chords", "loops"]
    assert _upload_side(song)[:2] == ["put bass play", "put bass download"]
    assert song.rows[-1] == ("done",)


def test_a_paid_chord_request_still_needs_an_analysed_song(song):
    song.mp.setenv("CHORDS_PROVIDER", "klangio")
    song.fail_while_uploading(ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError):
        song.run()
    assert "chords" not in song.log and _said(song) == 0


# ------------------------------------------------------------------ on


def test_the_song_opens_before_its_analysis_is_done(song):
    song.mp.setattr(pipeline, "song_parts_enabled", lambda: True)
    song.mp.setattr(pipeline, "listen_for_parts", lambda *_a: song.log.append("parts"))
    song.analysis = lambda: song.edge.written.wait(5) or pytest.fail("no row yet")
    song.run()
    steps = [x for x in _analysis_side(song) if x != "playable"]
    assert steps == ["chords", "parts", "extract", "extracted", "loops"]
    row = song.log.index("playable")
    assert _said(song) == 1 and row < song.log.index("extracted")
    assert all(song.log.index(x) < row for x in [*PLAYS, "chords"])
    assert len(song.keys("put")) == 12 and song.rows[-1] == ("done",)
    assert song.keys("delete") == [] and song.sentry == []
    (line,) = [x for x in song.lines if x[1].startswith("song_playable")]
    assert line[:2] == ("INFO", "song_playable") and line[2]["after_s"] >= 0


def test_no_download_file_starts_before_the_six_play_files_are_up(song):
    song.run()
    files = [x for x in song.log if x.startswith(("start ", "put "))]
    assert all(x.endswith(" play") for x in files[:12])
    assert all(x.endswith(" download") for x in files[12:]) and len(files) == 24


@pytest.mark.parametrize("last", ["chords", "files"])
def test_the_row_waits_for_the_later_of_chords_and_play_files(song, last):
    if last == "chords":
        _chords(song, before=lambda: (_wait_for_plays(song), time.sleep(0.1)))
    else:
        song.put_s = 0.15
    song.run()
    row = song.log.index("playable")
    assert _said(song) == 1
    assert all(song.log.index(x) < row for x in [*PLAYS, "chords"])


def test_the_other_rows_are_the_same_on_and_off(song):
    song.run()
    on = list(song.rows)
    song.rows.clear()
    song.mp.setenv("PLAY_SOONER", "0")
    song.run()
    assert on == song.rows
    assert _said(song) == 1, "the one row of the first run"


# ------------------------------------------------------------------ no row


def test_a_song_without_chords_opens_when_it_is_done(song):
    _chords(song, {"chords": "unavailable", "reason": "no_chords"})
    song.run()
    assert _said(song) == 0 and song.rows[-1] == ("done",)
    assert song.log.count("chords") == 1 and len(song.keys("put")) == 12


def test_a_broken_play_file_never_opens_the_song(song):
    song.broken_puts = {("bass", "play")}
    with pytest.raises(UploadFailedError):
        song.run()
    assert _said(song) == 0 and "failed UPLOAD_FAILED" in song.log
    assert song.keys("delete") == song.keys("put") and len(song.keys("put")) == 11


def test_an_analysis_that_fails_first_never_opens_the_song(song):
    """All six play files are in hand at the failure, so they do all go up."""
    song.mp.setattr(pipeline, "_stem_files_at_once", lambda: 6)
    song.put_s = 0.3

    def too_short():
        while len(song.keys("start")) < 6:
            time.sleep(0.005)
        raise ExtractionFailedError("too short")

    song.analysis = too_short
    with pytest.raises(ExtractionFailedError):
        song.run()
    assert set(PLAYS) <= set(song.log) and _said(song) == 0
    assert song.keys("delete") == song.keys("put") and len(song.keys("put")) == 6


def test_a_drained_run_writes_no_row(song):
    gone = threading.Event()
    song.mp.setattr(pipeline, "_drain_abandoned", gone.is_set)
    _chords(song, before=lambda: (_wait_for_plays(song), gone.set()))
    song.run()
    assert _said(song) == 0 and not song.edge.asked.is_set()


def test_a_cancelled_run_writes_no_row(song):
    """The six files in hand still land after the cancel, while the loop runs on."""

    def put(_job, stem, _path, kind):  # has the file open: its deletion does not stop it
        song.log.append(f"start {stem} {kind}")
        time.sleep(0.4)
        song.log.append(f"put {stem} {kind}")

    song.mp.setattr(pipeline, "_stem_files_at_once", lambda: 6)
    song.mp.setattr(pipeline, "upload_stem", put)
    hold = threading.Event()
    song.analysis = lambda: hold.wait(5)

    async def scenario():
        run = asyncio.create_task(pipeline.run_pipeline(JOB))
        while "extract" not in song.log or len(song.keys("start")) < 6:
            await asyncio.sleep(0.01)
        run.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await run
        assert run.cancelled() and not song.keys("put")
        await asyncio.to_thread(_wait_for_plays, song)
        await asyncio.sleep(0.1)
        hold.set()

    asyncio.run(scenario())
    assert len(song.keys("put")) == 6 and _said(song) == 0


# ------------------------------------------------------------------ the song fails after it opened


def _fail_after(event, exc):
    def boom():
        assert event.wait(5), "the row comes while the song is analysed"
        raise exc

    return boom


def test_a_song_that_fails_after_it_opened_fails_as_before(song):
    song.analysis = _fail_after(song.edge.written, ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError):
        song.run()
    failed = song.log.index("failed EXTRACTION_FAILED")
    assert _said(song) == 1 and song.log.index("playable") < failed
    assert _no_upload_after(song.log, "failed EXTRACTION_FAILED")
    assert song.keys("delete") == song.keys("put") and len(song.keys("put")) >= 6


@pytest.mark.parametrize("exc", [ExtractionFailedError("too short"), JobNoLongerActive(JOB)])
def test_a_row_being_written_when_the_song_ends_is_dropped(song, exc):
    async def slow():
        await asyncio.sleep(0.3)

    song.edge.opening = slow
    song.analysis = _fail_after(song.edge.asked, exc)

    async def scenario():
        with pytest.raises(type(exc)):
            await pipeline.run_pipeline(JOB)
        await asyncio.sleep(0.4)  # time for a late row

    asyncio.run(scenario())
    assert _said(song) == 0


def test_a_run_ended_by_someone_else_after_the_row_deletes_nothing(song):
    song.analysis = _fail_after(song.edge.written, JobNoLongerActive(JOB))
    with pytest.raises(JobNoLongerActive):
        song.run()
    assert _said(song) == 1 and song.keys("delete") == []
    assert not [x for x in song.log if x.startswith("failed")]


def test_the_row_is_never_written_after_done(song):
    async def slow():
        await asyncio.sleep(0.3)

    async def status(_job, status):
        song.log.append(f"status {status}")

    song.edge.opening = slow
    song.mp.setattr(pipeline, "set_status", status)
    song.run()
    assert _said(song) == 1
    assert song.log.index("playable") < song.log.index("status done")


def test_a_row_that_cannot_be_written_does_not_fail_the_song(song):
    async def down():
        raise psycopg.OperationalError("database gone")

    song.edge.opening = down
    song.run()
    assert song.rows[-1] == ("done",) and _said(song) == 0 and song.sentry == []
    lines = [x[:2] for x in song.lines if x[1].startswith("song_playable")]
    assert lines == [("WARN", "song_playable_failed")]


# ------------------------------------------------------------------ the SQL


@pytest.fixture
def conn(monkeypatch):
    if not DB:
        pytest.skip("DATABASE_URL not set")
    refuse_unless_local(("DATABASE_URL", DB))
    monkeypatch.setattr(pipeline, "DATABASE_URL", DB)
    with psycopg.connect(DB, autocommit=True) as c:
        yield c
        c.execute("DELETE FROM public.jobs WHERE client_ip_hash = %s", (MARK,))


@pytest.mark.parametrize(
    "status,rows",
    [
        ("extracting", [("extracting", "started", None, {"playable": True})]),
        ("uploading", [("extracting", "started", None, {"playable": True})]),
        ("queued", []),
        ("downloading", []),
        ("separating", []),
        ("done", []),
        ("failed", []),
    ],
)
def test_the_row_is_written_only_for_a_song_being_made(conn, monkeypatch, status, rows):
    lines = []
    monkeypatch.setattr(pipeline, "log_structured", lambda *a, **_k: lines.append(a))
    job = uuid.uuid4()
    conn.execute(
        "INSERT INTO public.jobs (id, input_kind, upload_r2_key, status, loop_length_bars,"
        " client_ip_hash) VALUES (%s, 'upload', 'x', %s, 4, %s)",
        (job, status, MARK),
    )
    asyncio.run(pipeline._say_playable(str(job), time.monotonic()))
    written = conn.execute(
        "SELECT stage, phase, pct, detail FROM public.job_events WHERE job_id = %s", (job,)
    ).fetchall()
    assert written == rows
    assert lines == [("INFO", "song_playable")] * len(rows), "a refused row is not an error"
