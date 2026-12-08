"""Section labelling (T16): map segment position + energy → intro/verse/chorus/bridge/outro.

Every loop gets a label — no loop ships without one. Since D16 phase A every label also
gets a confidence in [0, 1], so the web can show a name like "Chorus" only when it is
reliable. The LABELS are exactly what they were before; only the score is new.

HOW EACH CONFIDENCE IS MEASURED (no constant is assigned to any label; every score is a
distance from the line the rule itself drew, so a segment sitting on a rule's boundary
scores 0 and the score grows only with real evidence):

* intro / outro — POSITION certainty. The rule calls a segment an intro when its index is
  in the first EDGE_FRACTION of the song (outro: the last). The score is the share of the
  segment's own duration that lies inside the first (last) EDGE_FRACTION of the song's
  time span. A short segment wholly inside the edge zone scores 1.0; when the song has so
  few segments that "the first one" spans half the song, only a fifth of it is in the
  zone and it scores 0.2; a single segment that is the whole song scores 0.1. This says
  how firmly the segment sits at the edge, NOT that the song has an intro at all.
* chorus — ENERGY margin above the high threshold: (rms - hi) / (hi - lo), clamped to
  [0, 1]. A segment right at the 67th percentile scores 0; one a full mid-band above it
  scores 1.
* verse from low energy — (lo - rms) / (hi - lo), clamped: how clearly below the low line.
* verse from mid energy — distance to the NEARER threshold over half the mid band: 1 at
  the band's centre, 0 at either edge (where it could as well have been the other class).
* bridge — needs two facts (this segment is low AND the previous one is a chorus), so it
  is no surer than the weaker of the two: min(low margin, previous chorus confidence).
* No contrast (hi == lo, e.g. a constant-loudness track): loudness separates nothing, so
  every energy-based label scores 0.

`lo` and `hi` come from `energy_classifier.energy_thresholds`, the same function that
named the energy class, so the margin is measured against the line actually used.
"""

from .energy_classifier import energy_thresholds

# The rule's edge zone: first / last 10% of the song are intro / outro.
EDGE_FRACTION = 0.10


def _clamp01(x: float) -> float:
    return min(1.0, max(0.0, x))


def _share_inside(s: float, e: float, zone_lo: float, zone_hi: float) -> float:
    """Fraction of [s, e) that lies inside [zone_lo, zone_hi]; 0 for an empty segment."""
    dur = e - s
    if dur <= 0:
        return 0.0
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
    band = hi - lo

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
        if band <= 0:
            margin = 0.0
        elif energy == "high":
            margin = _clamp01((v - hi) / band)
        elif energy == "low":
            margin = _clamp01((lo - v) / band)
        else:
            margin = _clamp01(min(v - lo, hi - v) / (band / 2))
        if energy == "high":
            out.append(("chorus", margin))
        elif energy == "low" and out and out[-1][0] == "chorus":
            out.append(("bridge", min(margin, out[-1][1])))
        else:
            out.append(("verse", margin))
    return out
