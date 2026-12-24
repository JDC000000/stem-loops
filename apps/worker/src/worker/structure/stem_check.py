"""Check a part's name against what plays in it: who sings, who leads, what drops out.

The model hears the whole mix; the stems say directly whether anyone sings. Two names follow
Jon's definitions (2026-12-22): a solo is led by guitar or piano, and a breakdown is quiet,
usually drums and bass only. (In songs with little singing a lead is just the tune: see
FEW_VOCALS_SHARE.) A name given here is a guess ("Solo?" in the player) until it has
been checked against real songs, so it never scores above ``GUESS_CONFIDENCE``.

Intros and outros are left alone: they are named for where they are, not for what plays.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

import numpy as np

WINDOW_SEC = 0.5
GUESS_CONFIDENCE = 0.5

# A stem is heard in a window when it is within this many dB of its own loud passages, and
# those are themselves within QUIET_STEM_DB of the mix's (separation leaves faint leftovers).
HEARD_DB = 20.0
QUIET_STEM_DB = 25.0

# Someone sings in at most this share of a part with no vocals.
NO_VOCALS_SHARE = 0.15

# A breakdown is drums and bass alone, or quiet and mostly drums and bass. (Verses and choruses
# of the three demo songs are at most 0.59 drums and bass.)
BREAKDOWN_DROP_DB = 3.0
QUIET_RHYTHM_SHARE = 0.8
ONLY_RHYTHM_SHARE = 0.95

# Silence: at most this share of it comes within SILENT_DB of the song's loud passages.
SILENT_DB = 25.0
SILENT_SHARE = 0.2

# A lead: guitar or keys, this much louder than its own usual level, and the loudest pitched stem.
LEAD_RISE_DB = 3.0

# When people sing in less of the song than this, an instrument carries the tune, so a lead alone
# does not make a solo, and in a part nobody sings in the model's own "solo" counts only from
# SURE_SOLO up. (Ten songs, 2026-12-24, measured on the playback stems in a browser, not by
# part_sound: seven instrumental ones 0 to 0.21, three sung ones 0.32 to 0.52.)
FEW_VOCALS_SHARE = 0.25
SURE_SOLO = 0.6

LEADS = ("guitar", "keys")
RHYTHM = ("drums", "bass")
UNCHECKED = frozenset({"intro", "outro"})
WITHOUT_VOCALS = frozenset({"solo", "instrumental", "breakdown"})


@dataclass(frozen=True)
class PartSound:
    """What one part sounds like, measured on the stems."""

    vocals: float  # share of the part in which someone sings
    has_vocals: bool  # whether anyone sings anywhere in the song
    drop_db: float  # how much quieter than the song's median window (positive = quieter)
    rhythm: float  # share of the part's energy in drums and bass
    lead: str | None  # guitar or keys, when it leads the part
    song_vocals: float = 1.0  # share of the whole song in which someone sings


def _db(power: np.ndarray | float) -> np.ndarray:
    return 10 * np.log10(np.maximum(power, 1e-12))


def window_power(stems: Mapping[str, np.ndarray], sample_rate: int) -> dict[str, np.ndarray]:
    """Mean power of every stem in each half second; all the same length."""
    size = int(WINDOW_SEC * sample_rate)
    count = max(1, max(len(y) for y in stems.values()) // size)
    out = {}
    for name, y in stems.items():
        padded = np.zeros(count * size, dtype=np.float32)
        padded[: min(len(y), count * size)] = y[: count * size]
        out[name] = np.mean(padded.reshape(count, size) ** 2, axis=1)
    return out


def _heard(power: np.ndarray, mix: np.ndarray) -> np.ndarray:
    loud = _db(np.percentile(power, 95))
    if loud < _db(np.percentile(mix, 95)) - QUIET_STEM_DB:
        return np.zeros(len(power), dtype=bool)
    return _db(power) >= loud - HEARD_DB


def _span(start_sec: float, end_sec: float, count: int) -> slice:
    first = min(int(round(start_sec / WINDOW_SEC)), count - 1)
    return slice(first, max(first + 1, int(round(end_sec / WINDOW_SEC))))


def is_silent(power: Mapping[str, np.ndarray], start_sec: float, end_sec: float) -> bool:
    """Whether next to nothing plays from ``start_sec`` to ``end_sec``."""
    mix = np.sum(list(power.values()), axis=0)
    heard = _db(mix) >= _db(np.percentile(mix, 95)) - SILENT_DB
    return bool(np.mean(heard[_span(start_sec, end_sec, len(mix))]) <= SILENT_SHARE)


def part_sound(power: Mapping[str, np.ndarray], start_sec: float, end_sec: float) -> PartSound:
    """Measure one part. ``power`` comes from ``window_power`` and holds all six stems."""
    mix = np.sum(list(power.values()), axis=0)
    span = _span(start_sec, end_sec, len(mix))
    sings = _heard(power["vocals"], mix)

    level = {name: float(np.mean(p[span])) for name, p in power.items()}
    total = sum(level.values())
    pitched = {name: v for name, v in level.items() if name not in RHYTHM}
    lead = max(pitched, key=pitched.__getitem__)
    if lead in LEADS:
        heard = _heard(power[lead], mix)
        usual = np.median(power[lead][heard]) if heard.any() else np.inf
        rises = _db(level[lead]) - _db(usual) >= LEAD_RISE_DB
    else:
        rises = False

    return PartSound(
        vocals=float(np.mean(sings[span])),
        has_vocals=bool(sings.any()),
        drop_db=float(_db(np.median(mix)) - _db(total)),
        rhythm=sum(level[name] for name in RHYTHM) / total if total > 0 else 0.0,
        lead=lead if rises else None,
        song_vocals=float(np.mean(sings)),
    )


def checked_name(label: str, confidence: float, sound: PartSound) -> tuple[str, float]:
    """The part's name and score once the stems have been heard."""
    if label in UNCHECKED:
        return label, confidence
    if sound.vocals > NO_VOCALS_SHARE:
        if label in WITHOUT_VOCALS:
            return label, min(confidence, GUESS_CONFIDENCE)
        return label, confidence
    quiet = sound.drop_db >= BREAKDOWN_DROP_DB
    if sound.rhythm >= (QUIET_RHYTHM_SHARE if quiet else ONLY_RHYTHM_SHARE):
        better = "breakdown"
    elif sound.song_vocals < FEW_VOCALS_SHARE and label == "solo" and confidence < SURE_SOLO:
        better = "instrumental"
    elif sound.song_vocals >= FEW_VOCALS_SHARE and sound.lead is not None:
        better = "solo"
    elif label in WITHOUT_VOCALS or not sound.has_vocals:
        return label, confidence
    else:
        better = "instrumental"
    if better == label:
        return label, confidence
    return better, min(confidence, GUESS_CONFIDENCE)
