"""The start-up warm-up runs the whole song analysis, touches nothing outside the process, and
never gets in a song's way (warmup.py)."""

from __future__ import annotations

import asyncio
import os
import socket
import subprocess
import sys
import textwrap
import threading
import time
import types
from pathlib import Path

import psycopg
import pytest

from worker import consumer, pipeline, tmpdirs, warmup

SRC = Path(__file__).parents[1] / "src"


@pytest.fixture(autouse=True)
def scratch(tmp_path, monkeypatch):
    root = tmp_path / "work"
    monkeypatch.setattr(tmpdirs, "WORK_ROOT", str(root))
    return root


@pytest.fixture
def logs(monkeypatch):
    lines: list = []
    monkeypatch.setattr(
        warmup, "log_structured", lambda level, event, **kw: lines.append((level, event, kw))
    )
    return lines


@pytest.fixture
def outside(monkeypatch):
    """Every attempt to reach a database, a socket or a song's stored files."""
    calls: list[str] = []

    def refuse(name):
        def call(*_a, **_k):
            calls.append(name)
            raise RuntimeError(f"{name} is not allowed in the warm-up")

        return call

    monkeypatch.setattr(psycopg, "connect", refuse("psycopg.connect"))
    monkeypatch.setattr(psycopg.AsyncConnection, "connect", refuse("psycopg async"))
    monkeypatch.setattr(socket.socket, "connect", refuse("socket.connect"))
    for name in ("upload_play_chords", "upload_stem", "upload_input", "download_object"):
        monkeypatch.setattr(pipeline, name, refuse(name))
    monkeypatch.setattr(pipeline.sentry_sdk, "capture_exception", refuse("sentry"))
    return calls


@pytest.fixture
def chords(monkeypatch):
    """A stand-in for the chord provider (CI has no BTC weights): records who was asked."""
    asked: list = []

    def get(name):
        def recognize(path, **_):
            asked.append((name, path.is_file()))

        return types.SimpleNamespace(recognize=recognize)

    monkeypatch.setattr(warmup, "get_chord_source", get)
    return asked


# ------------------------------------------------------------------------- what it runs


def _analysis_functions() -> set[str]:
    """The functions of ours that ``extract_and_tag`` calls, read from its compiled code."""
    names = {
        n
        for n in pipeline.extract_and_tag.__code__.co_names
        if isinstance(getattr(pipeline, n, None), types.FunctionType)
    }
    return names - {"log_structured", "_update_job_tags"}


def test_it_runs_every_analysis_step_of_a_song_and_nothing_outside(
    monkeypatch, logs, outside, chords, scratch
):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.delenv("CHORDS_PROVIDER", raising=False)
    steps = _analysis_functions()
    assert {"estimate_beat_grid", "detect_bpm_and_key", "extract_loops"} <= steps
    returned: dict = {}

    def spy(name):
        real = getattr(pipeline, name)

        def call(*args, **kwargs):
            out = real(*args, **kwargs)
            if name == "extract_loops":  # a generator: nothing runs until it is read
                out = list(out)
            returned[name] = out
            return out

        monkeypatch.setattr(pipeline, name, call)

    for name in steps | {"listen_for_parts"}:
        spy(name)

    warmup.run()

    assert steps - returned.keys() == set(), "extract_and_tag has a step the warm-up lacks"
    assert returned["listen_for_parts"] is not None, "the song-parts model did not run"
    # The clip is real music to the analysis: its own tempo, and loops all the way through.
    assert returned["detect_bpm_and_key"] == {"bpm": 120.0, "musical_key": "A minor"}
    assert {loop["stem"] for loop in returned["extract_loops"]} == set(pipeline.ALL_STEMS)
    assert chords == [("btc", True)]
    assert outside == []
    [(level, event, detail)] = logs
    assert (level, event, detail["stopped_for"]) == ("INFO", "warmup_done", None)
    assert list(detail["seconds"]) == ["clip", "parts", "beat", "key", "loops", "chords"]
    assert os.listdir(scratch) == []


def test_the_first_song_after_it_compiles_nothing(tmp_path):
    """The point of it all, counted rather than timed: a fresh process with an empty numba
    cache, the warm-up, then the analysis of a different song."""
    code = textwrap.dedent("""
        import numba.core.event as ev
        from worker import pipeline, warmup

        class Count(ev.Listener):
            n = 0
            def on_start(self, event): self.n += 1
            def on_end(self, event): pass

        count = Count()
        ev.register("numba:compile", count)
        pipeline._update_job_tags = lambda *a: None
        warmup.run()
        warm = count.n
        # Another tempo, length and key.
        warmup.BPM, warmup.BARS, warmup.CHORDS_HZ = 93, 14, warmup.CHORDS_HZ[1:]
        song = warmup._write_clip()
        heard = pipeline.listen_for_parts("song", song)
        loops, *_ = pipeline.extract_and_tag(
            "song", song, list(song), 4, downbeats=heard.downbeats
        )
        print("RESULT", warm, count.n - warm, len(loops))
        """)
    env = {
        **os.environ,
        "PYTHONPATH": str(SRC),
        "NUMBA_CACHE_DIR": str(tmp_path / "numba"),
        "WORKER_TMP_ROOT": str(tmp_path / "song"),
        "SONG_PARTS": "1",
        "CHORDS_PROVIDER": "",
    }
    out = subprocess.run(
        [sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=600
    )
    assert out.returncode == 0, out.stderr[-2000:]
    warm, after, loops = map(int, out.stdout.split("RESULT")[1].split())
    assert warm > 50, "nothing was compiled: the test proves nothing"
    assert after == 0, "the first song still had functions to compile"
    assert loops > 0


@pytest.mark.parametrize("provider", ["klangio", ""])
def test_only_our_own_chord_model_is_ever_run(monkeypatch, logs, chords, provider):
    monkeypatch.setenv("CHORDS_PROVIDER", provider)
    monkeypatch.setenv("SONG_PARTS", "")
    warmup.run()
    assert chords == []
    assert logs[-1][1] == "warmup_done"
    assert "chords" not in logs[-1][2]["seconds"]


# ----------------------------------------------------------------- it gets in nobody's way


def _steps_that(*effects):
    """Fake steps: each makes a scratch dir, runs its effect, then reports itself done."""

    def steps():
        for n, effect in enumerate(effects):
            tmpdirs.mkdtemp()
            effect()
            yield f"step{n}"

    return steps


def test_a_failure_is_one_warning_and_leaves_no_files(monkeypatch, logs, outside, scratch):
    def boom():
        raise ValueError("bad clip")

    monkeypatch.setattr(warmup, "_steps", _steps_that(lambda: None, boom))
    warmup.run()
    [(level, event, detail)] = logs
    assert (level, event, detail["error"]) == ("WARN", "warmup_failed", "bad clip")
    assert outside == []  # no Sentry event
    assert os.listdir(scratch) == []


def test_it_stops_between_steps_when_the_worker_is_draining(monkeypatch, logs, scratch):
    ran: list = []
    monkeypatch.setattr(warmup, "drain", types.SimpleNamespace(requested=False))
    monkeypatch.setattr(
        warmup,
        "_steps",
        _steps_that(lambda: setattr(warmup.drain, "requested", True), lambda: ran.append(1)),
    )
    warmup.run()
    assert ran == []
    assert logs[-1][2]["stopped_for"] == "drain"
    assert os.listdir(scratch) == []


def test_it_stops_when_a_song_reaches_its_own_analysis(monkeypatch, logs):
    ran: list = []

    async def scenario():
        gate = asyncio.Semaphore(1)
        monkeypatch.setattr(pipeline, "_CPU_GATE", gate)
        monkeypatch.setattr(warmup, "_steps", _steps_that(lambda: None, lambda: ran.append(1)))
        async with gate:  # as _run_pipeline holds it
            await asyncio.to_thread(warmup.run)
        assert ran == []
        assert logs[-1][2]["stopped_for"] == "song"
        await asyncio.to_thread(warmup.run)  # no song: it goes on to the end
        assert ran == [1]
        assert logs[-1][2]["stopped_for"] is None

    asyncio.run(scenario())


def _quiet_poll_loop(monkeypatch, claim):
    async def nothing():
        return None

    monkeypatch.setattr(consumer.tmpdirs, "sweep_stale", lambda: 0)
    monkeypatch.setattr(consumer, "_safe_lifecycle_check", lambda: None)
    monkeypatch.setattr(consumer, "_safe_reap", nothing)
    monkeypatch.setattr(consumer, "_safe_sweep", nothing)
    monkeypatch.setattr(consumer, "claim_and_run", claim)
    monkeypatch.setenv("WORKER_JOB_SLOTS", "1")


def test_a_song_is_claimed_and_a_drain_ends_while_it_is_still_running(monkeypatch):
    began, release = threading.Event(), threading.Event()
    claimed: list = []

    def stuck():
        began.set()
        release.wait(30)

    async def claim():
        claimed.append(await asyncio.to_thread(began.wait, 5))
        consumer.drain.request("TEST")
        return True

    monkeypatch.setenv("WORKER_WARMUP", "1")
    monkeypatch.setattr(warmup, "run", stuck)
    _quiet_poll_loop(monkeypatch, claim)
    try:
        t0 = time.monotonic()
        asyncio.run(asyncio.wait_for(consumer.poll_loop(), timeout=20))
        assert time.monotonic() - t0 < 10
        [thread] = [t for t in threading.enumerate() if t.name == "warmup"]
        assert thread.daemon, "a non-daemon thread keeps the process open"
    finally:
        release.set()
        consumer.drain.reset()
    assert claimed == [True]


def test_the_worker_starts_when_the_warmup_thread_cannot(monkeypatch):
    claimed: list = []

    def cannot():
        raise RuntimeError("cannot start thread")

    async def claim():
        claimed.append(1)
        consumer.drain.request("TEST")
        return True

    monkeypatch.setattr(consumer, "start_warmup", cannot)
    _quiet_poll_loop(monkeypatch, claim)
    try:
        asyncio.run(asyncio.wait_for(consumer.poll_loop(), timeout=20))
    finally:
        consumer.drain.reset()
    assert claimed == [1]


def test_it_is_on_unless_switched_off(monkeypatch, logs):
    monkeypatch.setattr(warmup, "run", lambda: None)
    monkeypatch.delenv("WORKER_WARMUP")
    thread = warmup.start_warmup()
    assert thread is not None
    thread.join(5)
    monkeypatch.setenv("WORKER_WARMUP", "0")
    assert warmup.start_warmup() is None
    assert logs == [("INFO", "warmup_disabled", {})]
