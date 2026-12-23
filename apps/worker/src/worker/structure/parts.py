"""The song's parts as the player stores them: named, scored and starting on a bar line.

``song_parts`` returns the ``song_parts`` list for the ``extracting`` / ``completed`` job event
(read by apps/web/src/lib/song-parts.ts), or None when the feature is off, the weights are not
in the image, or anything goes wrong. It never raises: a song without part names still plays.

Off unless ``SONG_PARTS=1``.
"""

from __future__ import annotations

import os
import time
from collections.abc import Iterable, Mapping
from dataclasses import replace
from pathlib import Path

import librosa
import numpy as np

from ..logger import log_structured
from . import allin1_model as model
from .stem_check import checked_name, is_silent, part_sound, window_power

WEIGHTS_DIR = Path(__file__).parent / "weights"

# A first or last part shorter than this is the silence around the music, not a part.
MIN_EDGE_PART_SEC = 2.0

# The model's class names -> the names the player knows. Its "start" and "end" classes mark the
# silence around a song, not a part, so they are never chosen.
SHOWN_AS = {
    "intro": "intro",
    "verse": "verse",
    "chorus": "chorus",
    "bridge": "bridge",
    "solo": "solo",
    "inst": "instrumental",
    "break": "breakdown",
    "outro": "outro",
}


def enabled() -> bool:
    return os.environ.get("SONG_PARTS", "").strip() == "1"


def load_folds(weights_dir: Path = WEIGHTS_DIR) -> list[dict[str, np.ndarray]]:
    """Every trained weight set in ``weights_dir`` (one .npz each); empty when there are none."""
    folds = []
    for path in sorted(weights_dir.glob("*.npz")):
        with np.load(path, allow_pickle=False) as npz:
            folds.append({name: npz[name] for name in npz.files})
    return folds


def bar_lines(loops: Iterable[Mapping], bpm: float | None, end_sec: float) -> np.ndarray:
    """Every bar line of the song, from the loops' beat-snapped starts. Empty with no tempo."""
    known = {int(lp["start_bar"]): float(lp["start_sec"]) for lp in loops}
    if not known or not bpm or bpm <= 0:
        return np.array([])
    bar = 240.0 / bpm
    first, last = min(known), max(known)
    before = np.arange(known[first] - bar, 0, -bar)[::-1]
    numbers = sorted(known)
    inside = np.interp(np.arange(first, last + 1), numbers, [known[n] for n in numbers])
    after = np.arange(known[last] + bar, end_sec, bar)
    return np.concatenate([before, inside, after])


def trim_edges(parts: list[model.Part], stems: Mapping[str, np.ndarray]) -> list[model.Part]:
    """The parts without the silence around the music, which joins the part next to it.

    The model calls that silence "end", but sometimes a quiet ending too, so the stems decide.
    """
    power = window_power(stems, model.SAMPLE_RATE)
    own_ends = [part.end_sec for part in parts]  # before any joined silence
    while len(parts) > 1:
        last = parts[-1]
        own_end = own_ends[len(parts) - 1]
        silent = last.label == "end" and is_silent(power, last.start_sec, own_end)
        if not silent and last.end_sec - last.start_sec >= MIN_EDGE_PART_SEC:
            break
        parts = [*parts[:-2], replace(parts[-2], end_sec=last.end_sec)]
    if len(parts) > 1 and parts[0].end_sec < MIN_EDGE_PART_SEC:
        parts = [replace(parts[1], start_sec=parts[0].start_sec), *parts[2:]]
    return parts


def to_payload(parts: list[model.Part], bars: np.ndarray) -> list[dict]:
    """Player parts: each inner boundary moves to its nearest bar line; the ends stay put."""
    if not parts:
        return []
    end = parts[-1].end_sec
    names = [i for i, label in enumerate(model.LABELS) if label in SHOWN_AS]
    out: list[dict] = []
    for part in parts:
        start = part.start_sec
        if out and len(bars):
            start = float(bars[np.abs(bars - start).argmin()])
        start = round(start, 3)
        best = max(names, key=lambda i: part.probs[i])
        entry = {
            "start_sec": start,
            "end_sec": round(end, 3),
            "label": SHOWN_AS[model.LABELS[best]],
            "confidence": round(min(1.0, max(0.0, part.probs[best])), 3),
        }
        if out and start <= out[-1]["start_sec"]:
            # Both start on one bar line: the part before was under half a bar long. Drop it.
            out.pop()
        if start >= end:
            continue
        if out:
            out[-1]["end_sec"] = start
        out.append(entry)
    if len(out) > 1 and out[0]["end_sec"] < MIN_EDGE_PART_SEC:  # the bar line made it this short
        out[1]["start_sec"] = out[0]["start_sec"]
        del out[0]
    if len(out) > 1 and end - out[-1]["start_sec"] < MIN_EDGE_PART_SEC:
        del out[-1]
        out[-1]["end_sec"] = round(end, 3)
    return out


def check_names(payload: list[dict], stems: Mapping[str, np.ndarray]) -> list[dict]:
    """The same parts, each name checked against the stems (see stem_check.py)."""
    power = window_power(stems, model.SAMPLE_RATE)
    out = []
    for part in payload:
        sound = part_sound(power, part["start_sec"], part["end_sec"])
        label, confidence = checked_name(part["label"], part["confidence"], sound)
        out.append({**part, "label": label, "confidence": confidence})
    return out


def _load_stems(stem_paths: Mapping[str, str]) -> dict[str, np.ndarray]:
    wanted = {name for group in model.STEM_GROUPS.values() for name in group}
    return {
        name: librosa.load(path, sr=model.SAMPLE_RATE, mono=True)[0]
        for name, path in stem_paths.items()
        if name in wanted
    }


def song_parts(
    job_id: str, stem_paths: Mapping[str, str], loops: Iterable[Mapping], bpm: float | None
) -> list[dict] | None:
    """The parts of one song, or None (see the module docstring). Never raises."""
    if not enabled():
        return None
    began = time.monotonic()
    try:
        folds = load_folds()
        if not folds:
            log_structured("WARN", "song_parts_no_weights", job_id=job_id)
            return None
        stems = _load_stems(stem_paths)
        found = trim_edges(model.detect_parts(stems, folds), stems)
        payload = to_payload(found, bar_lines(loops, bpm, found[-1].end_sec))
        payload = check_names(payload, stems)
    except Exception as exc:  # noqa: BLE001 — part names are optional; the song must finish
        log_structured("WARN", "song_parts_failed", job_id=job_id, error=str(exc)[:200])
        return None
    log_structured(
        "INFO",
        "song_parts_done",
        job_id=job_id,
        parts=len(payload),
        seconds=round(time.monotonic() - began, 1),
    )
    return payload or None
