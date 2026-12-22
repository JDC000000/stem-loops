"""Song parts: decoding the model's output, bar snapping, and never failing a song."""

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


def test_a_part_under_half_a_bar_joins_the_one_before():
    bars = np.arange(0, 30, 2.0)
    out = parts.to_payload(
        [_part(0, 10, verse=1), _part(10, 10.6, solo=1), _part(10.6, 30, chorus=1)], bars
    )
    assert [(p["start_sec"], p["end_sec"]) for p in out] == [(0, 10), (10, 30)]


def test_a_last_part_moved_past_the_end_is_dropped():
    bars = np.array([0, 10, 20, 31.0])
    out = parts.to_payload([_part(0, 26, verse=1), _part(26, 30, outro=1)], bars)
    assert [(p["start_sec"], p["end_sec"], p["label"]) for p in out] == [(0, 30, "verse")]


def test_silence_before_the_music_is_not_a_part():
    sliver = [_part(0, 0.4, chorus=0.3), _part(0.4, 16, intro=0.9), _part(16, 30, verse=1)]
    out = parts.to_payload(sliver, np.array([]))
    assert [(p["start_sec"], p["label"]) for p in out] == [(0, "intro"), (16, "verse")]


def test_off_by_default(monkeypatch):
    monkeypatch.delenv("SONG_PARTS", raising=False)
    monkeypatch.setattr(parts, "load_folds", lambda: pytest.fail("ran while off"))
    assert parts.song_parts("j", {}, [], 120) is None


@pytest.mark.parametrize("folds", [[], [{}]])
def test_missing_or_broken_weights_never_raise(monkeypatch, folds):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: folds)
    monkeypatch.setattr(parts, "_load_stems", lambda _: {"drums": np.zeros(44100, np.float32)})
    assert parts.song_parts("j", {}, [], 120) is None


def test_the_names_are_checked_against_the_stems(monkeypatch):
    monkeypatch.setenv("SONG_PARTS", "1")
    monkeypatch.setattr(parts, "load_folds", lambda: [{}])
    monkeypatch.setattr(parts, "_load_stems", lambda _: "stems")
    monkeypatch.setattr(parts.model, "detect_parts", lambda *_: [_part(0, 30, verse=0.9)])
    monkeypatch.setattr(parts, "check_names", lambda payload, stems: [*payload, stems])
    verse = {"start_sec": 0, "end_sec": 30, "label": "verse", "confidence": 0.9}
    assert parts.song_parts("j", {}, [], None) == [verse, "stems"]


@pytest.mark.parametrize("on", [True, False])
def test_the_pipeline_stores_parts_on_the_extracting_row_only_when_on(monkeypatch, on):
    import asyncio

    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    named = [{"start_sec": 0, "end_sec": 8, "label": "verse", "confidence": 0.9}]
    loop = {"stem": "drums", "start_sec": 0.0, "end_sec": 8.0, "start_bar": 0}
    seen = _drive(
        monkeypatch,
        lambda *a, **k: ([loop], {"bpm": 120.0, "musical_key": "C major"}, {}, {}),
    )
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: on)
    monkeypatch.setattr(pipeline, "song_parts", lambda *a: named)
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    row = [d for s, p, d in seen["events"] if (s, p) == ("extracting", "completed")]
    assert row == [{"song_parts": named} if on else None]
    assert seen["status"][-1] == "done"


def test_parts_keep_the_other_notes_on_the_row(monkeypatch):
    import asyncio

    from worker import pipeline

    from .test_beatless_finishes_done import _drive

    seen = _drive(monkeypatch, lambda *a, **k: ([], {"bpm": None, "musical_key": None}, {}, {}))
    monkeypatch.setattr(pipeline, "song_parts_enabled", lambda: True)
    monkeypatch.setattr(pipeline, "song_parts", lambda *a: ["part"])
    asyncio.run(pipeline._run_pipeline("11111111-2222-4333-8444-555555555555"))
    row = [d for s, p, d in seen["events"] if (s, p) == ("extracting", "completed")]
    assert row == [{"loops": 0, "reason": "no_reliable_beat", "song_parts": ["part"]}]
