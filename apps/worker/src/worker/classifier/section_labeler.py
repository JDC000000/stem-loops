"""Section labelling (T16): map segment position + energy → intro/verse/chorus/bridge/outro.

Every loop gets a label — no loop ships without one. Since D16 phase A every label also
gets a confidence in [0, 1], so the web can show a name like "Chorus" only when it is
reliable. The LABELS are exactly what they were before; only the score is new.

HOW EACH CONFIDENCE IS MEASURED (no constant is assigned to any label; every score grows
only with real evidence, position for the edges and loudness contrast for the body):

* intro / outro — POSITION certainty. The rule calls a segment an intro when its index is
  in the first EDGE_FRACTION of the song (outro: the last). The score is the share of the
  segment's own duration that lies inside the first (last) EDGE_FRACTION of the song's
  time span. A short segment wholly inside the edge zone scores 1.0; when the song has so
  few segments that "the first one" spans half the song, only a fifth of it is in the
  zone and it scores 0.2; a single segment that is the whole song scores 0.1. This says
  how firmly the segment sits at the edge, NOT that the song has an intro at all.
* chorus / verse / bridge — LOUDNESS CONTRAST IN dB, not a position inside the song's own
  percentiles (a percentile-relative score is scale-free: a near-flat track would score
  high and a real chorus that sits inside the top cluster would score ~0; PR #863 review).
  With lo / hi the song's 33rd / 67th percentile segment RMS:
    - song-level floor: if hi is less than CONTRAST_FLOOR_DB (2 dB) above lo, loudness
      separates nothing in this song, so EVERY energy-based label scores 0;
    - chorus: dB above the LOW line, ramped: 0 at <= RAMP_START_DB (3 dB), 1 at
      >= RAMP_START_DB + RAMP_SPAN_DB (6 dB): clamp((20*log10(rms/lo) - 3) / 3);
    - verse (low or mid energy): the mirror, dB below the HIGH line:
      clamp((20*log10(hi/rms) - 3) / 3);
    - bridge: needs two facts (this segment is quiet AND the previous one is a chorus),
      so it is no surer than the weaker: min(own verse-style score, previous chorus score).
  Silent segments (rms 0) are floored at a tiny epsilon so the dB is finite; any NaN in
  the song scores 0 (never a value outside [0, 1], which migration 047's CHECK forbids).
  Acceptance (tests/test_section_confidence.py, seeded): >= 95% of "chorus" loops on a
  +-1% flat track score < 0.6, and >= 90% of real choruses (8.5 dB louder) score >= 0.6.

`lo` and `hi` come from `energy_classifier.energy_thresholds`, the same function that
named the energy class.
"""

import math

from .energy_classifier import energy_thresholds

# The rule's edge zone: first / last 10% of the song are intro / outro.
EDGE_FRACTION = 0.10
# Below this p67/p33 contrast the song has no loud/quiet structure to label from.
CONTRAST_FLOOR_DB = 2.0
# Energy confidence ramps from 0 at RAMP_START_DB of separation to 1 at START + SPAN.
RAMP_START_DB = 3.0
RAMP_SPAN_DB = 3.0
_EPS = 1e-12


def _clamp01(x: float) -> float:
    """Clamp to [0, 1]; NaN -> 0.0 so nothing outside the 047 CHECK can be returned."""
    if math.isnan(x):
        return 0.0
    return min(1.0, max(0.0, x))


def _db(a: float, b: float) -> float:
    """20*log10(a/b), each floored at a tiny epsilon (a silent segment stays finite)."""
    return 20.0 * math.log10(max(float(a), _EPS) / max(float(b), _EPS))


def _ramp(db: float) -> float:
    return _clamp01((db - RAMP_START_DB) / RAMP_SPAN_DB)


def _share_inside(s: float, e: float, zone_lo: float, zone_hi: float) -> float:
    """Fraction of [s, e) that lies inside [zone_lo, zone_hi]; 0 for an empty segment."""
    dur = e - s
    if dur <= 0:
        return 0.0
    # Negative when the segment starts after the zone ends (a late intro behind a gap left
    # by extract_loops' phrase-boundary jumps) or ends before it starts (the outro
    # mirror); the clamp keeps that at 0, never a value the 047 CHECK would reject.
    overlap = min(e, zone_hi) - max(s, zone_lo)
    return _clamp01(overlap / dur)


def label_sections(
    segments: list, energy_levels: list[str], rms: list[float]
) -> list[tuple[str, float]]:
    """Return one ``(label, confidence)`` per segment; confidence is in [0, 1].

    ``segments`` are ``(start_sec, end_sec)`` in song order, ``energy_levels`` the
    `classify_energy` class of each, and ``rms`` the `segment_rms` value of each.
    """
    n = len(segments)
    if n == 0:
        return []
    song_start = min(float(s) for s, _ in segments)
    song_end = max(float(e) for _, e in segments)
    edge = EDGE_FRACTION * (song_end - song_start)
    lo, hi = energy_thresholds(rms)
    contrast_db = _db(hi, lo)
    # `not >=` rather than `<` so a NaN contrast also means "no structure".
    has_contrast = not math.isnan(contrast_db) and contrast_db >= CONTRAST_FLOOR_DB

    out: list[tuple[str, float]] = []
    for i, (energy, v) in enumerate(zip(energy_levels[:n], rms[:n], strict=False)):
        s, e = float(segments[i][0]), float(segments[i][1])
        frac = i / max(n - 1, 1)
        if frac < EDGE_FRACTION:
            out.append(("intro", _share_inside(s, e, song_start, song_start + edge)))
            continue
        if frac > 1 - EDGE_FRACTION:
            out.append(("outro", _share_inside(s, e, song_end - edge, song_end)))
            continue
        if energy == "high":
            out.append(("chorus", _ramp(_db(v, lo)) if has_contrast else 0.0))
            continue
        quiet = _ramp(_db(hi, v)) if has_contrast else 0.0
        if energy == "low" and out and out[-1][0] == "chorus":
            out.append(("bridge", min(quiet, out[-1][1])))
        else:
            out.append(("verse", quiet))
    return out
