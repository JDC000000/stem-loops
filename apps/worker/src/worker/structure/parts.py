"""The song's parts as the player stores them: named, scored and starting on a bar line.

``song_parts`` returns the ``song_parts`` list for the ``extracting`` / ``completed`` job event
(read by apps/web/src/lib/song-parts.ts), or None when the feature is off, the weights are not
in the image, or anything goes wrong. It never raises: a song without part names still plays.

The first weight set decides the parts and their names. A second one, when there is one in the
image, only checks them: a part it hears differently keeps its name but is scored as a guess.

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
from .stem_check import GUESS_CONFIDENCE, checked_name, part_sound, window_power

WEIGHTS_DIR = Path(__file__).parent / "weights"

# The first weight set to use; any other .npz file next to it gives the second opinion.
FIRST_WEIGHTS = "harmonix-fold4.npz"

# A second opinion counts against a part once it differs for this long, or for half the part.
DISPUTED_SEC = 10.0

# A first part shorter than this is the silence before the music, not a part.
MIN_FIRST_PART_SEC = 2.0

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
    """Every trained weight set in ``weights_dir``, FIRST_WEIGHTS first; empty when there are none."""
    folds = []
    paths = sorted(weights_dir.glob("*.npz"), key=lambda p: (p.name != FIRST_WEIGHTS, p.name))
    for path in paths:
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


def to_payload(parts: list[model.Part], bars: np.ndarray) -> list[dict]:
    """Player parts: each inner boundary moves to its nearest bar line; the ends stay put."""
    if not parts:
        return []
    end = parts[-1].end_sec
    if len(parts) > 1 and parts[0].end_sec < MIN_FIRST_PART_SEC:
        parts = [replace(parts[1], start_sec=parts[0].start_sec), *parts[2:]]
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
            continue  # shorter than half a bar: it belongs to the part before it
        if start >= end:
            continue
        if out:
            out[-1]["end_sec"] = start
        out.append(entry)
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


def second_opinion(payload: list[dict], other: list[dict]) -> list[dict]:
    """``payload``, with every part that ``other`` names differently scored as a guess."""
    out = []
    for part in payload:
        start, end = part["start_sec"], part["end_sec"]
        disputed = sum(
            max(0.0, min(end, o["end_sec"]) - max(start, o["start_sec"]))
            for o in other
            if o["label"] != part["label"]
        )
        if disputed >= min(DISPUTED_SEC, (end - start) / 2):
            part = {**part, "confidence": min(part["confidence"], GUESS_CONFIDENCE)}
        out.append(part)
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
        heard = model.detect_parts(stems, folds[:2])
        bars = bar_lines(loops, bpm, heard[0][-1].end_sec)
        opinions = [check_names(to_payload(found, bars), stems) for found in heard]
        payload = opinions[0]
        if len(opinions) > 1:
            payload = second_opinion(payload, opinions[1])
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
