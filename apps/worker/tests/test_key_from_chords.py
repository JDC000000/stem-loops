"""A key that the song's own chords contradict is put right; every other key is left alone."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from tests.test_pipeline_chord_hook import _FakeR2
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
        ("F dorian", A_D_E),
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


NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


@pytest.mark.parametrize("root", range(12))
def test_every_key_can_be_named_and_corrected(root):
    def chords(*steps):
        return song(*[(f"{NAMES[(root + step) % 12]}:{kind}", sec) for step, kind, sec in steps])

    far = NAMES[(root + 4) % 12]
    major = chords((0, "maj", 60), (5, "maj", 30), (7, "maj", 30))
    minor = chords((0, "min", 60), (5, "min", 30), (7, "min", 30))
    assert key_that_fits(f"{far} major", major) == f"{NAMES[root]} major"
    assert key_that_fits(f"{NAMES[(root + 1) % 12]} minor", minor) == f"{NAMES[root]} minor"


@pytest.mark.parametrize(("label", "name"), [("Cb", "B"), ("B#", "C"), ("Fb:maj", "E")])
def test_unusual_note_names_wrap_round(label, name):
    far = NAMES[(NAMES.index(name) + 1) % 12]
    assert key_that_fits(f"{far} major", song((label, 100))) == f"{name} major"


# A minor-key song on a chord with no third, or with a bluesy major one, is still minor.
@pytest.mark.parametrize(
    ("detected", "segments"),
    [
        ("E minor", song(("E:5", 160), ("G:5", 20), ("A:5", 20))),
        ("E minor", song(("E", 160), ("G", 20), ("A", 20))),
        ("D minor", song(("D:sus4", 120), ("D:sus2", 60), ("C", 20), ("F", 15))),
        ("E minor", song(("E:7", 170), ("A:7", 20), ("B:7", 10))),
        ("E minor", song(("E:9", 200))),
        ("E major", song(("E:min", 200))),
    ],
)
def test_major_is_never_only_swapped_for_minor_or_back(detected, segments):
    assert key_that_fits(detected, segments) is None


def test_a_chord_with_no_third_fits_a_major_and_a_minor_key():
    riff = [("E:5", 100), ("A:sus4", 30), ("G:5", 30)]
    assert key_that_fits("C# major", song(*riff)) == "E minor"  # G: not in E major
    drone = song(("D:sus4", 120), ("C", 30), ("F", 30))
    assert key_that_fits("C# major", drone) == "D minor"  # F: not in D major
    assert key_that_fits("C# major", song(("A:5", 100), ("E:maj", 1))) == "A major"


# Each chord a key has of its own, on top of its three main ones: without it the key would
# explain only 75% and nothing would change.
@pytest.mark.parametrize("extra", ["D:min", "E:min", "A:min", "Bb:maj"])
def test_the_chords_of_a_major_key(extra):
    segments = song(("C:maj", 90), ("F:maj", 5), ("G:maj", 5), (extra, 33))
    assert key_that_fits("F# major", segments) == "C major"


@pytest.mark.parametrize("extra", ["C:maj", "D:maj", "E:min", "E:maj", "F:maj", "G:maj"])
def test_the_chords_of_a_minor_key(extra):
    segments = song(("A:min", 90), ("D:min", 10), (extra, 33))
    assert key_that_fits("D# major", segments) == "A minor"


def test_a_chord_outside_the_key_counts_against_it():
    segments = song(("C:maj", 90), ("G:maj", 5), ("D:maj", 33))  # D major is not in C major
    assert key_that_fits("C# major", segments) != "C major"


@pytest.mark.parametrize(
    ("fits", "want"), [(0, "A major"), (24, "A major"), (25, None), (30, None), (50, None)]
)
def test_the_old_key_goes_only_under_a_quarter(fits, want):
    # E major is in both keys' chords, A major only in the new one's.
    segments = song(("A:maj", 100 - fits), ("E:maj", fits))
    assert key_that_fits("F# major", segments) == want


@pytest.mark.parametrize(("fits", "want"), [(80, "A major"), (79, None)])
def test_the_new_key_needs_four_fifths(fits, want):
    outside = (100 - fits) / 2
    segments = song(("A:maj", fits), ("C:maj", outside), ("D#:maj", outside))
    assert key_that_fits("C# minor", segments) is None  # it has A itself
    assert key_that_fits("F minor", segments) == want


def test_thirty_seconds_is_enough_and_less_is_not():
    assert key_that_fits("C# major", song(("A", 15), ("D", 10), ("E", 5))) == "A major"
    assert key_that_fits("C# major", song(("A", 15), ("D", 10), ("E", 4.9))) is None


@pytest.mark.parametrize("unread", ["X", "B:dim", "B:hdim7", "D:aug", "?", "", None, 7])
def test_a_song_whose_chords_were_mostly_not_made_out_keeps_its_key(unread):
    chords = [("A", 15), ("D", 10), ("E", 6)]
    assert key_that_fits("F minor", song(*chords, (unread, 31))) == "A major"
    assert key_that_fits("F minor", song(*chords, (unread, 32))) is None
    assert key_that_fits("F minor", song(*chords, ("N", 200))) == "A major"  # silence is no chord


def test_a_tie_between_keys_with_the_same_chords_goes_to_the_major_one():
    segments = song(("A:min", 30), ("F", 30), ("C", 30), ("G", 1))
    assert key_that_fits("F# major", segments) == "C major"


@pytest.mark.parametrize(
    ("chords", "want"),
    [
        ("C G A:min F", "C major"),
        ("D A B:min G", "D major"),
        ("A D E", "A major"),
        ("A D E D", "A major"),
        ("G D C E:min", "G major"),
        ("F C D:min Bb", "F major"),
    ],
)
@pytest.mark.parametrize("last", [29, 30, 31])
def test_even_bars_of_the_commonest_chords_give_the_home_key(chords, want, last):
    # The chord a fifth up may last a little longer: it must not take the key with it.
    segments = song(*[(c, last if i == 1 else 30) for i, c in enumerate(chords.split())])
    far = NAMES[(NAMES.index(want.split()[0]) + 6) % 12]
    assert key_that_fits(f"{far} major", segments) == want


def test_a_song_on_the_keys_own_note_keeps_its_key():
    riff = [("G", 38), ("A", 6), ("C", 4)]
    assert key_that_fits("E minor", song(("E", 152), *riff)) is None
    assert key_that_fits("E minor", song(("E", 48), *riff)) is None  # exactly half: E still wins
    assert key_that_fits("E minor", song(("E:7", 152), *riff)) is None


def test_another_key_may_win_while_the_old_key_note_is_only_common():
    segments = song(("C:min", 40), ("G#", 45), ("D#", 15))
    assert key_that_fits("C major", segments) == "G# major"


def test_the_parallel_key_is_no_answer_even_when_its_note_is_not_most_of_the_song():
    segments = song(("C", 45), ("A:min", 30), ("E:min", 25))
    assert key_that_fits("F# major", segments) == "C major"
    assert key_that_fits("C minor", segments) is None


# D is in A major's chords and only borrowed in E major. The share of the chords and the share of
# the home chord count the same.
@pytest.mark.parametrize(
    ("a", "e", "d", "want"), [(30, 45, 25, "A major"), (25, 52, 23, "E major")]
)
def test_the_share_of_chords_and_the_home_chord_count_the_same(a, e, d, want):
    assert key_that_fits("D# major", song(("A", a), ("E", e), ("D", d))) == want


def test_the_home_chord_must_be_played():
    # C major would explain all of it, but is never heard; G major is.
    segments = song(("G:maj", 60), ("D:min", 5), ("A:min", 20), ("E:min", 20))
    assert key_that_fits("C# major", segments) == "G major"


def test_an_odd_segment_is_skipped_not_fatal():
    odd = [{"label": "A"}, {"start_sec": None, "end_sec": None, "label": "A"}]
    backwards = [
        {"start_sec": 90.0, "end_sec": 0.0, "label": "C"},
        {"start_sec": 0.0, "end_sec": float("nan"), "label": "X"},
    ]
    short = song(("A", 15), ("D", 10), ("E", 5))
    assert key_that_fits("C# major", odd + backwards + short) == "A major"
    # A time that is no number does not switch off the rule about unread chords.
    assert key_that_fits("C# major", backwards + short + song(("X", 40))) is None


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


@pytest.mark.parametrize(
    ("body", "want"),
    [
        (json.dumps({"segments": A_D_E}), "A major"),
        (json.dumps({"segments": []}), "C# major"),
        (json.dumps({"segments": {"0": A_D_E[0]}}), "C# major"),
        (json.dumps(A_D_E), "C# major"),
        (json.dumps({"status": "unavailable", "reason": "provider_failed"}), "C# major"),
        ("not json", "C# major"),
        (None, "C# major"),
    ],
)
def test_the_chords_are_read_from_the_stored_file(monkeypatch, body, want):
    objects = {} if body is None else {f"jobs/{JOB}/play.chords.json": body.encode()}
    monkeypatch.setenv("R2_BUCKET_NAME", "b")
    monkeypatch.setattr("worker.storage.r2_uploader._r2", lambda: _FakeR2(objects))
    monkeypatch.setattr(pipeline, "_update_job_tags", lambda *_a: None)
    assert pipeline._fit_key_to_chords(JOB, TAGS, OK)["musical_key"] == want
    # The guard on a second paid request: only a list of segments is a finished result.
    finished = body is not None and isinstance(_segments(body), list)
    assert pipeline._existing_play_chords(JOB) is finished


def _segments(body):
    try:
        data = json.loads(body)
    except ValueError:
        return None
    return data.get("segments") if isinstance(data, dict) else None
