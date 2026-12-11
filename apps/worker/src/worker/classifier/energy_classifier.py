"""Per-segment energy classification (T16): low / mid / high by RMS tertiles."""

import numpy as np


def segment_rms(y: np.ndarray, sr: int, segments: list) -> list[float]:
    """RMS of ``y`` over each ``(start_sec, end_sec)`` segment; 0.0 for an empty slice."""
    return [
        (
            float(np.sqrt(np.mean(y[int(s * sr) : int(e * sr)] ** 2)))
            if int(e * sr) > int(s * sr)
            else 0.0
        )
        for s, e in segments
    ]


def energy_thresholds(rms: list[float]) -> tuple[float, float]:
    """The (low, high) cut points: the 33rd and 67th percentiles of the song's segment RMS.

    ONE definition, shared by `classify_energy` (which names the class) and
    `section_labeler.label_sections` (which measures how far past the line a segment is),
    so the confidence is always measured against the line the label was drawn at.
    """
    a = np.array(rms, dtype=float)
    return float(np.percentile(a, 33)), float(np.percentile(a, 67))


def classify_energy(y: np.ndarray, sr: int, segments: list) -> list[str]:
    rms = segment_rms(y, sr, segments)
    if not rms:
        return []
    lo, hi = energy_thresholds(rms)
    return ["low" if v <= lo else "high" if v >= hi else "mid" for v in rms]
