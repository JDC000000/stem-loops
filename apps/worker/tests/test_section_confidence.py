"""D16 phase A: every section label carries a 0..1 confidence (section_labeler.py).

The labels themselves must not move (pinned against the pre-D16 rule below); only the
score is new, and every score is a distance from the line the rule drew.
"""

from __future__ import annotations

import os
import random
import uuid

import numpy as np
import pytest
import soundfile as sf

from worker import pipeline
from worker.classifier import section_labeler
from worker.classifier.energy_classifier import (
    classify_energy,
    energy_thresholds,
    segment_rms,
)
from worker.classifier.section_labeler import EDGE_FRACTION, label_sections

A = pytest.approx


def _segs(n: int, length: float = 4.0, offset: float = 0.0) -> list[tuple[float, float]]:
    return [(offset + i * length, offset + (i + 1) * length) for i in range(n)]


@pytest.fixture
def lines_2_and_6(monkeypatch):
    """Clean thresholds (lo=2, hi=6, band=4) so every expected score is hand-computable."""
    monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _rms: (2.0, 6.0))


# ------------------------------------------------------------------ the labels do not move


def _pre_d16_rule(segments, energy_levels):
    """Verbatim copy of label_sections before D16 (labels only)."""
    n = len(segments)
    labels = []
    for i, energy in enumerate(energy_levels[:n]):
        frac = i / max(n - 1, 1)
        if frac < 0.10:
            lbl = "intro"
        elif frac > 0.90:
            lbl = "outro"
        elif energy == "high":
            lbl = "chorus"
        elif energy == "low":
            lbl = "bridge" if (labels and labels[-1] == "chorus") else "verse"
        else:
            lbl = "verse"
        labels.append(lbl)
    return labels


def test_labels_are_exactly_the_pre_d16_rule():
    rng = random.Random(16)
    for n in [*range(1, 25), 40, 97]:
        for _ in range(20):
            rms = [rng.random() for _ in range(n)]
            lo, hi = energy_thresholds(rms)
            energies = ["low" if v <= lo else "high" if v >= hi else "mid" for v in rms]
            got = label_sections(_segs(n), energies, rms)
            assert [lbl for lbl, _ in got] == _pre_d16_rule(_segs(n), energies)
            assert all(0.0 <= c <= 1.0 for _, c in got)


def test_empty_song_has_no_sections():
    assert label_sections([], [], []) == []


# ------------------------------------------------------------------ energy branches


def test_energy_branches_score_their_margin_from_the_line(lines_2_and_6):
    energies = ["low", "high", "low", "high", "low", "mid", "mid", "low", "high", "high", "high"]
    rms = [1.0, 8.0, 1.0, 7.0, 0.0, 4.0, 5.5, 1.0, 10.0, 14.0, 9.0]
    got = label_sections(_segs(11), energies, rms)
    assert [lbl for lbl, _ in got] == [
        "intro",  # i=0
        "chorus",  # i=1: frac 0.1 is NOT < 0.1
        "bridge",
        "chorus",
        "bridge",
        "verse",
        "verse",
        "verse",
        "chorus",
        "chorus",  # i=9: frac 0.9 is NOT > 0.9
        "outro",
    ]
    assert [c for _, c in got] == A(
        [
            1.0,  # intro: [0,4) wholly inside the first 4.4 s
            0.5,  # chorus (8-6)/4
            0.25,  # bridge: min(own (2-1)/4 = .25, prev chorus .5)
            0.25,  # chorus (7-6)/4
            0.25,  # bridge: min(own (2-0)/4 = .5, prev chorus .25)
            1.0,  # mid verse at band centre: min(2, 2) / 2
            0.25,  # mid verse near the high line: min(3.5, 0.5) / 2
            0.25,  # low verse (2-1)/4 (prev is a verse, so not a bridge)
            1.0,  # chorus (10-6)/4
            1.0,  # chorus (14-6)/4 = 2, clamped to 1
            1.0,  # outro: [40,44) wholly inside the last 4.4 s
        ]
    )


@pytest.mark.parametrize(
    "energy,v,label,want",
    [
        ("high", 6.0, "chorus", 0.0),  # exactly on the high line
        ("high", 5.0, "chorus", 0.0),  # inconsistent input below the line: clamped, not < 0
        ("low", 2.0, "verse", 0.0),  # exactly on the low line
        ("low", 3.0, "verse", 0.0),  # above the low line: clamped
        ("low", -10.0, "verse", 1.0),  # far below: clamped to 1
        ("mid", 2.0, "verse", 0.0),  # mid on the low edge
        ("mid", 6.0, "verse", 0.0),  # mid on the high edge
        ("mid", 3.0, "verse", 0.5),  # min(1, 3) / 2
        ("mid", 1.0, "verse", 0.0),  # mid below the band: clamped
        ("mid", 9.0, "verse", 0.0),  # mid above the band: clamped
        ("weird", 4.0, "verse", 1.0),  # any other class is treated as mid, as the rule does
    ],
)
def test_energy_boundaries(lines_2_and_6, energy, v, label, want):
    """One body segment (index 5 of 11; the rest mid at 4) scored at a boundary."""
    energies = ["mid"] * 11
    rms = [4.0] * 11
    energies[5], rms[5] = energy, v
    assert label_sections(_segs(11), energies, rms)[5] == (label, A(want))


def test_no_loudness_contrast_scores_every_energy_label_zero(monkeypatch):
    monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _rms: (3.0, 3.0))
    got = label_sections(_segs(11), ["high", "high", "low", "mid"] + ["high"] * 7, [3.0] * 11)
    assert [c for _, c in got[1:10]] == [0.0] * 9
    assert got[0] == ("intro", A(1.0)) and got[10] == ("outro", A(1.0))


def test_constant_loudness_track_end_to_end_has_zero_energy_confidence():
    """No patch: the production thresholds and classifier. A flat track gives hi == lo,
    and a value ON the low line is "low" (classify_energy's `<=`), so every body is a verse."""
    sr = 1000
    y = np.full(44 * sr, 0.3, dtype=np.float32)
    rms = segment_rms(y, sr, _segs(11))
    lo, hi = energy_thresholds(rms)
    assert lo == hi
    energies = classify_energy(y, sr, _segs(11))
    assert energies == ["low"] * 11
    got = label_sections(_segs(11), energies, rms)
    assert [lbl for lbl, _ in got[1:10]] == ["verse"] * 9
    assert [c for _, c in got[1:10]] == [0.0] * 9


# ------------------------------------------------------------------ position branches


@pytest.mark.parametrize(
    "n,want",
    [
        (1, [("intro", 0.1)]),  # the whole song is one segment: 10% of it is in the zone
        (2, [("intro", 0.2), ("outro", 0.2)]),  # each half holds a fifth of its zone
        (3, [("intro", 0.3), ("verse", 1.0), ("outro", 0.3)]),
    ],
)
def test_few_segments_give_weak_position_certainty(n, want):
    # 10 s segments; with n=3 the middle is mid energy at the band centre.
    rms = [0.0, 1.0, 2.0][:n] if n == 3 else [1.0] * n
    energies = ["low", "mid", "high"][:n] if n == 3 else ["mid"] * n
    got = label_sections(_segs(n, length=10.0), energies, rms)
    assert got == [(lbl, A(c)) for lbl, c in want]


def test_position_is_measured_from_the_songs_own_start_not_zero():
    got = label_sections(_segs(3, length=10.0, offset=100.0), ["mid"] * 3, [1.0] * 3)
    assert got[0] == ("intro", A(0.3)) and got[2] == ("outro", A(0.3))


def test_edge_segments_partly_outside_their_zone():
    # 21 segments over 0..100 s, so each edge zone is 10 s. Index 1 is an intro (1/20 < .1)
    # and index 19 an outro (19/20 > .9); both are long enough to poke out of their zone.
    segs = [(0.0, 2.0), (2.0, 12.0)] + _segs(17, offset=12.0) + [(80.0, 95.0), (95.0, 100.0)]
    got = label_sections(segs, ["mid"] * 21, [1.0] * 21)
    assert EDGE_FRACTION == 0.10
    assert got[0] == ("intro", A(1.0))
    assert got[1] == ("intro", A(0.8))  # 8 of its 10 s are inside [0, 10]
    assert got[19] == ("outro", A(5.0 / 15.0))  # 5 of its 15 s are inside [90, 100]
    assert got[20] == ("outro", A(1.0))


def test_zero_length_edge_segment_scores_zero():
    got = label_sections([(0.0, 0.0), (0.0, 10.0)], ["mid", "mid"], [1.0, 1.0])
    assert got[0] == ("intro", 0.0)


# ------------------------------------------------------------------ pipeline wiring


def test_extract_and_tag_puts_each_sections_confidence_on_its_loops(tmp_path, monkeypatch):
    """Real segment_rms / classify_energy / thresholds / label_sections over real audio;
    only the beat tracking, tagging and DB are stubbed."""
    sr = 8000
    amps = [0.1, 0.9, 0.05, 0.3, 0.02, 0.35, 0.4, 0.06, 1.0, 0.25, 0.1]
    rng = np.random.default_rng(16)
    y = np.concatenate([a * rng.standard_normal(4 * sr) for a in amps]).astype(np.float32)
    path = os.path.join(tmp_path, "drums.wav")
    sf.write(path, y, sr, subtype="FLOAT")  # lossless, so the rms below is the worker's
    segs = _segs(11)
    loops = [
        {"stem": stem, "start_sec": s, "end_sec": e, "start_bar": i * 2}
        for stem in ("drums", "bass")
        for i, (s, e) in enumerate(segs)
    ]
    monkeypatch.setattr(pipeline, "detect_music_start", lambda *a, **k: 0.0)
    monkeypatch.setattr(pipeline, "estimate_beat_grid", lambda *a, **k: None)
    monkeypatch.setattr(
        pipeline, "detect_bpm_and_key", lambda *a, **k: {"bpm": 120.0, "musical_key": "C major"}
    )
    monkeypatch.setattr(pipeline, "extract_loops", lambda *a, **k: [dict(lp) for lp in loops])
    monkeypatch.setattr(pipeline, "_update_job_tags", lambda *a: None)

    got, _tags, seg_label, _ = pipeline.extract_and_tag(
        "job-d16", {"drums": path, "bass": path}, None, 2, sr=sr
    )

    by_seg = {}
    for lp in got:
        by_seg.setdefault((lp["start_sec"], lp["end_sec"]), set()).add(lp["section_confidence"])
    assert all(len(v) == 1 for v in by_seg.values()), "both stems share their section's score"
    conf = {seg: next(iter(v)) for seg, v in by_seg.items()}
    assert all(isinstance(c, float) and 0.0 <= c <= 1.0 for c in conf.values())
    # The edges sit wholly inside the 4.4 s zones.
    assert (seg_label[segs[0]], conf[segs[0]]) == ("intro", A(1.0))
    assert (seg_label[segs[10]], conf[segs[10]]) == ("outro", A(1.0))
    # The loudest body segment is a chorus and the score agrees with the labeler's own math.
    rms = segment_rms(y, sr, segs)
    want = label_sections(segs, classify_energy(y, sr, segs), rms)
    assert seg_label[segs[8]] == "chorus" and conf[segs[8]] > 0.5
    assert [conf[s] for s in segs] == [c for _, c in want]


def test_record_loops_writes_section_confidence_as_the_16th_column(monkeypatch):
    rows: list[tuple] = []
    monkeypatch.setattr(pipeline, "_insert_loop", rows.append)
    loops = [
        {
            "stem": "drums",
            "start_sec": 0.0,
            "end_sec": 8.0,
            "start_bar": 0,
            "section_confidence": 0.82,
        },
        {"stem": "drums", "start_sec": 8.0, "end_sec": 16.0, "start_bar": 4},
    ]
    pipeline.record_loops(
        str(uuid.uuid4()),
        loops,
        {"bpm": 120.0, "musical_key": "C major"},
        {(0.0, 8.0): "chorus"},
        {(0.0, 8.0): "high"},
        4,
    )
    assert len(rows[0]) == 16
    assert rows[0][3] == "chorus" and rows[0][15] == 0.82
    assert rows[1][15] is None, "a loop nothing scored is written NULL, not 0"


def test_insert_sql_names_section_confidence_with_a_matching_placeholder(monkeypatch):
    seen = {}

    class _C:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def execute(self, sql, params):
            seen["sql"], seen["params"] = sql, params

        def commit(self):
            pass

    monkeypatch.setattr(pipeline, "_db", lambda: _C())
    pipeline._insert_loop(tuple(range(16)))
    sql = " ".join(seen["sql"].split())
    cols = sql.split("loops(", 1)[1].split(")", 1)[0].split(",")
    assert [c.strip() for c in cols][-1] == "section_confidence"
    assert sql.count("%s") == len(cols) == 16
