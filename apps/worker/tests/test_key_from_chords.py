"""A key that the song's own chords contradict is put right; every other key is left alone."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from worker import pipeline
from worker.tagger.bpm_key import _NOTES
from worker.tagger.key_from_chords import key_that_fits

JOB = "00000000-0000-4000-8000-0000000d3010"
DEMOS = Path(__file__).resolve().parents[2] / "web" / "test" / "fixtures" / "demo-chords"
ALL_KEYS = [f"{n} {m}" for n in _NOTES for m in ("major", "minor")]


def song(*parts):
    """(label, seconds) pairs, one after the other."""
    at, out = 0.0, []
    for label, sec in parts:
        out.append({"start_sec": at, "end_sec": at + sec, "label": label})
        at += sec
    return out


A_D_E = song(("A:maj", 80), ("D:maj", 50), ("E:maj", 40), ("N", 20))


def demo(name):
    return json.loads((DEMOS / f"{name}.json").read_text())["segments"]


@pytest.mark.parametrize(
    ("detected", "segments", "want"),
    [
        ("C# major", A_D_E, "A major"),  # the reported song
        ("C# major", song(("A", 80), ("D/F#", 50), ("G:maj", 20), ("E:7", 40)), "A major"),
        # Same chords, told apart by the home chord played longest.
        ("F# major", song(("A:min", 60), ("F:maj", 30), ("C:maj", 30), ("G:maj", 30)), "A minor"),
        ("F# major", song(("C:maj", 60), ("F:maj", 30), ("A:min", 30), ("G:maj", 30)), "C major"),
        ("A major", song(("Bb:maj", 40), ("Eb:maj", 40), ("F:maj", 40)), "A# major"),
        ("C major", song(("C#:min7", 60), ("F#:min", 30), ("G#:7", 30)), "C# minor"),
    ],
)
def test_a_contradicted_key_becomes_the_one_the_chords_fit(detected, segments, want):
    assert key_that_fits(detected, segments) == want


@pytest.mark.parametrize(
    ("detected", "segments"),
    [
        ("A major", A_D_E),
        ("D major", A_D_E),  # a near miss is not a contradiction
        ("E major", A_D_E),
        ("C# major", song(("A:maj", 10), ("D:maj", 10), ("E:maj", 9))),  # too little to go on
        ("C# major", song(("A", 40), ("C", 40), ("Eb", 40), ("F#", 40), ("D:min", 40))),  # no key
        ("C# major", song(("N", 200))),
        ("C# major", song(("B:dim", 100), ("D:aug", 100))),
        ("C# major", []),
        ("C# major", None),
        (None, A_D_E),
        ("H major", A_D_E),
        ("C# dorian", A_D_E),
    ],
)
def test_any_other_key_is_kept(detected, segments):
    assert key_that_fits(detected, segments) is None


@pytest.mark.parametrize(
    ("name", "published", "otherwise"),
    [
        # Em7 and A nearly all the way through: E minor fits those chords as well as A major.
        ("lucky-ticket", "A major", "E minor"),
        ("im-asking-you", "A minor", "A minor"),
        ("offline", "G major", "G major"),
    ],
)
def test_the_demo_songs_keep_their_published_key(name, published, otherwise):
    segments = demo(name)
    changed = {k: key_that_fits(k, segments) for k in ALL_KEYS}
    assert changed[published] is None
    assert {v for v in changed.values() if v} == {otherwise}


# ------------------------------------------------------------------ in the pipeline


@pytest.fixture
def store(monkeypatch):
    written = []
    monkeypatch.setattr(pipeline, "_update_job_tags", lambda _j, tags: written.append(tags))
    monkeypatch.setattr(pipeline, "_stored_chord_segments", lambda _j: A_D_E)
    return written


OK = {"chords": "ok", "reason": None}
TAGS = {"bpm": 116.0, "musical_key": "C# major"}


def test_the_song_and_its_loops_get_the_corrected_key(store):
    fixed = {"bpm": 116.0, "musical_key": "A major"}
    assert pipeline._fit_key_to_chords(JOB, TAGS, OK) == fixed
    assert store == [fixed]
    assert TAGS["musical_key"] == "C# major"


@pytest.mark.parametrize("outcome", [None, {"chords": "unavailable", "reason": "quota"}])
def test_without_chords_nothing_is_read_or_written(store, monkeypatch, outcome):
    monkeypatch.setattr(pipeline, "_stored_chord_segments", lambda _j: pytest.fail("read"))
    assert pipeline._fit_key_to_chords(JOB, TAGS, outcome) is TAGS
    assert store == []


def test_a_key_that_fits_is_not_written_again(store):
    tags = {**TAGS, "musical_key": "A major"}
    assert pipeline._fit_key_to_chords(JOB, tags, OK) is tags
    assert store == []


@pytest.mark.parametrize("bad", ["_update_job_tags", "_stored_chord_segments"])
def test_a_failure_here_never_fails_the_song(store, monkeypatch, bad):
    def boom(*_a):
        raise RuntimeError("x")

    monkeypatch.setattr(pipeline, bad, boom)
    assert pipeline._fit_key_to_chords(JOB, TAGS, OK) is TAGS
