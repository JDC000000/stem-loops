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


def _amp(db: float, ref: float = 1.0) -> float:
    """The RMS that sits ``db`` decibels above ``ref``."""
    return ref * 10 ** (db / 20)


@pytest.fixture
def lines_1_and_4(monkeypatch):
    """Clean thresholds lo=1, hi=4 (12 dB contrast, above the 2 dB floor) so every expected
    score is hand-computable: chorus = clamp((dB above 1 - 3) / 3), verse = clamp((dB
    below 4 - 3) / 3)."""
    monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _rms: (1.0, 4.0))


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


def test_energy_branches_score_their_db_separation(lines_1_and_4):
    energies = ["low", "high", "low", "high", "low", "mid", "mid", "low", "high", "high", "high"]
    rms = [
        1.0,
        _amp(4.5),  # chorus 4.5 dB above lo
        _amp(-1.5, 4.0),  # 1.5 dB below hi -> quiet score 0, so the bridge is 0
        _amp(5.25),  # chorus 5.25 dB above lo
        _amp(-9.0, 4.0),  # 9 dB below hi -> quiet 1.0
        _amp(-4.5, 4.0),  # mid 4.5 dB below hi
        _amp(-3.75, 4.0),  # mid 3.75 dB below hi
        _amp(-5.25, 4.0),  # low 5.25 dB below hi
        _amp(6.0),  # chorus exactly 6 dB above lo
        _amp(20.0),  # chorus 20 dB above lo: clamped to 1
        1.0,
    ]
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
            0.5,  # chorus (4.5 - 3) / 3
            0.0,  # bridge: min(own (1.5 - 3) / 3 -> 0, prev chorus .5)
            0.75,  # chorus (5.25 - 3) / 3
            0.75,  # bridge: min(own (9 - 3) / 3 -> 1, prev chorus .75)
            0.5,  # mid verse (4.5 - 3) / 3
            0.25,  # mid verse (3.75 - 3) / 3
            0.75,  # low verse (5.25 - 3) / 3 (prev is a verse, so not a bridge)
            1.0,  # chorus (6 - 3) / 3
            1.0,  # chorus 20 dB: clamped to 1
            1.0,  # outro: [40,44) wholly inside the last 4.4 s
        ]
    )


@pytest.mark.parametrize(
    "energy,v,label,want",
    [
        ("high", _amp(3.0), "chorus", 0.0),  # exactly 3 dB above lo: ramp start
        ("high", _amp(2.0), "chorus", 0.0),  # below the ramp: clamped, never < 0
        ("high", 0.5, "chorus", 0.0),  # below lo (inconsistent input): clamped
        ("high", _amp(7.5), "chorus", 1.0),  # past the ramp: clamped to 1
        ("high", 0.0, "chorus", 0.0),  # silent: floored epsilon, finite, 0
        ("low", _amp(-3.0, 4.0), "verse", 0.0),  # exactly 3 dB below hi
        ("low", 0.0, "verse", 1.0),  # silent: as far below as it gets
        ("low", 8.0, "verse", 0.0),  # above hi (inconsistent input): clamped
        ("mid", _amp(-4.0, 4.0), "verse", A(1 / 3)),
        ("mid", 4.0, "verse", 0.0),  # mid on the high line
        ("weird", _amp(-6.0, 4.0), "verse", 1.0),  # any other class is treated as mid
    ],
)
def test_energy_boundaries(lines_1_and_4, energy, v, label, want):
    """One body segment (index 5 of 11; the rest mid at 2) scored at a boundary."""
    energies = ["mid"] * 11
    rms = [2.0] * 11
    energies[5], rms[5] = energy, v
    assert label_sections(_segs(11), energies, rms)[5] == (label, A(want))


@pytest.mark.parametrize(
    "lo,hi,scored",
    [
        (3.0, 3.0, False),  # no contrast at all
        (1.0, _amp(1.99), False),  # just under the 2 dB song-level floor
        (1.0, _amp(2.01), True),  # just over the floor: scored
        (0.0, 0.0, False),  # all-silent song
        (float("nan"), float("nan"), False),  # NaN thresholds: never scored, never NaN
    ],
)
def test_song_level_contrast_floor(monkeypatch, lo, hi, scored):
    monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _rms: (lo, hi))
    # Body: a chorus 20 dB above lo and a verse 20 dB below hi, both would score 1.
    energies = ["mid", "high", "low", "mid", "high", "mid", "low", "mid", "mid", "mid", "mid"]
    loud = 10.0 * (lo if lo == lo and lo > 0 else 1.0)
    quiet = 0.1 * (hi if hi == hi and hi > 0 else 1.0)
    rms = [1.0, loud, quiet, quiet, loud, quiet, quiet, quiet, quiet, quiet, 1.0]
    got = label_sections(_segs(11), energies, rms)
    body = [c for _, c in got[1:10]]
    assert all(0.0 <= c <= 1.0 for c in body)
    if scored:
        assert got[1] == ("chorus", A(1.0)) and got[3] == ("verse", A(1.0))
    else:
        assert body == [0.0] * 9
    assert got[0] == ("intro", A(1.0)) and got[10] == ("outro", A(1.0))


def test_contrast_exactly_on_the_floor_is_scored(monkeypatch):
    """`>=` floor, pinned with an exact dB value (20*log10(10) == 20.0 in floats)."""
    monkeypatch.setattr(section_labeler, "CONTRAST_FLOOR_DB", 20.0)
    monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _rms: (1.0, 10.0))
    rms = [1.0] * 5 + [100.0] + [1.0] * 5
    got = label_sections(_segs(11), ["mid"] * 5 + ["high"] + ["mid"] * 5, rms)
    assert got[5] == ("chorus", A(1.0))


def test_scores_depend_on_dB_not_absolute_level(monkeypatch):
    """A quiet stem (1e-4 of full scale) scores exactly as a loud one: only ratios count,
    and the silence epsilon is far below any real level."""
    energies = ["mid", "high", "low", "mid", "high", "mid", "low", "mid", "high", "mid", "mid"]
    rms = [2.0, _amp(4.5), _amp(-9.0, 4.0), _amp(-4.5, 4.0), _amp(6.0), 2.0, 0.5, 3.0, 9.0, 2, 2]
    out = []
    for k in (1.0, 1e-4):
        monkeypatch.setattr(section_labeler, "energy_thresholds", lambda _r, k=k: (k, 4.0 * k))
        out.append(label_sections(_segs(11), energies, [v * k for v in rms]))
    assert out[1] == [(lbl, A(c)) for lbl, c in out[0]]
    # chorus .5; bridge min(own 1, prev .5); mid verse .5; chorus 1
    assert [c for _, c in out[0][1:5]] == A([0.5, 0.5, 0.5, 1.0])


def test_nan_rms_never_escapes_zero_to_one():
    """Real thresholds: one NaN makes the percentiles NaN; every score stays a real 0..1."""
    rms = [0.3, 0.9, float("nan"), 0.2, 0.8, 0.3, 0.9, 0.2, 0.8, 0.3, 0.3]
    energies = ["mid", "high", "low", "low", "high", "mid", "high", "low", "high", "mid", "mid"]
    got = label_sections(_segs(11), energies, rms)
    assert all(c == c and 0.0 <= c <= 1.0 for _, c in got)
    assert [c for _, c in got[1:10]] == [0.0] * 9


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


# ------------------------------------------------------------------ acceptance (PR #863 review)


def _score_song(rms: list[float]) -> list[tuple[str, float]]:
    """Production thresholds + the classify_energy rule, then the labeler."""
    lo, hi = energy_thresholds(rms)
    energies = ["low" if v <= lo else "high" if v >= hi else "mid" for v in rms]
    return label_sections(_segs(len(rms)), energies, rms)


def test_acceptance_flat_track_choruses_are_hidden():
    """Seeded: near-flat tracks (every segment within +-1% loudness) have no real chorus;
    >= 95% of the loops labelled "chorus" must score below the 0.6 display line."""
    rng = random.Random(863)
    confs = []
    for _ in range(500):
        n = rng.randint(12, 40)
        base = rng.uniform(0.05, 0.9)
        rms = [base * (1 + rng.uniform(-0.01, 0.01)) for _ in range(n)]
        confs += [c for lbl, c in _score_song(rms) if lbl == "chorus"]
    assert len(confs) > 1000
    assert sum(c < 0.6 for c in confs) / len(confs) >= 0.95


def test_acceptance_structured_song_choruses_are_shown():
    """Seeded: verse 0.3 / chorus 0.8 RMS (8.5 dB), +-5% noise, real song shapes;
    >= 90% of the loops labelled "chorus" must score at or above 0.6."""
    rng = random.Random(8630)
    confs = []
    for _ in range(500):
        sections = rng.choice(
            [
                "VVCCVVCCVVCC",
                "VVVVCCCCVVVVCCCCCCCC",
                "VVCCVVCCCCVVCCCC",
                "VVVCCCVVVCCCVVCCCC",
            ]
        )
        reps = rng.randint(1, 3)
        level = {"V": 0.3, "C": 0.8}
        rms = [level[ch] * (1 + rng.uniform(-0.05, 0.05)) for ch in sections for _ in range(reps)]
        confs += [c for lbl, c in _score_song(rms) if lbl == "chorus"]
    assert len(confs) > 1000
    assert sum(c >= 0.6 for c in confs) / len(confs) >= 0.90


# ------------------------------------------------------------------ position branches


@pytest.mark.parametrize(
    "n,want",
    [
        (1, [("intro", 0.1)]),  # the whole song is one segment: 10% of it is in the zone
        (2, [("intro", 0.2), ("outro", 0.2)]),  # each half holds a fifth of its zone
        (3, [("intro", 0.3), ("verse", 0.0), ("outro", 0.3)]),  # flat: no contrast
    ],
)
def test_few_segments_give_weak_position_certainty(n, want):
    # 10 s segments, flat loudness, so only the position scores are non-zero.
    rms = [1.0] * n
    energies = ["mid"] * n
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


def test_share_inside_never_leaves_zero_to_one():
    # Segment wholly after / before / straddling / inside the zone [0, 10].
    assert section_labeler._share_inside(12.0, 16.0, 0.0, 10.0) == 0.0
    assert section_labeler._share_inside(-6.0, -2.0, 0.0, 10.0) == 0.0
    assert section_labeler._share_inside(8.0, 12.0, 0.0, 10.0) == A(0.5)
    assert section_labeler._share_inside(-10.0, 20.0, 0.0, 10.0) == A(1 / 3)


def test_late_intro_behind_a_gap_scores_zero_not_negative():
    """13 x 4 s loops with a 2 s gap after loop 0 (extract_loops' phrase-boundary jumps can
    leave one): span 0..54, intro zone [0, 5.4]. Index 1 is still an intro by position
    (1/12 < .1) but starts at 6 s, past the zone: raw overlap/dur = -0.15. Unclamped, that
    reaches the 047 CHECK and fails the job at record_loops."""
    segs = [(0.0, 4.0)] + _segs(12, offset=6.0)
    got = label_sections(segs, ["mid"] * 13, [1.0] * 13)
    assert got[1] == ("intro", 0.0)
    assert got[0] == ("intro", A(1.0))


def test_early_outro_before_a_gap_scores_zero_not_negative():
    """The mirror: a 2 s gap before the last loop; index 11 (11/12 > .9) is an outro that
    ends at 48 s, before the outro zone [48.6, 54]."""
    segs = _segs(12) + [(50.0, 54.0)]
    got = label_sections(segs, ["mid"] * 13, [1.0] * 13)
    assert got[11] == ("outro", 0.0)
    assert got[12] == ("outro", A(1.0))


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


# --- 33rd / 67th percentile cut points and the tie rule, pinned (PR #863 R2 finding 1) ---
# Independent of `energy_thresholds`: the expected numbers are worked out by hand from numpy's
# default linear interpolation, so changing either cut (33 -> 30/34, 67 -> 66/70) or the tie
# rule (`v >= hi` -> `v > hi`, `v <= lo` -> `v < lo`) fails here.


def test_energy_thresholds_are_the_33rd_and_67th_percentiles_exactly():
    # 0..100 (101 points): rank 0.33 * 100 = 33 and 0.67 * 100 = 67 land exactly on samples.
    assert energy_thresholds([float(v) for v in range(101)]) == (33.0, 67.0)
    # Same values shuffled: order-free.
    vals = [float(v) for v in range(101)]
    random.Random(8633).shuffle(vals)
    assert energy_thresholds(vals) == (33.0, 67.0)
    # 1..100: interpolated cuts 1 + 0.33 * 99 = 33.67 and 1 + 0.67 * 99 = 67.33.
    lo, hi = energy_thresholds([float(v) for v in range(1, 101)])
    assert lo == A(33.67, abs=1e-9)
    assert hi == A(67.33, abs=1e-9)


def test_classify_energy_ties_at_lo_are_low_and_at_hi_are_high(monkeypatch):
    from worker.classifier import energy_classifier

    rms = [float(v) for v in range(101)]  # lo == 33.0, hi == 67.0 exactly (test above)
    monkeypatch.setattr(energy_classifier, "segment_rms", lambda _y, _sr, _segs: list(rms))
    labels = classify_energy(np.zeros(1), 1, [(0.0, 1.0)] * len(rms))
    by_value = dict(zip(rms, labels, strict=True))
    assert by_value[33.0] == "low"  # tie exactly at lo
    assert by_value[67.0] == "high"  # tie exactly at hi
    assert by_value[32.0] == "low" and by_value[34.0] == "mid"
    assert by_value[66.0] == "mid" and by_value[68.0] == "high"
    assert labels == ["low"] * 34 + ["mid"] * 33 + ["high"] * 34


def test_classify_energy_empty_song_is_empty(monkeypatch):
    from worker.classifier import energy_classifier

    monkeypatch.setattr(energy_classifier, "segment_rms", lambda _y, _sr, _segs: [])
    assert classify_energy(np.zeros(1), 1, []) == []
