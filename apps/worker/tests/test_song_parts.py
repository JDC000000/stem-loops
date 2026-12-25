"""Song parts: decoding the model's output, bar snapping, and never failing a song."""

import asyncio
import contextlib
import threading

import numpy as np
import pytest

from worker.structure import allin1_model as model
from worker.structure import parts

L = model.LABELS.index


def _part(start_sec, end_sec, **probs):
    p = [0.0] * len(model.LABELS)
    for name, v in probs.items():
        p[L(name)] = v
    return model.Part(start_sec, end_sec, model.LABELS[int(np.argmax(p))], tuple(p))


def _shown(found, bars=(), music_sec=1000):
    """The player's parts for ``found``, in a song that falls silent after ``music_sec``."""
    y = np.ones(int(found[-1].end_sec * model.SAMPLE_RATE), np.float32)
    y[int(music_sec * model.SAMPLE_RATE) :] = 0
    return parts.to_payload(parts.trim_edges(found, {"other": y}), np.array(bars))


def _loops(starts, bars=4):
    return [{"start_sec": s, "start_bar": i * bars} for i, s in enumerate(starts)]


def test_filterbank_has_81_normalised_bands():
    fb = model._filterbank()
    assert fb.shape == (1024, model.NUM_BANDS)
    np.testing.assert_allclose(fb.sum(axis=0), 1.0, atol=1e-6)


def test_spectrogram_puts_a_tone_in_its_band_at_its_time():
    t = np.arange(2 * model.SAMPLE_RATE) / model.SAMPLE_RATE
    y = np.where(t >= 1.0, np.sin(2 * np.pi * 440 * t), 0).astype(np.float32)
    spec = model.log_spectrogram(y)
    assert spec.shape == (200, 81)
    assert spec[:98].max() == 0
    fb = model._filterbank()
    assert spec[150].argmax() == fb[round(440 * 2048 / 44100)].argmax()


@pytest.mark.parametrize("length,dilation", [(37, 1), (50, 7), (40, 8)])
def test_neighbours_are_the_five_closest_in_step(length, dilation):
    idx, rel = model._neighbours(length, dilation)
    for q in range(length):
        same = np.arange(q % dilation, length, dilation)
        lo = min(max(q // dilation - 2, 0), len(same) - 5)
        assert idx[q].tolist() == same[lo : lo + 5].tolist()
        assert ((idx[q] - q) // dilation + 4).tolist() == rel[q].tolist()


def test_decode_cuts_at_boundaries_and_names_by_mean_probability():
    n = 9000
    i = np.arange(n)
    section = 3.0 - 0.01 * np.minimum(abs(i - 3000), abs(i - 6000))
    labels = np.zeros((n, 10))
    labels[:3000, L("verse")] = 5
    labels[3000:6000, L("solo")] = 5
    labels[6000:, L("chorus")] = 5
    got = model.decode_parts(section, labels)
    assert [(p.start_sec, p.end_sec, p.label) for p in got] == [
        (0, 30, "verse"),
        (30, 60, "solo"),
        (60, 90, "chorus"),
    ]


def test_the_stronger_of_two_boundaries_within_12_s_wins():
    i = np.arange(6000)
    section = np.maximum(3.0 - 0.01 * abs(i - 3000), 2.0 - 0.01 * abs(i - 3800))
    got = model.decode_parts(section, np.zeros((6000, 10)))
    assert [p.start_sec for p in got] == [0, 30]


def test_a_flat_boundary_curve_is_not_cut():
    got = model.decode_parts(np.zeros(6000), np.zeros((6000, 10)))
    assert not [p for p in got if 13 < p.start_sec < 47]


def test_six_stems_become_the_models_four_inputs(monkeypatch):
    seen = []
    monkeypatch.setattr(model, "log_spectrogram", lambda y: seen.append(y.copy()) or y)
    names = ("bass", "drums", "other", "guitar", "keys", "vocals")
    model.stem_spectrograms({n: np.full(3, 10.0**i, np.float32) for i, n in enumerate(names)})
    assert [float(y[0]) for y in seen] == [1, 10, 100 + 1000 + 10000, 100000]


def test_boundaries_move_to_the_nearest_bar_line():
    # 120 BPM: a bar is 2 s, a 4-bar loop 8 s; the first bar line is at 0.5 s.
    bars = parts.bar_lines(_loops([0.5, 8.5, 16.5]), 120, 30)
    np.testing.assert_allclose(bars, np.arange(0.5, 30, 2))
    out = parts.to_payload(
        [_part(0, 9.1, intro=0.9), _part(9.1, 21.6, inst=0.7), _part(21.6, 30, **{"break": 0.8})],
        bars,
    )
    assert out == [
        {"start_sec": 0, "end_sec": 8.5, "label": "intro", "confidence": 0.9},
        {"start_sec": 8.5, "end_sec": 22.5, "label": "instrumental", "confidence": 0.7},
        {"start_sec": 22.5, "end_sec": 30, "label": "breakdown", "confidence": 0.8},
    ]


def test_bar_lines_follow_a_drifting_tempo_between_loops():
    bars = parts.bar_lines(_loops([1.0, 9.0, 18.0]), 120, 20)
    np.testing.assert_allclose(bars[:5], [1, 3, 5, 7, 9])
    np.testing.assert_allclose(bars[5:9], [11.25, 13.5, 15.75, 18])


def test_no_tempo_keeps_the_detected_times():
    assert len(parts.bar_lines([], 120, 30)) == 0
    assert len(parts.bar_lines(_loops([0.5]), None, 30)) == 0
    out = parts.to_payload([_part(0, 9.1, verse=1), _part(9.1, 20, chorus=1)], np.array([]))
    assert [p["start_sec"] for p in out] == [0, 9.1]


def test_silence_classes_are_never_shown_and_leave_a_low_score():
    out = parts.to_payload([_part(0, 9, start=0.8, intro=0.15)], np.array([]))
    assert out == [{"start_sec": 0, "end_sec": 9, "label": "intro", "confidence": 0.15}]


def test_a_part_under_half_a_bar_joins_the_next_one():
    bars = np.arange(0, 30, 2.0)
    out = parts.to_payload(
        [_part(0, 10, verse=1), _part(10, 10.6, solo=1), _part(10.6, 30, chorus=1)], bars
    )
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [
        (0, 10, "verse"),
        (10, 30, "chorus"),
    ]


def test_a_last_part_moved_past_the_end_is_dropped():
    bars = np.array([0, 10, 20, 31.0])
    out = parts.to_payload([_part(0, 26, verse=1), _part(26, 30, outro=1)], bars)
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [(0, 30, "verse")]


def test_silence_before_the_music_is_not_a_part():
    sliver = [_part(0, 0.4, chorus=0.3), _part(0.4, 16, intro=0.9), _part(16, 30, verse=1)]
    out = _shown(sliver)
    assert [(p["start_sec"], p["label"]) for p in out] == [(0, "intro"), (16, "verse")]


NO_DOWNBEATS = np.zeros(1)
HEARD = parts.Heard(parts=[], downbeats=NO_DOWNBEATS, power={}, seconds=0.0)


def _run(loops, bpm):
    """Both halves of the feature, as the pipeline runs them."""
    return parts.song_parts("j", parts.listen("j", {}), loops, bpm)


def _hears(found):
    return lambda *_: (found, NO_DOWNBEATS)


def test_off_by_default(monkeypatch):
    monkeypatch.delenv("SONG_PARTS", raising=False)
    monkeypatch.setattr(parts, "load_folds", lambda: pytest.fail("ran while off"))
    assert _run([], 120) is None


@pytest.mark.parametrize("folds", [[], [{}]])
def test_missing_or_broken_weights_never_raise(monkeypatch, folds):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: folds)
    monkeypatch.setattr(parts, "_load_stems", lambda _: {"drums": np.zeros(44100, np.float32)})
    assert _run([], 120) is None


def test_the_names_are_checked_against_the_stems(monkeypatch):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: [{}])
    stems = {"drums": np.ones(44100, np.float32)}
    monkeypatch.setattr(parts, "_load_stems", lambda _: stems)
    monkeypatch.setattr(parts.model, "listen", _hears([_part(0, 30, verse=0.9)]))
    monkeypatch.setattr(parts, "check_names", lambda payload, power: [*payload, power])
    verse = {"start_sec": 0, "end_sec": 30, "label": "verse", "confidence": 0.9}
    named, heard = _run([], None)
    assert named == verse and list(heard) == ["drums"] and len(heard["drums"]) == 2


@pytest.mark.parametrize("on", [True, False])
def test_the_pipeline_stores_parts_on_the_extracting_row_only_when_on(monkeypatch, on):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    named = [{"start_sec": 0, "end_sec": 8, "label": "verse", "confidence": 0.9}]
    loop = {"stem": "drums", "start_sec": 0.0, "end_sec": 8.0, "start_bar": 0}
    seen = _drive(
        monkeypatch,
        lambda *a, **k: ([loop], {"bpm": 120.0, "musical_key": "C major"}, {}, {}),
    )
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: on)
    monkeypatch.setattr(pipeline, "listen_for_parts", lambda *_: HEARD)
    monkeypatch.setattr(pipeline, "song_parts", lambda _job, heard, *_: named if heard else None)
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    row = [d for s, p, d in seen["events"] if (s, p) == ("extracting", "completed")]
    assert row == [{"song_parts": named} if on else None]
    assert seen["status"][-1] == "done"


def test_parts_keep_the_other_notes_on_the_row(monkeypatch):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    seen = _drive(monkeypatch, lambda *a, **k: ([], {"bpm": None, "musical_key": None}, {}, {}))
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: True)
    monkeypatch.setattr(pipeline, "listen_for_parts", lambda *_: HEARD)
    monkeypatch.setattr(pipeline, "song_parts", lambda *a: ["part"])
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    row = [d for s, p, d in seen["events"] if (s, p) == ("extracting", "completed")]
    assert row == [{"loops": 0, "reason": "no_reliable_beat", "song_parts": ["part"]}]


def test_silence_after_the_music_is_not_a_part():
    tail = [
        _part(0, 48, verse=0.9),
        _part(48, 64, chorus=0.8),
        _part(64, 70, end=0.87, chorus=0.05),
    ]
    out = _shown(tail, music_sec=64)
    assert [(p["start_sec"], p["end_sec"], p["label"], p["confidence"]) for p in out] == [
        (0, 48, "verse", 0.9),
        (48, 70, "chorus", 0.8),
    ]
    sliver = [_part(0, 48, verse=0.9), _part(48, 63.98, chorus=0.8), _part(63.98, 64, verse=0.3)]
    out = _shown(sliver, np.arange(0, 64, 2.0))
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [
        (0, 48, "verse"),
        (48, 64, "chorus"),
    ]


def test_a_first_part_the_bar_line_makes_too_short_is_not_a_part():
    bars = parts.bar_lines([{"start_sec": 0.3, "start_bar": 0}], 60, 30)
    out = parts.to_payload([_part(0, 2.1, intro=0.9), _part(2.1, 30, verse=0.9)], bars)
    assert out == [{"start_sec": 0, "end_sec": 30, "label": "verse", "confidence": 0.9}]


def _tone_song(sec=20):
    t = np.arange(sec * model.SAMPLE_RATE) / model.SAMPLE_RATE
    beat, half = (t * 2) % 1.0, (t // 16) % 2
    song = {
        "bass": 0.3 * np.sin(2 * np.pi * (55 + 27.5 * half) * t),
        "drums": 0.5 * np.exp(-30 * beat) * np.sin(2 * np.pi * 180 * t * (1 + beat)),
        "other": 0.2
        * (np.sin(2 * np.pi * 440 * t) + np.sin(2 * np.pi * 554.37 * t))
        * (0.3 + 0.7 * half),
        "vocals": 0.3 * np.sin(2 * np.pi * (660 + 40 * np.sin(2 * np.pi * 5 * t)) * t) * half,
    }
    return {name: y.astype(np.float32) for name, y in song.items()}


def test_the_committed_weights_give_the_recorded_logits():
    # Recorded from this port at 5465606 (which matched all-in-one 3.1.0 to 1.3e-6, PR #1047).
    (fold,) = parts.load_folds()
    section, labels, downbeats = model.activations(model.stem_spectrograms(_tone_song()), fold)
    assert section.shape == downbeats.shape == (2000,) and labels.shape == (2000, 10)
    np.testing.assert_allclose(
        section[[0, 500, 1000, 1500, 1999]],
        [-1.2703, -8.1223, -8.8775, -10.3071, -2.013],
        atol=5e-3,
    )
    np.testing.assert_allclose(
        labels[500],
        [0.064, -6.4271, 6.0017, -2.4104, -1.0165, -1.1871, 2.0386, -2.1112, 0.3544, 0.2733],
        atol=5e-3,
    )
    np.testing.assert_allclose(
        labels[1500],
        [-1.6637, -7.398, 5.9279, -3.0917, -1.6572, -1.4276, 2.2179, -2.4928, 0.002, 0.3904],
        atol=5e-3,
    )
    np.testing.assert_allclose(
        downbeats[[0, 500, 1000, 1500, 1999]],
        [-0.7294, -1.2816, -1.5991, -6.9012, -1.5631],
        atol=5e-3,
    )


def test_a_boundary_on_the_first_frame_is_not_a_cut():
    section = 3.0 - 0.01 * np.arange(6000)
    got = model.decode_parts(section, np.zeros((6000, 10)))
    assert [(p.start_sec, p.end_sec) for p in got] == [(0, 60)]


def test_bar_lines_run_back_to_the_start_of_the_song_in_order():
    loops = [{"start_sec": 5.0, "start_bar": 0}, {"start_sec": 13.0, "start_bar": 4}]
    np.testing.assert_allclose(parts.bar_lines(loops, 120, 16), [1, 3, 5, 7, 9, 11, 13, 15])


def test_one_short_part_is_kept():
    out = _shown([_part(0, 1.5, verse=0.7)])
    assert out == [{"start_sec": 0, "end_sec": 1.5, "label": "verse", "confidence": 0.7}]


def test_weights_are_never_unpickled(tmp_path):
    np.savez(tmp_path / "bad.npz", w=np.array([{"a": 1}], dtype=object))
    with pytest.raises(ValueError, match="allow_pickle"):
        parts.load_folds(tmp_path)


def test_stems_are_read_as_mono_44k_and_unknown_names_are_skipped(tmp_path):
    import soundfile as sf

    stereo = np.zeros((22050, 2), np.float32)
    for name in ("drums", "vocals", "mix"):
        sf.write(tmp_path / f"{name}.wav", stereo, 22050)
    stems = parts._load_stems({n: str(tmp_path / f"{n}.wav") for n in ("drums", "vocals", "mix")})
    assert sorted(stems) == ["drums", "vocals"]
    assert stems["drums"].shape == (44100,)


def test_song_parts_run_off_the_event_loop_under_a_heartbeat(monkeypatch):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    seen = _drive(monkeypatch, lambda *a, **k: ([], {"bpm": None, "musical_key": None}, {}, {}))
    beating: list[str] = []
    where: dict = {}

    @contextlib.asynccontextmanager
    async def heartbeat(_job_id):
        beating.append("on")
        try:
            yield
        finally:
            beating.pop()

    def fake_listen(*_a):
        where["beating"] = bool(beating)
        where["thread"] = threading.current_thread()
        return None

    monkeypatch.setattr(pipeline, "_stage_heartbeat", heartbeat)
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: True)
    monkeypatch.setattr(pipeline, "listen_for_parts", fake_listen)
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    assert where["beating"], "the reaper must not take a job that is naming its parts"
    assert where["thread"] is not threading.main_thread(), "it must not block the event loop"
    row = [d for s, p, d in seen["events"] if (s, p) == ("extracting", "completed")]
    assert row == [{"loops": 0, "reason": "no_reliable_beat"}], "no parts: the row is unchanged"
    assert seen["status"][-1] == "done"


def test_a_quiet_ending_the_model_calls_the_end_is_still_a_part():
    tail = [_part(0, 48, verse=0.9), _part(48, 64, end=0.4, outro=0.3)]
    assert [p["label"] for p in _shown(tail, music_sec=54)] == ["verse", "outro"]
    assert [p["label"] for p in _shown(tail, music_sec=50)] == ["verse"]


def test_a_silent_break_the_model_calls_a_verse_is_a_part():
    found = [_part(0, 48, chorus=0.9), _part(48, 64, verse=0.4)]
    assert [p["label"] for p in _shown(found, music_sec=48)] == ["chorus", "verse"]


def test_every_trailing_end_part_and_sliver_goes():
    # Real weights on 64 s of music + 60 s of silence give two "end" parts, the second 0.01 s.
    tail = [
        _part(0, 48, verse=0.9),
        _part(48, 64, chorus=0.8),
        _part(64, 123.99, end=0.79, intro=0.08),
        _part(123.99, 124, end=0.75, intro=0.1),
    ]
    out = _shown(tail, music_sec=64)
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [
        (0, 48, "verse"),
        (48, 124, "chorus"),
    ]


def test_an_edge_part_of_two_seconds_is_a_part():
    def spans(found, bars=()):
        return [(p["start_sec"], p["end_sec"]) for p in _shown(found, bars)]

    assert spans([_part(0, 28, verse=1), _part(28, 30, outro=1)]) == [(0, 28), (28, 30)]
    assert spans([_part(0, 28.1, verse=1), _part(28.1, 30, outro=1)]) == [(0, 30)]
    assert spans([_part(0, 2, intro=1), _part(2, 30, verse=1)]) == [(0, 2), (2, 30)]
    assert spans([_part(0, 1.9, intro=1), _part(1.9, 30, verse=1)]) == [(0, 30)]
    # A bar line that leaves the first part exactly 2 s long keeps it.
    bars = np.arange(0, 30, 2.0)
    assert spans([_part(0, 2.99, intro=1), _part(2.99, 30, verse=1)], bars) == [(0, 2), (2, 30)]


def test_a_first_sliver_goes_before_the_bar_lines_are_used():
    # 80 BPM with the first bar line at 2.5 s: the 0.01 s sliver must not become a 2.5 s part.
    sliver = [_part(0, 0.01, intro=0.58), _part(0.01, 17, intro=0.93), _part(17, 30, verse=1)]
    out = _shown(sliver, np.arange(2.5, 30, 3.0))
    assert [(p["start_sec"], p["end_sec"], p["label"], p["confidence"]) for p in out] == [
        (0, 17.5, "intro", 0.93),
        (17.5, 30, "verse", 1.0),
    ]


def test_a_last_part_the_bar_line_makes_too_short_is_not_a_part():
    bars = np.arange(1.0, 40, 4.0)
    out = parts.to_payload([_part(0, 27.5, verse=1), _part(27.5, 30, outro=1)], bars)
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [(0, 30, "verse")]


@pytest.mark.parametrize("value", ["true", "0", "", "yes"])
def test_only_1_turns_song_parts_on(monkeypatch, value):
    monkeypatch.setenv("SONG_PARTS", value)
    assert not parts.enabled()


def test_a_first_part_of_a_second_and_a_half_is_silence():
    out = _shown([_part(0, 1.5, chorus=0.9), _part(1.5, 30, verse=1)])
    assert [(p["start_sec"], p["label"]) for p in out] == [(0, "verse")]


def test_any_error_is_swallowed(monkeypatch):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: [{}])
    for error in (RuntimeError, MemoryError, OSError):

        def boom(_, error=error):
            raise error("x")

        monkeypatch.setattr(parts, "_load_stems", boom)
        assert _run([], 120) is None


def test_song_parts_snaps_to_the_songs_bar_lines(monkeypatch):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: [{}])
    monkeypatch.setattr(parts, "_load_stems", lambda _: {"drums": drums})
    drums = np.repeat(np.float32([1, 0]), [24 * 44100, 6 * 44100])
    found = [_part(0, 9.1, verse=1), _part(9.1, 24, chorus=1), _part(24, 30, end=1)]
    monkeypatch.setattr(parts.model, "listen", _hears(found))
    monkeypatch.setattr(parts, "check_names", lambda payload, _: payload)
    out = _run(_loops([0.5, 8.5, 16.5]), 120)
    assert [(p["start_sec"], p["label"]) for p in out] == [(0, "verse"), (8.5, "chorus")]


def test_the_guitar_and_keys_stems_are_read(tmp_path):
    import soundfile as sf

    names = ("bass", "drums", "other", "vocals", "guitar", "keys")
    for name in names:
        sf.write(tmp_path / f"{name}.wav", np.zeros(4410, np.float32), 44100)
    stems = parts._load_stems({n: str(tmp_path / f"{n}.wav") for n in names})
    assert sorted(stems) == sorted(names)


def test_weight_sets_are_averaged(monkeypatch):
    monkeypatch.setattr(model, "stem_spectrograms", lambda _: None)
    monkeypatch.setattr(
        model, "activations", lambda _, w: (np.full(3, w), np.full((3, 10), w), np.full(3, w - 2))
    )
    monkeypatch.setattr(model, "decode_parts", lambda s, f: (float(s[0]), float(f[0, 0])))
    found, downbeats = model.listen({}, [1.0, 3.0])
    assert found == (2.0, 2.0)
    np.testing.assert_allclose(downbeats, 0.5)  # a logit of 0


def test_the_pipeline_hands_song_parts_the_loops_and_tempo(monkeypatch):
    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    loop = {"stem": "drums", "start_sec": 0.0, "end_sec": 8.0, "start_bar": 0}
    _drive(
        monkeypatch,
        lambda *a, **k: ([loop], {"bpm": 120.0, "musical_key": "C major"}, {}, {}),
    )
    got = []
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: True)
    monkeypatch.setattr(pipeline, "listen_for_parts", lambda *_: HEARD)
    monkeypatch.setattr(pipeline, "song_parts", lambda *a: got.append(a[1:]))
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    assert got == [(HEARD, [loop], 120.0)]


def test_silence_joined_to_an_ending_does_not_make_it_silent():
    found = [_part(0, 48, verse=0.9), _part(48, 64, end=0.5, outro=0.4), _part(64, 130, end=0.9)]
    out = _shown(found, music_sec=64)
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [
        (0, 48, "verse"),
        (48, 130, "outro"),
    ]


def test_only_a_part_the_model_calls_the_end_can_be_silent():
    found = [_part(0, 48, verse=0.9), _part(48, 64, outro=0.9)]
    assert [p["label"] for p in _shown(found, music_sec=48)] == ["verse", "outro"]


def test_a_high_downbeat_logit_is_a_high_score(monkeypatch):
    monkeypatch.setattr(model, "stem_spectrograms", lambda _: None)
    monkeypatch.setattr(
        model, "activations", lambda _, w: (np.zeros(3), np.zeros((3, 10)), np.full(3, w))
    )
    monkeypatch.setattr(model, "decode_parts", lambda s, f: [])
    _, downbeats = model.listen({}, [1.0, 3.0])
    np.testing.assert_allclose(downbeats, 0.8808, atol=1e-4)  # sigmoid(+2), not sigmoid(-2)


def test_listen_hands_on_the_models_own_downbeat_curve(monkeypatch):
    curve = np.array([0.1, 0.9, 0.2])
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: [{}])
    monkeypatch.setattr(parts, "_load_stems", lambda _: {"drums": np.ones(44100, np.float32)})
    monkeypatch.setattr(parts.model, "listen", lambda *_: ([_part(0, 30, verse=0.9)], curve))
    heard = parts.listen("j", {})
    assert heard.downbeats is curve and len(heard.parts) == 1


# ------------------------------------------------------- compiled GELU, one thread an instrument
def _fold():
    return parts.load_folds()[0]


def _noise(frames=700):
    return np.abs(np.random.default_rng(3).normal(size=(4, frames, 81))).astype(np.float32)


@pytest.fixture
def fresh_gelu():
    compiled = model._compiled_gelu  # a test may put another one in its place
    compiled.cache_clear()
    yield
    compiled.cache_clear()


def test_the_compiled_gelu_is_the_numpy_one(monkeypatch, fresh_gelu):
    x = np.linspace(-9, 9, 6000, dtype=np.float32).reshape(20, 3, 100)
    x = x.transpose(1, 0, 2)  # not contiguous, as a view can be
    assert model._compiled_gelu() is not None
    fast = model._gelu(x)
    monkeypatch.setattr(model, "_compiled_gelu", lambda: None)
    slow = model._gelu(x)
    assert fast.dtype == slow.dtype == np.float32 and fast.shape == x.shape
    np.testing.assert_allclose(fast, slow, atol=1e-6)


def test_a_numba_that_cannot_compile_leaves_the_numpy_form(monkeypatch, capsys, fresh_gelu):
    import numba

    def refuse(*_a, **_k):
        raise RuntimeError("no compiler here")

    monkeypatch.setattr(numba, "njit", refuse)
    x = np.array([-1.0, 0.0, 1.0], np.float32)
    np.testing.assert_allclose(model._gelu(x), [-0.15865526, 0, 0.8413447], atol=1e-6)
    model._gelu(x)
    assert capsys.readouterr().err.count("song_parts_gelu_not_compiled") == 1


@pytest.mark.parametrize("raw,most", [(None, 4), ("1", 1), ("2", 2), ("9", 4), ("0", 1), ("x", 4)])
def test_the_thread_switch_changes_the_speed_and_not_one_bit_of_the_result(monkeypatch, raw, most):
    monkeypatch.delenv("SONG_PARTS_THREADS", raising=False)
    if raw is not None:
        monkeypatch.setenv("SONG_PARTS_THREADS", raw)
    pools = []
    real = model.ThreadPoolExecutor
    monkeypatch.setattr(model, "ThreadPoolExecutor", lambda n: pools.append(n) or real(n))
    used = set()
    layer = model._attend_time
    monkeypatch.setattr(
        model, "_attend_time", lambda *a: used.add(threading.current_thread()) or layer(*a)
    )
    got = model.activations(_noise(), _fold())
    assert pools == ([] if most == 1 else [most])
    assert (threading.current_thread() in used) is (most == 1)
    monkeypatch.setenv("SONG_PARTS_THREADS", "1")
    for a, b in zip(got, model.activations(_noise(), _fold()), strict=True):
        assert np.array_equal(a, b)


def test_an_error_in_one_instrument_is_not_lost(monkeypatch):
    monkeypatch.setattr(model, "_attend_time", lambda *_a: 1 / 0)
    with pytest.raises(ZeroDivisionError):
        model.activations(_noise(200), _fold())
