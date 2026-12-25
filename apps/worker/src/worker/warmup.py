"""Warm-up: run the song analysis once at start-up, so the first song does not pay for it.

librosa's numba functions are compiled the first time they run in a new image, and several heavy
modules load on first use. That made the first song after every release 30 to 40 s slower than the
next one. This thread runs the same analysis on a short made-up clip while the worker waits.

Only pure functions run here: nothing touches the database, storage, a paid provider or the
network (chords only when the provider is our own model). It never delays a song: the consumer
does not wait for it, and between steps it stops for good when a drain starts or a song reaches
its own analysis, which then compiles whatever is left. A failure is one WARN line and the worker
runs as it did before this existed.

``WORKER_WARMUP=0`` switches it off.
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path

import numpy as np
import soundfile as sf

from . import pipeline, tmpdirs
from .chord_source import DEFAULT_CHORDS_PROVIDER, get_chord_source
from .logger import log_structured
from .shutdown import drain

JOB_ID = "warmup"  # in the log lines of the functions it calls
SAMPLE_RATE = 44100  # what a real stem has, so the same resampling runs
BPM = 120
BARS = 12  # 24 s: over the extractor's 8-bar floor
# C, A minor, F, G, one bar each.
CHORDS_HZ = (
    (261.63, 329.63, 392.00),
    (220.00, 261.63, 329.63),
    (174.61, 220.00, 261.63),
    (196.00, 246.94, 293.66),
)


def enabled() -> bool:
    return os.environ.get("WORKER_WARMUP", "").strip() != "0"


def _clip() -> dict[str, np.ndarray]:
    """Six mono parts with a steady beat and a chord per bar. The same samples every time."""
    beat = SAMPLE_RATE * 60 // BPM
    bar = 4 * beat
    noise = np.random.default_rng(0).standard_normal(beat)
    t_beat = np.arange(beat) / SAMPLE_RATE
    t_bar = np.arange(bar) / SAMPLE_RATE

    kick = np.sin(2 * np.pi * 60 * t_beat) * np.exp(-t_beat * 18)
    snare = noise * np.exp(-t_beat * 30)
    # Some snare on every beat, or the tracker hears half the tempo and too few bars.
    drums = np.tile(np.concatenate([kick + snare / 2, snare]), 2 * BARS)

    def played(voices, decay: float) -> np.ndarray:
        """One bar per chord, repeated to the end of the clip."""
        bars = [
            sum(np.sin(2 * np.pi * hz * t_bar) for hz in voices(chord)) * np.exp(-t_bar * decay)
            for chord in CHORDS_HZ
        ]
        return np.concatenate([bars[i % len(bars)] for i in range(BARS)])

    parts = {
        "drums": drums,
        "bass": played(lambda chord: [chord[0] / 4], 1.0),
        "guitar": played(lambda chord: chord, 3.0),
        "keys": played(lambda chord: [2 * hz for hz in chord], 1.0),
        "vocals": played(lambda chord: [chord[2]], 0.5),
        "other": played(lambda chord: [chord[1] / 2], 0.2),
    }
    return {name: (0.2 * y / np.abs(y).max()).astype(np.float32) for name, y in parts.items()}


def _write_clip() -> dict[str, str]:
    folder = tmpdirs.mkdtemp(prefix="sl_warmup_")
    paths = {}
    for name, y in _clip().items():
        paths[name] = os.path.join(folder, f"{name}.wav")
        # 16-bit stereo, as separation returns them.
        sf.write(paths[name], np.column_stack([y, y]), SAMPLE_RATE, subtype="PCM_16")
    return paths


def _steps():
    """The analysis of one song, a step at a time: yields each step's name when it is done.

    Mirrors ``pipeline._run_pipeline`` and ``extract_and_tag``, which cannot be called whole
    because it writes the job's row. tests/test_warmup.py fails when the two drift apart.
    """
    paths = _write_clip()
    yield "clip"

    heard = pipeline.listen_for_parts(JOB_ID, paths)  # None when SONG_PARTS is off
    yield "parts"

    drums, _ = pipeline.librosa.load(paths["drums"], sr=SAMPLE_RATE, mono=True)
    mix = pipeline._key_audio(paths, SAMPLE_RATE)
    music_start = pipeline.detect_music_start(mix, SAMPLE_RATE)
    grid = pipeline.estimate_beat_grid(drums, SAMPLE_RATE, music_start=music_start)
    if heard is not None:
        grid, _ = pipeline.start_on_beat_one(
            grid, heard.downbeats, pipeline.DOWNBEAT_FPS, music_start
        )
    yield "beat"

    tags = pipeline.detect_bpm_and_key(mix, SAMPLE_RATE, grid=grid)
    yield "key"

    stems = {"drums": paths["drums"], **paths}  # the beat reference goes first
    loops = list(pipeline.extract_loops(stems, tags["bpm"], sr=SAMPLE_RATE, grid=grid))
    segments = sorted({(loop["start_sec"], loop["end_sec"]) for loop in loops})
    rms = pipeline.segment_rms(drums, SAMPLE_RATE, segments)
    energies = pipeline.classify_energy(drums, SAMPLE_RATE, segments)
    pipeline.label_sections(segments, energies, rms)
    yield "loops"

    # Never a paid provider: only our own model is free and offline.
    if os.environ.get("CHORDS_PROVIDER", DEFAULT_CHORDS_PROVIDER) == "btc":
        chosen = pipeline._choose_chord_input(paths)
        if chosen:
            get_chord_source("btc").recognize(Path(chosen[1]))
        yield "chords"


def _stop_reason() -> str | None:
    if drain.requested:
        return "drain"
    # Held from a song's analysis to its end: that song now needs the processor more.
    if pipeline._CPU_GATE.locked():
        return "song"
    return None


def run() -> None:
    """Every step in turn, then one log line. Never raises."""
    began = last = time.monotonic()
    seconds: dict[str, float] = {}
    stopped = None
    try:
        with tmpdirs.job_scope():
            for name in _steps():
                now = time.monotonic()
                seconds[name], last = round(now - last, 1), now
                stopped = _stop_reason()
                if stopped:
                    break
    except Exception as exc:  # noqa: BLE001 — the first song is slow again, nothing else
        log_structured("WARN", "warmup_failed", error=str(exc)[:200], done=seconds)
        return
    log_structured(
        "INFO",
        "warmup_done",
        total_s=round(time.monotonic() - began, 1),
        stopped_for=stopped,
        seconds=seconds,
    )


def start_warmup() -> threading.Thread | None:
    """Start the warm-up on its own daemon thread and return at once."""
    if not enabled():
        log_structured("INFO", "warmup_disabled")
        return None
    thread = threading.Thread(target=run, name="warmup", daemon=True)
    thread.start()
    return thread
