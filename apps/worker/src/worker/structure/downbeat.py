"""Where beat 1 of the bar is, as the All-In-One model hears it.

``extractor/beat_grid.py`` finds the beats well, but takes the first beat it hears as beat 1.
A song that opens on a pickup note, or on a late first hit, is then counted from the wrong beat
and every loop starts off the bar. The model scores every moment of the song as "beat 1 or not";
folding those scores over our own beats says which of the four is really the first.

The grid only moves when the answer is plain: one beat of the four clearly ahead of the others,
and the same one in the first, middle and last third of the song.
"""

from __future__ import annotations

import numpy as np

from ..extractor.beat_grid import ANCHOR_WRAP_S, BeatGrid

BEATS = 4
# The model's peak may sit this far (in beats) from our beat and still belong to it.
NEAR_BEATS = 0.15
# The winning beat's mean score, and how many times the next best beat's it must be. Set on 12
# real songs (2026-12-23): the songs one beat off lead by 2.9 to 96 times and score 0.15 or
# more; the closest song that must not move leads by 1.5.
MIN_SCORE = 0.1
MIN_LEAD = 2.5
THIRDS = 3
# Fewer bars than this in a third say nothing.
MIN_BARS_PER_THIRD = 4


def beat_scores(grid: BeatGrid, downbeats: np.ndarray, fps: float) -> np.ndarray:
    """Bars x 4: how strongly the model hears a downbeat on each of our beats."""
    end = len(downbeats) / fps
    rows: list[list[float]] = []
    k = 0
    while grid.beat_time(k + BEATS) < end:
        row = []
        for i in range(k, k + BEATS):
            t, gap = grid.beat_time(i), grid.beat_time(i + 1) - grid.beat_time(i)
            lo = max(0, int(round((t - NEAR_BEATS * gap) * fps)))
            hi = int(round((t + NEAR_BEATS * gap) * fps)) + 1
            row.append(float(downbeats[lo:hi].max(initial=0.0)))
        rows.append(row)
        k += BEATS
    return np.array(rows).reshape(-1, BEATS)


def first_beat(scores: np.ndarray) -> int:
    """Which of our four beats is beat 1 (0 = the grid is right, or nobody can tell)."""
    if len(scores) < THIRDS * MIN_BARS_PER_THIRD:
        return 0
    mean = scores.mean(axis=0)
    best = int(mean.argmax())
    second = float(np.delete(mean, best).max())
    if mean[best] < MIN_SCORE or mean[best] < MIN_LEAD * second:
        return 0
    if any(int(third.mean(axis=0).argmax()) != best for third in np.array_split(scores, THIRDS)):
        return 0
    return best


def start_on_beat_one(
    grid: BeatGrid, downbeats: np.ndarray, fps: float, music_start: float = 0.0
) -> tuple[BeatGrid, dict]:
    """The grid with bar 0 on a real beat 1, and what was found, for the log.

    ``moved_beats`` is 0 when the grid is unchanged. Bar 0 moves back when the music already
    plays there, else forward to the first full bar.
    """
    found = {"moved_beats": 0, "scores": []}
    if grid.bpm <= 0 or not np.isfinite(downbeats).all():
        return grid, found
    scores = beat_scores(grid, downbeats, fps)
    if len(scores):
        found["scores"] = [round(float(v), 3) for v in scores.mean(axis=0)]
    move = first_beat(scores)
    if move == 0:
        return grid, found
    earlier = grid.beat_time(move - BEATS)
    if earlier >= max(-ANCHOR_WRAP_S, music_start - grid.period / 2):
        move -= BEATS
    return grid.moved(move), {**found, "moved_beats": move}
