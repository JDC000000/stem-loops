"""Bar 1 on the beat the song-parts model hears as beat 1 (structure/downbeat.py)."""

from __future__ import annotations

import asyncio

import numpy as np
import pytest

from worker.extractor.beat_grid import BeatGrid
from worker.structure import downbeat, parts

FPS = 100


def _grid(anchor=0.5, bpm=120.0, beats=None):
    return BeatGrid(bpm, anchor, 200, bpm, beats=beats)


def _scores(grid, phase, seconds=120.0, high=0.6, low=0.01):
    """A downbeat curve that peaks on beat ``phase`` of every bar of ``grid``."""
    curve = np.full(int(seconds * FPS), low)
    for k in range(phase, 10_000, 4):
        frame = int(round(grid.beat_time(k) * FPS))
        if frame >= len(curve):
            return curve
        curve[frame] = high
    return curve


def _align(grid, curve, music_start=0.0):
    return downbeat.start_on_beat_one(grid, curve, FPS, music_start)


def test_a_grid_that_starts_on_beat_one_is_left_alone():
    grid = _grid()
    assert _align(grid, _scores(grid, 0)) == (grid, 0)


@pytest.mark.parametrize("phase", [1, 2, 3])
def test_bar_0_moves_to_the_first_full_bar_when_nothing_plays_before(phase):
    grid = _grid(anchor=0.4)
    moved, by = _align(grid, _scores(grid, phase))
    assert by == phase
    assert moved.anchor == pytest.approx(0.4 + phase * 0.5)
    assert moved.bar_start(3) == pytest.approx(moved.anchor + 6.0)
    assert (moved.bpm, moved.tracked_beats) == (grid.bpm, grid.tracked_beats)


def test_bar_0_moves_back_when_the_music_already_plays_there():
    grid = _grid(anchor=10.0)
    curve = _scores(grid, 3)
    assert _align(grid, curve, music_start=2.0)[1] == -1
    # The bar would start in the silence before the music: go forward instead.
    assert _align(grid, curve, music_start=10.0)[1] == 3
    # Up to half a beat before the music is still the music's first beat.
    assert _align(grid, curve, music_start=9.74)[1] == -1
    assert _align(grid, curve, music_start=9.76)[1] == 3


def test_a_beat_a_moment_before_zero_is_still_the_start():
    near, before = _grid(anchor=0.49), _grid(anchor=0.48)
    assert _align(near, _scores(near, 3))[1] == -1
    assert _align(before, _scores(before, 3))[1] == 3


def test_a_drifting_song_keeps_its_own_beats():
    beats = tuple(np.cumsum(np.linspace(0.5, 0.55, 220)))
    grid = _grid(anchor=beats[0], beats=beats)
    moved, by = _align(grid, _scores(grid, 1, seconds=100))
    assert by == 1 and moved.beats == beats[1:] and moved.anchor == beats[1]


def test_a_drifting_song_can_start_earlier_too():
    beats = tuple(4.0 + np.cumsum(np.linspace(0.5, 0.55, 220)))
    grid = _grid(anchor=beats[0], beats=beats)
    moved, by = _align(grid, _scores(grid, 2, seconds=100))
    assert by == -2
    assert moved.beats[2:] == beats and len(moved.beats) == len(beats) + 2
    assert moved.anchor == moved.beats[0] == pytest.approx(grid.beat_time(-2))
    assert moved.beat_time(2) == pytest.approx(beats[0])


def test_a_song_that_changes_partway_is_left_alone():
    grid = _grid()
    curve = _scores(grid, 0)
    curve[4000:] = _scores(grid, 1)[4000:]
    assert _align(grid, curve) == (grid, 0)


def test_two_beats_almost_as_strong_are_left_alone():
    grid = _grid()
    both = np.maximum(_scores(grid, 1, high=0.6), _scores(grid, 3, high=0.26))
    assert _align(grid, both)[1] == 0
    clear = np.maximum(_scores(grid, 1, high=0.6), _scores(grid, 3, high=0.22))
    assert _align(grid, clear)[1] == 1


def test_a_faint_answer_is_no_answer():
    grid = _grid()
    assert _align(grid, _scores(grid, 1, high=0.09, low=0.0))[1] == 0
    assert _align(grid, _scores(grid, 1, high=0.11, low=0.0))[1] == 1


def test_a_short_song_is_left_alone():
    grid = _grid()
    assert _align(grid, _scores(grid, 1, seconds=24.4))[1] == 0  # 11 bars
    assert _align(grid, _scores(grid, 1, seconds=26.4))[1] == 1  # 12 bars


def test_a_peak_between_two_beats_belongs_to_neither():
    grid = _grid()
    late = np.roll(_scores(grid, 1), 20)  # 0.4 beat late
    assert _align(grid, late)[1] == 0
    assert _align(grid, np.roll(_scores(grid, 1), 6))[1] == 1


def test_no_beat_or_no_scores_changes_nothing():
    silent = _grid(bpm=0.0)
    assert _align(silent, np.ones(12_000)) == (silent, 0)
    grid = _grid()
    assert _align(grid, np.array([])) == (grid, 0)


def _clicks(bpm=120.0, seconds=60.0, first=0.5, sr=44100):
    y = np.zeros(int(seconds * sr), np.float32)
    click = np.random.default_rng(0).normal(size=2000) * np.exp(-np.arange(2000) / 300) * 0.3
    for t in np.arange(first, seconds - 0.1, 60 / bpm):
        i = int(t * sr)
        y[i : i + 2000] += click.astype(np.float32)
    return y


def test_loops_start_on_the_beat_the_model_hears(tmp_path, monkeypatch):
    import soundfile as sf

    from worker import pipeline

    path = tmp_path / "drums.wav"
    sf.write(path, _clicks(), 44100)
    monkeypatch.setattr(pipeline, "_update_job_tags", lambda *_: None)
    stems = {"drums": str(path)}
    plain, *_ = pipeline.extract_and_tag("j", stems, ["drums"], 4)
    grid = _grid(anchor=plain[0]["start_sec"] % 2)
    curve = _scores(grid, 1, seconds=60)
    fixed, tags, *_ = pipeline.extract_and_tag("j", stems, ["drums"], 4, downbeats=curve)
    assert tags["bpm"] == 120
    in_bar = [(loop["start_sec"] - plain[0]["start_sec"]) % 2 for loop in fixed]
    assert len(fixed) > 3 and in_bar == pytest.approx([0.5] * len(fixed), abs=0.02)
    same, *_ = pipeline.extract_and_tag(
        "j", stems, ["drums"], 4, downbeats=_scores(grid, 0, seconds=60)
    )
    assert [loop["start_sec"] for loop in same] == [loop["start_sec"] for loop in plain]


@pytest.mark.parametrize("on", [True, False])
def test_the_pipeline_listens_before_it_lays_out_the_loops(monkeypatch, on):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    order = []
    curve = np.zeros(3)
    heard = parts.Heard(parts=[], downbeats=curve, power={}, seconds=1.0)

    def extract(*_a, downbeats=None, **_k):
        order.append(("extract", downbeats is curve))
        return [], {"bpm": None, "musical_key": None}, {}, {}

    def listen(*_a):
        order.append(("listen", True))
        return heard

    seen = _drive(monkeypatch, extract)
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: on)
    monkeypatch.setattr(pipeline, "listen_for_parts", listen)
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    assert order == ([("listen", True), ("extract", True)] if on else [("extract", False)])
    assert seen["status"][-1] == "done"


def test_a_song_the_model_fails_on_still_gets_its_loops(monkeypatch):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    got = []

    def extract(*_a, downbeats=None, **_k):
        got.append(downbeats)
        return [], {"bpm": None, "musical_key": None}, {}, {}

    seen = _drive(monkeypatch, extract)
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: True)
    monkeypatch.setattr(pipeline, "listen_for_parts", lambda *_: None)
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    assert got == [None] and seen["status"][-1] == "done"
