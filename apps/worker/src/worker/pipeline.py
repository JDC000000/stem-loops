"""Worker pipeline (T11-T18): download → separate → extract → tag → align →
label → encode → upload.

Structure:
  * The audio CORE (`extract_and_tag` + `record_loops` + `cut_recorded_loops`,
    composed as `process_stems`) is pure/sync and runs against any set of local
    stem WAVs — so it is fixture-testable end-to-end with no YouTube/Replicate.
  * LOOP CUTTING IS ON DEMAND (migration 033). The live pipeline runs
    `extract_and_tag` then `record_loops`, which writes a `loops` row per loop and
    cuts no bytes. `cut_recorded_loops` — seamless join, 24-bit encode, R2 PUT,
    800-point peaks — runs from `loop_cutter`'s claim loop when a `loop_requests`
    row says a user asked. The play-along player is unaffected: it derives its
    section regions from `loops.section_label/start_sec/end_sec`, which
    `record_loops` writes in full.
  * `run_pipeline` is the async orchestrator. download_audio (Cobalt+yt-dlp, gated
    on the S1 bake-off) and Replicate separation (live in P2-12+) PRODUCE the stem
    WAVs, then hand off to the core. Heavy sync work runs in a thread so the
    co-located /health server stays responsive.

Stem-label rule (LOCKED): piano→keys mapping already happens in replicate_client;
everything here uses the contract names.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import os
import resource
import shutil
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from urllib.parse import urljoin, urlsplit

import httpx
import librosa
import numpy as np
import psycopg
import sentry_sdk
from psycopg.types.json import Json

from . import fetch_canary, tmpdirs
from .chord_source import (
    DEFAULT_CHORDS_PROVIDER,
    ChordProviderPaused,
    ChordQuotaExceeded,
    ChordSubmitUnanswered,
    ChordSubmitUncertain,
)
from .classifier.energy_classifier import classify_energy, segment_rms
from .classifier.section_labeler import label_sections
from .cleanup import PURGED_MARKER, RETAINED_UNTIL_SQL
from .downloader import download_audio
from .dsp.seamless import apply as seamless_apply
from .encoder.wav_encoder import encode_24bit, waveform_peaks
from .errors import (
    ExtractionFailedError,
    InternalError,
    LinkUnmeasurableError,
    SeparationFailedError,
    StemLoopsError,
    UploadFailedError,
    UploadInvalidError,
    VideoGoneError,
    YoutubeInputDisabledError,
)
from .extractor import loop_extractor
from .extractor.beat_grid import detect_music_start, estimate_beat_grid
from .extractor.loop_extractor import NoReliableBeatError, extract_loops
from .fetch_alerts import report_proxy_failure
from .job_failure import OUR_FAULT_CODES, JobNoLongerActive, fail_job
from .logger import log_structured
from .media_tool import run_media_tool
from .replicate_client import SeparationTimeout, poll_until_done, submit_or_reattach
from .shutdown import abandoned as _drain_abandoned
from .storage.r2_uploader import (
    delete_objects,
    download_object,
    loop_r2_key,
    stem_download_r2_key,
    stem_play_r2_key,
    upload_input,
    upload_loop,
    upload_loop_to_key,
    upload_play_chords,
    upload_stem,
)
from .structure.allin1_model import FPS as DOWNBEAT_FPS
from .structure.downbeat import start_on_beat_one
from .structure.parts import enabled as song_parts_enabled
from .structure.parts import listen as listen_for_parts
from .structure.parts import song_parts
from .tagger.bpm_key import detect_bpm_and_key
from .tagger.key_from_chords import key_that_fits
from .title_lookup import LOOKUP_WALL_S, lookup_title
from .titles import upload_title

DATABASE_URL = os.environ.get("DATABASE_URL", "")
# Retry-on-deadline attempts for a slow-but-fine separation (QA P1). Each attempt
# re-polls the SAME still-running prediction (re-attach), so this extends the effective
# wait to N x HARD_DEADLINE without a second prediction/charge.
SEPARATION_MAX_ATTEMPTS = int(os.environ.get("SEPARATION_MAX_ATTEMPTS", "3"))


# --- small sync DB helpers (the core is sync; run them in a thread from async) ---
def _db():
    return psycopg.connect(DATABASE_URL)


def _fetch_job(job_id: str):
    with _db() as c:
        return c.execute(
            "SELECT youtube_url, requested_stems, loop_length_bars, input_kind, upload_r2_key, "
            "original_filename FROM jobs WHERE id=%s",
            (job_id,),
        ).fetchone()


# Never write a title onto a row the cleanup has blanked or is about to (review round 2, N-1):
# not an anonymised shell (client_ip_hash = PURGED_MARKER, set by cleanup._anonymise_job) and
# not past retention by the SAME rule the sweep deletes by (cleanup.RETAINED_UNTIL_SQL --
# which also covers account deletion, which sets expires_at = created_at). A reaper re-run of
# a job that outlived its retention therefore cannot bring a purged title back.
_RECORD_TITLE_SQL = (
    "UPDATE jobs SET title=%s WHERE id=%s AND title IS NULL "
    "AND client_ip_hash IS DISTINCT FROM %s "
    f"AND {RETAINED_UNTIL_SQL} > now()"
)


def _record_title(job_id: str, title: str | None) -> None:
    """Write ``jobs.title`` for a NEW song (design v1.4, P5.1). ``title`` is already cleaned
    (``titles.clean_title``). Never overwrites: a reaper re-run of the same job, or a title
    some other flow set, is left alone. Never fails the job either -- a song without a title
    still plays, and the library falls back to the file name or the link (lib/job-label.ts).
    """
    if not title:
        return
    try:
        with _db() as c:
            c.execute(_RECORD_TITLE_SQL, (title, job_id, PURGED_MARKER))
    except Exception as exc:  # noqa: BLE001 - a title is cosmetic; the song must not fail on it
        log_structured("WARN", "title_write_failed", job_id=job_id, error=type(exc).__name__)


def _title_slug(original_filename: str | None, job_id: str) -> str:
    """Filesystem-safe title for loop filenames (QA §4.4: use the song title like the
    ZIP does, not the job UUID). Strips the extension and non-alphanumerics; falls back
    to the job id when there's no title (e.g. the deferred YouTube path)."""
    if not original_filename:
        return job_id
    base = os.path.splitext(original_filename)[0]
    slug = "".join(c if (c.isascii() and c.isalnum()) else "_" for c in base).strip("_")
    while "__" in slug:
        slug = slug.replace("__", "_")
    return slug[:80] or job_id


# QA track B, B-09. Every ffmpeg/ffprobe that opens a file WE DID NOT WRITE (a user upload, a
# yt-dlp download) may only use local files and pipes. Without it, a playlist-shaped upload
# could make ffmpeg fetch URLs or read other local paths; ffmpeg 6.1 refuses the obvious HLS
# trick by extension sniffing, but the worker image's Debian ffmpeg 5.1 was never tested, so
# this is enforced here rather than left to the version. Goes BEFORE `-i` (input option).
FFMPEG_INPUT_GUARD = ("-protocol_whitelist", "file,pipe")
# SF-5 (PR #300 review): `file` alone still lets a playlist-shaped upload make the hls (or
# concat) demuxer READ OTHER LOCAL FILES. Proved with ffmpeg 6.1: `-protocol_whitelist
# file,pipe -f hls` on a playlist naming a local WAV decodes it. So user UPLOADS (and every
# ffprobe) are also restricted to the demuxers of the accepted upload types (lib/upload.ts
# ACCEPTED_TYPES: mp3 wav m4a aac flac ogg oga opus aiff aif mp4 m4v mov webm). hls, concat,
# image2, mpegts etc. are refused before they open anything. The link trim keeps only the
# protocol guard: yt-dlp's output container is not ours to enumerate, and it is not a file
# the user wrote.
FFMPEG_AUDIO_DEMUXERS = "mp3,wav,mov,aac,flac,ogg,aiff,matroska"
FFMPEG_UPLOAD_GUARD = (*FFMPEG_INPUT_GUARD, "-format_whitelist", FFMPEG_AUDIO_DEMUXERS)
# Most tracks one upload may hold. ffmpeg stops opening the file at the next one, so the file ends
# as UPLOAD_INVALID. ffmpeg counts every embedded picture and attachment as a track, so this is well
# above the ~20 (video, spatial audio, timed metadata, one track per microphone) that phone, camera
# and editor files hold. Memory is held by MEDIA_TOOL_MEMORY_MB whatever the count.
UPLOAD_MAX_TRACKS = 128
FFMPEG_RAW_UPLOAD_GUARD = (*FFMPEG_UPLOAD_GUARD, "-max_streams", str(UPLOAD_MAX_TRACKS))
UPLOAD_PROBE_TIMEOUT_SEC = 30.0


def _ffmpeg_bin() -> str:
    """System ffmpeg (present in the worker image) with an imageio-ffmpeg fallback."""
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # noqa: BLE001
        raise InternalError(f"ffmpeg unavailable: {exc}") from exc


# How much of a track (seconds) we separate: the FIRST this-many seconds. ONE knob, read at
# call time so it can be tuned with an env change instead of a deploy.
#
# TRIM, NOT REFUSE (Jon, 2026-11-14): "If a song is more than 5 minutes, it should still be
# converted to a play along, but it just [processes the first] 5 minutes of the song." Until
# then a track over this length failed UPLOAD_TOO_LONG. Now both input paths cut it to its
# first MAX_UPLOAD_DURATION_SEC seconds on bytes we hold, and the job proceeds:
#   * upload: the ffmpeg normalise step decodes with ``-t cap`` (``_prepare_upload_source``);
#   * link:   the staged yt-dlp WAV is cut with ``ffmpeg -t cap`` (``_trim_link_source``);
#   * Cobalt: hands back a URL and no bytes, so it CANNOT be trimmed and is only tried when
#     gate 0c read a length at or under the cap (downloader/__init__.py).
# The trim is recorded on the ``downloading``/``completed`` job event as
# ``{"trimmed": true, "source_sec": X, "used_sec": N}`` and surfaced on the job page.
#
# 300 s (5 min), and deliberately the SAME number as every other ceiling in the product:
# CHORDS_MAX_AUDIO_SEC below, KLANGIO_MAX_AUDIO_SEC in the provider, MAX_TRACK_SEC in the
# web player (apps/web/src/lib/play/types.ts) and the landing copy, which is fed from that
# constant. If one of them moves, move all of them. Why it is 300 and not more:
#   * The PLAYER refuses above MAX_TRACK_SEC (300 s), and only AFTER decoding and downmixing
#     all six stems: 6 x 600 x 48000 x 4 bytes = ~659 MiB of PCM for a 600 s track, which the
#     Gate-0 spike measured at 805 MB RSS and rejected against a ~600 MB bar.
#   * CHORDS cap at CHORDS_MAX_AUDIO_SEC = 300 s; over it the overlay is a `too_long`
#     tombstone. Trimming to the same number means a trimmed track still gets chords.
#   * Replicate separation is billed per GPU-second ($0.0014/s, replicate_client) and the
#     predict time scales with audio length; trimming caps the spend per job.
#
# The web layer probes duration at admission only to TELL the visitor a long track will be
# trimmed; it runs in the browser and is never the limit. THIS is the limit: it runs
# server-side on bytes we hold, before Replicate is ever called, and fails closed.
MAX_UPLOAD_DURATION_SEC_DEFAULT = 300.0
# Wall-clock budget for the ffmpeg normalise step. A pathological/hostile file must not
# hold the worker thread (and its heartbeat-less job) indefinitely.
FFMPEG_DECODE_TIMEOUT_SEC_DEFAULT = 120.0
# ffmpeg's `-t` lands on a sample/frame boundary, and soundfile reports duration as
# frames / rate, so a cut at exactly the cap can read a hair either side of it. Anything
# more than this past the cap means `-t` did not hold, and the job fails closed.
TRIM_TOLERANCE_SEC = 0.05
# #511 R1 N3: how far past the cap a file cut at download (length unknown) may measure and
# still be the cut's own overshoot (container frame rounding, ~ms) rather than an uncut file.
CUT_OVERSHOOT_SEC = 1.0


def _env_positive_float(name: str, default: float) -> float:
    """Positive finite float from the environment; invalid/zero/negative -> ``default``."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        value = 0.0
    if not value > 0 or value == float("inf"):
        log_structured("WARN", "env_float_invalid", name=name, using=default)
        return default
    return value


def _max_upload_duration_sec() -> float:
    return _env_positive_float("MAX_UPLOAD_DURATION_SEC", MAX_UPLOAD_DURATION_SEC_DEFAULT)


def _ffmpeg_decode_timeout_sec() -> float:
    return _env_positive_float("FFMPEG_DECODE_TIMEOUT_SEC", FFMPEG_DECODE_TIMEOUT_SEC_DEFAULT)


# #491: wall-clock bound on the R2 PUT that stages a fetched LINK track for Replicate. boto's
# timeouts are per socket operation, so a trickling PUT had no bound at all. A trimmed WAV is
# at most ~53 MB (300 s stereo 16-bit); 120 s is ~0.45 MB/s, far below a healthy R2. Past it
# the job fails INTERNAL_ERROR (our fault, in OUR_FAULT_CODES: the song is given back) before
# anything is billed. The abandoned PUT thread may still finish later; its object sits under
# the job's own prefix, which the retention sweep deletes.
LINK_R2_STAGE_TIMEOUT_SEC_DEFAULT = 120.0


def _link_r2_stage_timeout_sec() -> float:
    return _env_positive_float("LINK_R2_STAGE_TIMEOUT_SEC", LINK_R2_STAGE_TIMEOUT_SEC_DEFAULT)


async def _stage_link_input(job_id: str, staged: str) -> str:
    """``upload_input`` for a link track, bounded by ``_link_r2_stage_timeout_sec()`` (#491)."""
    limit = _link_r2_stage_timeout_sec()
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(upload_input, job_id, staged), timeout=limit
        )
    except TimeoutError as exc:
        log_structured("WARN", "link_r2_stage_timeout", job_id=job_id, timeout_s=limit)
        raise InternalError(
            f"R2 staging of the link input exceeded {limit:g}s",
            failure_reason="r2_stage_timeout",
        ) from exc


# Total wall-clock budget for downloading ONE stem, across every retry (QA C-06). httpx's
# `timeout` is per network operation, so a CDN trickling a byte at a time never tripped the
# old per-read 180 s and could hold the job (and, inline, the whole queue) for hours. Real
# stems are 40-60 MB; 540 s is ~100 kB/s, far below any healthy CDN. Past it the job fails
# as INTERNAL_ERROR (our fault -> credit returned). The deadline is checked as bytes arrive,
# so a stem's worst case is this plus ONE final read wait (STEM_FETCH_READ_TIMEOUT_SEC):
# 540 + 180 = 720 s, the same per-stem row the web's queued-stall derivation already used
# (apps/web/src/lib/job-poll.ts, pinned by test/job-stall-derivation.test.mjs).
STEM_FETCH_DEADLINE_SEC_DEFAULT = 540.0
STEM_FETCH_READ_TIMEOUT_SEC = 180.0


def _stem_fetch_deadline_sec() -> float:
    return _env_positive_float("STEM_FETCH_DEADLINE_SEC", STEM_FETCH_DEADLINE_SEC_DEFAULT)


# Peak at or below 2 LSB of 16-bit PCM = digital silence (the decode target is pcm_s16le).
SILENCE_PEAK_MAX = 2


def _min_usable_upload_sec() -> float:
    """Shortest input that could EVER pass the extractor's guard: MIN_BARS bars of 4 beats at
    the fastest tempo it accepts. Anything shorter fails EXTRACTION_FAILED after separation."""
    return loop_extractor.MIN_BARS * 4 * 60.0 / loop_extractor.MAX_TRACKER_BPM


def _wav_peak_s16(path: str) -> int:
    """Max |sample| of a pcm_s16le WAV, read in chunks (a 300 s stereo WAV is ~53 MB)."""
    import wave  # noqa: PLC0415

    peak = 0
    with wave.open(path, "rb") as w:
        while True:
            buf = w.readframes(1 << 16)
            if not buf:
                break
            a = np.frombuffer(buf, dtype="<i2")
            if a.size:
                peak = max(peak, int(np.abs(a.astype(np.int32)).max()))
    return peak


def _reject_unusable_upload(job_id: str, wav: str, decoded_sec: float | None) -> None:
    """TRIAGE 4.7: refuse, BEFORE the paid Replicate call, input the extractor can only reject.

    Until this check a 1 s clip, a 5 s clip or minutes of silence were separated (billed GPU
    seconds) and then failed EXTRACTION_FAILED in extract_loops' beat/length guard. Both tests
    here are deterministic consequences of that guard, so nothing it would accept is refused.
    """
    floor = _min_usable_upload_sec()
    if decoded_sec is not None and decoded_sec < floor:
        log_structured(
            "INFO",
            "upload_rejected_unusable",
            job_id=job_id,
            reason="too_short",
            duration_sec=round(decoded_sec, 2),
            min_sec=round(floor, 2),
        )
        raise ExtractionFailedError(
            f"upload is {decoded_sec:.2f}s; under {floor:.2f}s no loop can be cut"
        )
    if _wav_peak_s16(wav) <= SILENCE_PEAK_MAX:
        log_structured("INFO", "upload_rejected_unusable", job_id=job_id, reason="digital_silence")
        raise ExtractionFailedError("upload is digital silence")


def _trim_detail(
    job_id: str, path_kind: str, source_sec: float | None, used_sec: float | None, max_sec: float
) -> dict:
    """The ``job_events.detail`` payload for a trimmed input, logged as it is built.

    ``source_sec`` is ``None`` when the original length could not be read (a header that
    says nothing); ``used_sec`` falls back to the cap when the output could not be measured.
    """
    used = round(used_sec if used_sec is not None else max_sec, 1)
    source = None if source_sec is None else round(source_sec, 1)
    log_structured(
        "INFO",
        "input_trimmed",
        job_id=job_id,
        input_kind=path_kind,
        source_sec=source,
        used_sec=used,
        max_sec=max_sec,
    )
    return {"trimmed": True, "source_sec": source, "used_sec": used}


def _prepare_upload_source(job_id: str, upload_r2_key: str) -> tuple[str, dict | None]:
    """Upload-input path: pull the uploaded file from R2, ffmpeg-normalize ANY
    audio/video container to a 44.1k stereo WAV of AT MOST ``MAX_UPLOAD_DURATION_SEC``
    seconds, re-stage it, and return ``(presigned_url, trim_detail)``.

    A longer file is TRIMMED to its first ``MAX_UPLOAD_DURATION_SEC`` seconds rather than
    refused (Jon, 2026-11-14). The bound is the decode itself (``-t cap``), so a lying or
    missing header cannot expand into a longer WAV; the decoded WAV is then re-measured and
    anything past the cap fails closed. ``trim_detail`` is ``None`` for an untouched track,
    else ``{"trimmed": True, "source_sec": X | None, "used_sec": N}``.
    """
    max_sec = _max_upload_duration_sec()
    tmpdir = tmpdirs.mkdtemp(prefix="sl_upload_")
    raw = os.path.join(tmpdir, "raw_input")
    wav = os.path.join(tmpdir, "input.wav")
    download_object(upload_r2_key, raw)

    declared = _probe_raw_upload_sec(raw)

    try:
        proc = run_media_tool(
            [
                _ffmpeg_bin(),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *FFMPEG_RAW_UPLOAD_GUARD,
                "-i",
                raw,
                "-ac",
                "2",
                "-ar",
                "44100",
                "-c:a",
                "pcm_s16le",
                # The trim: only the first `max_sec` seconds are ever decoded into the WAV.
                "-t",
                f"{max_sec:.3f}",
                wav,
            ],
            timeout_s=_ffmpeg_decode_timeout_sec(),
        )
    except subprocess.TimeoutExpired as exc:
        raise UploadInvalidError(
            f"ffmpeg decode exceeded {_ffmpeg_decode_timeout_sec():g}s timeout"
        ) from exc
    if proc.returncode != 0 or not os.path.exists(wav) or os.path.getsize(wav) == 0:
        # A file that ffmpeg can't decode is a bad/unsupported upload, not our fault.
        raise UploadInvalidError(f"ffmpeg decode failed: {proc.stderr[:200]}")
    decoded = _probe_duration_sec(wav)
    if decoded is not None and decoded <= 0:
        # ffmpeg can end with status 0 after it gave up on the file's index (a refused allocation
        # included) and leave an empty WAV: the file could not be read, it is not a short song.
        raise UploadInvalidError("ffmpeg decoded no audio")
    if decoded is not None and decoded > max_sec + TRIM_TOLERANCE_SEC:
        # `-t` did not hold. Never hand Replicate more than the cap: fail closed.
        raise InternalError(f"decoded upload is {decoded}s, past the {max_sec:g}s trim")
    _reject_unusable_upload(job_id, wav, decoded)

    trim: dict | None = None
    reached_cap = decoded is None or decoded >= max_sec - TRIM_TOLERANCE_SEC
    if declared is not None and declared > max_sec and reached_cap:
        # `reached_cap`: ffprobe ESTIMATES the length of an MP3 or AAC with no length header. A
        # song that decoded to less than the cap was not cut, whatever the estimate said.
        trim = _trim_detail(job_id, "upload", declared, decoded, max_sec)
    elif (
        decoded is not None
        and decoded >= max_sec - TRIM_TOLERANCE_SEC
        and (declared is None or declared < max_sec - TRIM_TOLERANCE_SEC)
    ):
        # The decode ran into the cap but the header did not say the file was that long
        # (missing or lying header): it was trimmed, from a length we cannot state.
        trim = _trim_detail(job_id, "upload", None, decoded, max_sec)
    return upload_input(job_id, wav), trim


def _trim_link_source(
    job_id: str, path: str, source_sec: float | None = None, cut_at_download: bool = False
) -> tuple[str, dict | None]:
    """Cut a fetched LINK track to its first ``MAX_UPLOAD_DURATION_SEC`` seconds, on bytes we
    hold, before it is staged for Replicate. Returns ``(path_to_stage, trim_detail)``.

    * Measured at or under the cap: returned UNTOUCHED (same path, ``None``).
    * Measured over the cap, or not measurable: re-encoded with ``ffmpeg -t cap`` into a new
      WAV, which is then measured. That output is what gets staged.

    FAILS CLOSED. If ffmpeg cannot read the file, or its output cannot be measured, or the
    output is somehow past the cap, this raises ``LinkUnmeasurableError`` and nothing reaches
    Replicate. yt-dlp's output is unbounded, so "could not trim" must never mean "billed for
    any length".

    Deliberately the SAME accessor (``_max_upload_duration_sec()``) and the same measuring
    code (``_probe_duration_sec()``) as the upload path, so a link and an upload cannot end up
    cut to different lengths.

    ``source_sec`` (#491): the declared length of a video yt-dlp already cut AT DOWNLOAD
    (``download_audio``'s ``meta["download_trimmed_from_sec"]``). The file is then measured and
    re-cut exactly as above, but it is reported as trimmed from ``source_sec``: its own length
    no longer says the song was longer.

    ``cut_at_download`` (#511): yt-dlp cut the file at download although its length was
    UNKNOWN (``source_sec`` None). A file that reaches the cap was then (very likely) cut: it is
    reported as trimmed from a length we cannot state. A shorter one was the whole song.
    """
    max_sec = _max_upload_duration_sec()
    measured = _probe_duration_sec(path)
    if measured is not None and measured <= max_sec:
        if source_sec is None:
            if cut_at_download and measured >= max_sec - TRIM_TOLERANCE_SEC:
                return path, _trim_detail(job_id, "youtube", None, measured, max_sec)
            return path, None
        return path, _trim_detail(job_id, "youtube", source_sec, measured, max_sec)

    out = os.path.join(tmpdirs.mkdtemp(prefix="sl_linktrim_"), "trimmed.wav")
    try:
        proc = subprocess.run(
            [
                _ffmpeg_bin(),
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *FFMPEG_INPUT_GUARD,
                "-i",
                path,
                "-vn",
                "-c:a",
                "pcm_s16le",
                "-t",
                f"{max_sec:.3f}",
                out,
            ],
            capture_output=True,
            text=True,
            timeout=_ffmpeg_decode_timeout_sec(),
        )
    except subprocess.TimeoutExpired as exc:
        log_structured("WARN", "link_trim_failed", job_id=job_id, reason="timeout")
        raise LinkUnmeasurableError(
            f"link trim exceeded {_ffmpeg_decode_timeout_sec():g}s timeout"
        ) from exc
    if proc.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) == 0:
        log_structured("WARN", "link_trim_failed", job_id=job_id, reason="ffmpeg")
        raise LinkUnmeasurableError(f"link trim failed: {proc.stderr[:200]}")
    used = _probe_duration_sec(out)
    if used is None or used > max_sec + TRIM_TOLERANCE_SEC:
        log_structured("WARN", "link_trim_failed", job_id=job_id, reason="unmeasurable_output")
        raise LinkUnmeasurableError(
            f"trimmed link measured {used!r}, cannot show it is within {max_sec:g}s"
        )
    if source_sec is None and measured is None and used < max_sec - TRIM_TOLERANCE_SEC:
        # The original could not be measured but turned out shorter than the cap: nothing
        # was cut, so there is nothing to tell the user. Stage the re-encoded (readable) copy.
        return out, None
    reported = measured if source_sec is None else source_sec
    if (
        cut_at_download
        and source_sec is None
        and (measured is None or measured <= max_sec + CUT_OVERSHOOT_SEC)
    ):
        # R1 N3: a small overshoot is the CUT file's own length, never the song's. A file far
        # past the cap was evidently not cut, so its measured length still is the song's.
        reported = None
    return out, _trim_detail(job_id, "youtube", reported, used, max_sec)


def _update_job_tags(job_id: str, tags: dict) -> None:
    with _db() as c:
        c.execute(
            "UPDATE jobs SET bpm=%s, musical_key=%s WHERE id=%s",
            (tags["bpm"], tags["musical_key"], job_id),
        )
        c.commit()


def _insert_loop(row: tuple) -> None:
    with _db() as c:
        c.execute(
            """
            INSERT INTO loops(id, job_id, stem, section_label, energy_class, start_sec, end_sec,
                start_bar, bar_count, bpm, musical_key, r2_key, filename, duration_ms, waveform_peaks,
                section_confidence)
            VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            ON CONFLICT(job_id, r2_key) DO NOTHING
            """,
            row,
        )
        c.commit()


def _mark_loop_cut(loop_id: str, peaks: list[float]) -> None:
    """Close out one loop: its bytes are in R2 at the key the row already names.

    Only the cut-related columns move. `start_sec`, `end_sec` and `section_label`
    are deliberately NOT written here: the play-along player derives its section
    regions from exactly those three columns (apps/web/src/lib/play/sections.ts),
    so a cut must never be able to shift a section boundary under a listener.
    """
    with _db() as c:
        c.execute(
            "UPDATE loops SET waveform_peaks=%s, cut_at=now() WHERE id=%s",
            (Json(peaks), loop_id),
        )
        c.commit()


# ----------------------------- audio core (sync) -----------------------------
def _key_audio(stem_paths: dict, sr: int) -> np.ndarray:
    """Mono sum of EVERY stem the job has: the song as heard, reconstructed from its parts.

    Separation is additive, so the stems sum back to (approximately) the original mix,
    which is the input the key detector was validated on. Deliberately NOT filtered by
    `requested_stems`: which loops a user wants cut says nothing about the song's key.

    One unreadable or empty stem must not fail the job (a non-requested stem was never
    decoded before this function existed): it is skipped with a WARN, as `retain_stems`
    skips it. Only when NO stem is usable does this raise.
    """
    total: np.ndarray | None = None
    for name, path in stem_paths.items():
        if not path or not os.path.exists(path):
            log_structured("WARN", "key_stem_skipped", stem=name, reason="missing")
            continue
        try:
            y, _ = librosa.load(path, sr=sr, mono=True)
        except Exception:  # noqa: BLE001 — a corrupt stem is skipped, not fatal
            log_structured("WARN", "key_stem_skipped", stem=name, reason="unreadable")
            continue
        if y.size == 0:
            log_structured("WARN", "key_stem_skipped", stem=name, reason="empty")
            continue
        if total is None:
            total = y.astype(np.float32, copy=True)
            continue
        if len(y) > len(total):
            total = np.pad(total, (0, len(y) - len(total)))
        total[: len(y)] += y
    if total is None:
        raise ValueError("no usable stem to detect the key from")
    return total


def extract_and_tag(job_id, stem_paths, requested_stems, bars, sr=44100, downbeats=None):
    """Detect bpm (ref stem grid) and key (all stems), extract loops, classify + label sections.

    ``downbeats``: the song-parts model's downbeat score per frame, when it ran. It moves bar 1
    onto the beat the model hears as beat 1, when that is clear (structure/downbeat.py).
    """
    sp = {k: v for k, v in stem_paths.items() if k in (requested_stems or stem_paths)}
    if not sp:
        sp = stem_paths
    # Beat/boundary reference: prefer drums (clearest beat), else bass/other, else first.
    # Reorder so the reference is first — extract_loops also keys off the first stem.
    ref_stem = next((s for s in ("drums", "bass", "other") if s in sp), next(iter(sp)))
    sp = {ref_stem: sp[ref_stem], **{k: v for k, v in sp.items() if k != ref_stem}}
    y_ref, _ = librosa.load(sp[ref_stem], sr=sr, mono=True)
    # The song as heard (all stems summed): the key source, and where the music starts.
    mix = _key_audio(stem_paths, sr)
    # One beat grid (fitted tempo, bar 1 on the first musical downbeat, per-beat times
    # when the tempo drifts — QA-15) drives the reported BPM, the loop length and where
    # loops start, so all three agree. `music_start` lets a drumless intro keep its bars.
    music_start = detect_music_start(mix, sr)
    grid = estimate_beat_grid(y_ref, sr, music_start=music_start)
    if downbeats is not None:
        try:
            grid, found = start_on_beat_one(grid, downbeats, DOWNBEAT_FPS, music_start)
            log_structured("INFO", "bar_one_checked", job_id=job_id, **found)
        except Exception as exc:  # noqa: BLE001 — a correction; the song must finish without it
            log_structured("WARN", "bar_one_failed", job_id=job_id, error=str(exc)[:200])
    # The KEY must come from the song, not the beat reference. The reference is the drums
    # stem whenever drums exist, and a drum stem carries no tonal centre: chroma over it is
    # cymbal/kick noise plus bleed. Prod wrote three wrong keys this way (2026-11-18).
    # BPM is unaffected because, with `grid` passed, detect_bpm_and_key takes it from there.
    tags = detect_bpm_and_key(mix, sr, grid=grid)
    try:
        loops = list(extract_loops(sp, tags["bpm"], sr=sr, loop_length_bars=bars, grid=grid))
    except NoReliableBeatError as exc:
        # B5 (Jon, 2026-11-13): a beatless or rubato track finishes `done` with its stems
        # and chords and 0 loops, instead of failing the whole job. Only the BEAT guard
        # lands here; too-short / no-loop-fits still raise ExtractionFailedError. The
        # tracker's tempo is exactly what the guard just refused to trust, so no BPM is
        # recorded (NULL) rather than a number nothing was cut to.
        log_structured("INFO", "extract_no_reliable_beat", job_id=job_id, detail=str(exc)[:200])
        tags = {**tags, "bpm": None}
        _update_job_tags(job_id, tags)
        return [], tags, {}, {}
    _update_job_tags(job_id, tags)
    segs = sorted({(loop["start_sec"], loop["end_sec"]) for loop in loops})
    rms = segment_rms(y_ref, sr, segs)
    energies = classify_energy(y_ref, sr, segs)
    sections = label_sections(segs, energies, rms)
    seg_label = {seg: lbl for seg, (lbl, _) in zip(segs, sections, strict=False)}
    # D16 phase A: each loop carries its section's confidence (0..1) on its own dict,
    # which record_loops writes to loops.section_confidence (migration 047). On the loop
    # rather than a fifth return value so every caller and test double keeps its shape.
    seg_conf = {seg: conf for seg, (_, conf) in zip(segs, sections, strict=False)}
    for loop in loops:
        loop["section_confidence"] = seg_conf.get((loop["start_sec"], loop["end_sec"]))
    seg_energy = dict(zip(segs, energies, strict=False))
    return loops, tags, seg_label, seg_energy


def _loop_duration_ms(loop: dict, nominal_sec: float, nominal_ms: int) -> int:
    """The loop's real length in ms: ``end_sec - start_sec``, what the cut WAV will hold.

    On a steady grid every loop is exactly ``bars`` nominal bars, and the value stays the
    historical ``int(bars * bar * 1000)`` byte for byte (float subtraction must not turn
    8000 into 7999). On a beat-following grid (QA-15, tempo drift) loops span their bars
    at the local tempo, so the nominal value would disagree with the audio.
    """
    dur = float(loop["end_sec"]) - float(loop["start_sec"])
    if abs(dur - nominal_sec) < 1e-6:
        return nominal_ms
    return int(round(dur * 1000))


def record_loops(job_id, loops, tags, seg_label, seg_energy, bars, title=None) -> int:
    """Describe every loop in the DB WITHOUT cutting a single byte. Returns count.

    This is the eager half of the on-demand split (migration 033). It writes the
    musical description — stem, section, energy, start/end, start bar, bar count,
    BPM, key, filename — and the r2_key the WAV *will* have, with `cut_at` and
    `waveform_peaks` left NULL.

    WHY THIS IS THE RIGHT LINE TO DRAW. `apps/web/src/lib/play/sections.ts`
    derives the play-along player's section-loop regions from these rows, and its
    own row view reads exactly `section_label`, `start_sec` and `end_sec`. Those
    three are all written here. What it never reads — r2_key's object,
    waveform_peaks, duration_ms, signed_url — is what the expensive half produces.
    So the player is served in full by this function alone, and nothing in its
    data path changes: same table, same columns, same query.

    Costs nothing but one INSERT per loop: no seamless join, no PCM_24 write, no
    800-point peaks, no R2 PUT. Measured per loop on the removed work: 27.9 ms of
    CPU, 2,116,844 B of R2 and 16,667 B of jsonb.
    """
    if not loops:
        # B5: a beatless job has no loops and a NULL bpm; the bar arithmetic below
        # divides by bpm, so nothing past here may run for it.
        return 0
    bar = 4 * 60.0 / tags["bpm"]
    nominal_ms = int(bars * bar * 1000)
    # Loops inherit the job-level BPM/key (computed once: BPM from the reference stem,
    # key from all stems summed).
    # Re-detecting per loop is both slow and musically wrong — an isolated drum
    # loop has no key, and every loop from one song shares its key/tempo.
    bpm = tags["bpm"]
    key = tags["musical_key"]
    key_slug = key.replace(" ", "_")
    # Song-title prefix (QA §4.4) so a downloaded/zipped loop reads like its track, not a
    # UUID. Falls back to the job id (e.g. the fixture path / YouTube) when there's no title.
    name_base = title or job_id
    n = 0
    for idx, loop in enumerate(loops):
        seg = (loop["start_sec"], loop["end_sec"])
        section = seg_label.get(seg, "verse")
        energy = seg_energy.get(seg, "mid")
        # The key is a pure function of the row, so it can be named before the
        # bytes exist — and it is the UNIQUE (job_id, r2_key) target the cutter
        # later lands on. `bars` is in it: see r2_uploader.loop_r2_key for the
        # overwrite bug that omitting it caused.
        r2_key = loop_r2_key(job_id, loop["stem"], bars, section, idx)
        fname = f"{name_base}_{loop['stem']}_{bpm}bpm_{key_slug}_{section}_{idx:04d}.wav"
        _insert_loop(
            (
                str(uuid.uuid4()),
                job_id,
                loop["stem"],
                section,
                energy,
                loop["start_sec"],
                loop["end_sec"],
                loop.get("start_bar", int(loop["start_sec"] / bar)),
                bars,
                bpm,
                key,
                r2_key,
                fname,
                _loop_duration_ms(loop, bars * bar, nominal_ms),
                None,  # waveform_peaks — produced by the cut, not by the description
                # D16 phase A (migration 047): NULL when nothing scored the label.
                loop.get("section_confidence"),
            )
        )
        n += 1
    log_structured("INFO", "loops_recorded", job_id=job_id, loops=n, cut=False)
    return n


def cut_recorded_loops(job_id, stem_paths, sr=44100) -> int:
    """Cut every UNCUT loop row of a job out of the full-length stem WAVs.

    The expensive half, run only when someone asks (`loop_requests`). For each
    row with `cut_at IS NULL`: slice [start_sec, end_sec) out of that stem's
    full-length WAV, seamless-join the seam, 24-bit encode, PUT to the row's own
    `r2_key`, then stamp `waveform_peaks` + `cut_at`.

    THERE IS ONLY ONE CUTTING IMPLEMENTATION, AND THIS IS IT. The eager
    composition (`process_stems`, used by the fixture CI job) and the on-demand
    claim loop (`loop_cutter`) both call this function with a stem->WAV-path
    dict, so the two cannot drift apart. The sample arithmetic is copied from
    `extract_loops` on purpose — `int(round(start_sec * sr))` and a
    `round(loop_dur * sr)`-sample window — so a row cut here is byte-identical to
    what the eager cut used to produce. `tests/test_loop_cutter.py` pins that.

    Returns the number of loops cut.
    """
    rows = _fetch_uncut_loops(job_id)
    if not rows:
        return 0
    tmpdir = tmpdirs.mkdtemp(prefix="sl_loopcut_")
    # One librosa decode per stem, reused by every row of that stem. Decoding
    # per row would re-read a 300 s WAV up to ten times.
    cache: dict[str, np.ndarray] = {}

    def _stem_audio(stem: str):
        if stem not in cache:
            path = stem_paths.get(stem)
            if not path or not os.path.exists(path):
                return None
            y, _ = librosa.load(path, sr=sr, mono=False)
            if y.ndim == 1:
                y = y[np.newaxis, :]
            cache[stem] = y
        return cache[stem]

    def _one(row) -> int:
        loop_id, stem, start_sec, end_sec, r2_key = row
        y = _stem_audio(stem)
        if y is None:
            log_structured("WARN", "loop_cut_skipped_no_stem", job_id=job_id, stem=stem)
            return 0
        s = int(round(float(start_sec) * sr))
        n_samp = int(round((float(end_sec) - float(start_sec)) * sr))
        chunk = y[:, s : s + n_samp]
        if chunk.shape[1] < int(n_samp * 0.9):
            log_structured("WARN", "loop_cut_skipped_short", job_id=job_id, stem=stem)
            return 0
        audio = seamless_apply(chunk, sr)
        out_path = os.path.join(tmpdir, f"{loop_id}.wav")
        encode_24bit(audio, sr, out_path)
        peaks = waveform_peaks(audio)
        # The row already names its key; uploading to it makes the row true. A
        # re-run of a failed request overwrites in place rather than duplicating.
        upload_loop_to_key(str(r2_key), out_path)
        _mark_loop_cut(loop_id, peaks)
        return 1

    # Parallelize the network-bound upload work — the dominant cost at scale.
    # Configurable so a small (2-core) Fly VM can cap concurrency: 8 CPU-bound encode
    # threads there give no throughput gain (GIL) and multiply peak memory (a live
    # encode buffer per thread), which contributed to OOM on full-length tracks.
    # Default 8 keeps the pre-033 behaviour unchanged.
    workers = int(os.environ.get("LOOP_ENCODE_WORKERS", "8"))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        cut = sum(ex.map(_one, rows))
    log_structured("INFO", "loops_cut", job_id=job_id, loops=cut, requested=len(rows))
    return cut


def _fetch_uncut_loops(job_id: str) -> list[tuple]:
    """(id, stem, start_sec, end_sec, r2_key) for every row of a job not yet cut."""
    with _db() as c:
        return c.execute(
            "SELECT id, stem, start_sec, end_sec, r2_key FROM loops "
            "WHERE job_id=%s AND cut_at IS NULL ORDER BY stem, start_sec",
            (job_id,),
        ).fetchall()


# The canonical htdemucs_6s stem set. ALL SIX are retained for the mixer,
# independently of `requested_stems`, which only governs which loops get cut.
ALL_STEMS = ("vocals", "drums", "bass", "other", "guitar", "keys")

# Opus bitrate for the playback artifact. TSD 12.2 requires Opus and 3.1 assumes
# "4-5 MB per stem": 128 kbps x 300 s = 4.8 MB, so 128k lands on that figure for a
# 5-minute track. 48 kHz because the browser AudioContext runs at 48 kHz and a
# resample on decode is wasted work on a phone.
STEM_OPUS_BITRATE = os.environ.get("STEM_OPUS_BITRATE", "128k")
STEM_OPUS_RATE = "48000"


def _encode_stem_opus(src_wav: str, out_dir: str, stem: str, job_id: str = "") -> str | None:
    """Encode one stem WAV to Opus for playback. None on any failure.

    Diagnosability is the point of the error handling here, not tidiness. The first
    version logged ``str(exc)[:200]``, which for a CalledProcessError is the COMMAND
    LINE — truncated before the exit status — and threw ffmpeg's stderr away. A
    reviewer showed that a total encode failure then looked identical to "this job
    predates V3-J2": no job id, no reason, no Sentry event. So this logs the exit
    code and the tail of ffmpeg's stderr, which is where "Unknown encoder 'libopus'"
    appears, and carries the job id.
    """
    out = os.path.join(out_dir, f"{stem}.opus")
    try:
        # _ffmpeg_bin() raises InternalError when no ffmpeg exists anywhere, and it
        # belongs INSIDE the try: outside it, that exception escaped retain_stems and
        # failed a job whose loops had already uploaded — the exact opposite of this
        # function's documented posture.
        cmd = [
            _ffmpeg_bin(),
            "-nostdin",
            "-y",
            # Suppress the banner and the per-frame progress spam. NOT cosmetic
            # here: stderr is captured and its TAIL is what gets logged on failure,
            # so ~40 lines of banner compete for the 500-char budget that has to
            # carry the actual reason ("Unknown encoder 'libopus'"). `error` keeps
            # every error-level line, which is exactly what the diagnostic wants.
            "-loglevel",
            "error",
            "-i",
            src_wav,
            "-c:a",
            "libopus",
            "-b:a",
            STEM_OPUS_BITRATE,
            "-ar",
            STEM_OPUS_RATE,
            "-vn",
            out,
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=300, check=False)
        if proc.returncode != 0:
            stderr = (proc.stderr or b"").decode("utf-8", "replace").strip()
            log_structured(
                "ERROR",
                "stem_opus_encode_failed",
                job_id=job_id,
                stem=stem,
                returncode=proc.returncode,
                # the TAIL, not the head: ffmpeg's banner is at the top and the
                # actual reason is on the last line.
                stderr_tail=stderr[-500:],
            )
            return None
        if not os.path.exists(out) or os.path.getsize(out) == 0:
            log_structured(
                "ERROR", "stem_opus_encode_empty", job_id=job_id, stem=stem, returncode=0
            )
            return None
        return out
    except Exception as exc:  # noqa: BLE001 — caller degrades this stem, not the job
        log_structured(
            "ERROR",
            "stem_opus_encode_error",
            job_id=job_id,
            stem=stem,
            error_type=type(exc).__name__,
            error=str(exc)[:300],
        )
        return None


# V3-J2 — retain the full-length stems.
#
# htdemucs_6s produces six full-length stems, `extract_and_tag` cuts bar-length
# loops out of them, and `job_scope()` then rmtree's the scratch dir: the stems
# themselves were never persisted. The play-along mixer needs per-stem faders over
# the whole song, which loops cannot provide.
#
# TWO artifacts per stem, per TSD 12.2:
#   * Opus, for playback. The engine streams these; WAV at 40-60 MB/stem would be
#     240-360 MB per song into the browser, ~12x the measured Variant D budget.
#   * WAV, for download. Opus is the right streaming codec and the wrong hand-off
#     to a DAW.
#
# Failure posture: per-stem try/except, because failing the job would discard a
# completed separation and the loops that already uploaded. But "degrade" must not
# mean "degrade silently" — a reviewer demonstrated that a TOTAL encode failure was
# indistinguishable from a pre-V3-J2 job, so a short playback set now emits an ERROR
# log AND a Sentry event, and the route reports a state rather than just a count.
#
# SEVERAL STEMS AT ONCE. One stem at a time took 37-39 s in production, and most of that is
# the Opus encode (5.5 s of one CPU per 5-minute stem on a dev box), not the network. So up to
# STEM_FILES_AT_ONCE stems are in hand together, each one encoding OR sending one file, and
# at most STEM_ENCODES_AT_ONCE of them encode: the machine has 2 vCPUs (fly.toml [[vm]]).
# STEM_FILES_AT_ONCE=1 is the old one-after-another behaviour.
STEM_FILES_AT_ONCE_DEFAULT = 3
STEM_ENCODES_AT_ONCE = 2


def _stem_files_at_once() -> int:
    raw = os.environ.get("STEM_FILES_AT_ONCE", "").strip()
    try:
        # 0 or less can only mean "switch it off", which is 1.
        return max(1, int(raw)) if raw else STEM_FILES_AT_ONCE_DEFAULT
    except ValueError:
        log_structured("WARN", "env_int_invalid", name="STEM_FILES_AT_ONCE")
        return STEM_FILES_AT_ONCE_DEFAULT


# SONG_OVERLAP: set when the run that started an early upload (_EarlyUpload) no longer wants it.
# A ContextVar, like tmpdirs' scope, so it follows asyncio.to_thread into the upload thread.
_upload_stop: contextvars.ContextVar[threading.Event | None] = contextvars.ContextVar(
    "stem_upload_stop", default=None
)
# PLAY_SOONER: set for an early upload that must put the six play files first, and called once
# when the last of them is up. Same mechanism, so ``retain_stems`` keeps its two arguments.
_upload_all_played: contextvars.ContextVar[Callable[[], None] | None] = contextvars.ContextVar(
    "stem_upload_all_played", default=None
)


def _retain_file(job_id: str, stem: str, path: str, kind: str, took: dict) -> bool:
    """Upload one stem file. False (logged) on any failure: it costs this file, not the job."""
    t0 = time.monotonic()
    try:
        upload_stem(job_id, stem, path, kind)
        return True
    except Exception as exc:  # noqa: BLE001
        log_structured(
            "ERROR",
            "stem_retain_failed",
            job_id=job_id,
            stem=stem,
            kind=kind,
            error_type=type(exc).__name__,
            error=str(exc)[:300],
        )
        return False
    finally:
        took[kind] = time.monotonic() - t0


def retain_stems(job_id, stem_paths) -> dict:
    """Upload Opus (playback) + WAV (download) per stem. Returns a per-kind report."""
    enc_dir = tmpdirs.mkdtemp(prefix="sl_stemopus_")
    at_once = _stem_files_at_once()
    encode_slots = threading.Semaphore(STEM_ENCODES_AT_ONCE)
    started = time.monotonic()
    stop = _upload_stop.get()  # read here: the threads below do not inherit the context
    all_played = _upload_all_played.get()  # None: each stem's two files go up together

    def _stopped() -> bool:
        return stop is not None and stop.is_set()

    def _one(item) -> tuple[str, bool, bool, dict]:
        name, path = item
        took: dict[str, float] = {}
        with encode_slots:
            # QA-63: this runs in a worker thread, which a drain cannot cancel. Once the drain
            # budget is spent the job has been put back in the queue and its scratch dirs are
            # being deleted under us, so every remaining stem would "go missing" and be reported
            # to Sentry as a retention defect. Stop instead; the rerun uploads all six again.
            # Asked AFTER the wait for a slot, because the budget can run out during it.
            if _drain_abandoned() or _stopped():
                return name, False, False, took
            if name not in ALL_STEMS or not path or not os.path.exists(path):
                return name, False, False, took
            t0 = time.monotonic()
            opus = _encode_stem_opus(path, enc_dir, name, job_id=job_id)
            took["encode"] = time.monotonic() - t0
        # The user of a song that failed is waiting for the files in hand: start no other one.
        played = bool(opus) and not _stopped() and _retain_file(job_id, name, opus, "play", took)
        kept = all_played is None and _keep(name, path, took)
        return name, played, kept, took

    def _keep(name: str, path: str, took: dict) -> bool:
        return not _stopped() and _retain_file(job_id, name, path, "download", took)

    def _keep_later(row) -> tuple[str, bool, bool, dict]:
        name, played, _, took = row
        path = stem_paths[name]
        # The same questions as ``_one`` asks, for a file it has not sent.
        if _drain_abandoned() or name not in ALL_STEMS or not path or not os.path.exists(path):
            return name, played, False, took
        return name, played, _keep(name, path, took), took

    # Leaving the block waits for every thread, also when one raises (the stems still queued
    # when map reaches that error are cancelled): nothing is still uploading when the caller
    # fails the job and deletes what the report names.
    with ThreadPoolExecutor(max_workers=at_once) as ex:
        done = list(ex.map(_one, sorted(stem_paths.items())))
        if all_played is not None:
            if {name for name, play, _, _ in done if play} == set(ALL_STEMS):
                all_played()
            done = list(ex.map(_keep_later, done))
    played = [name for name, play, _, _ in done if play]
    downloadable = [name for name, _, download, _ in done if download]
    report = {
        "play": played,
        "download": downloadable,
        "expected": list(ALL_STEMS),
        "complete": len(played) == len(ALL_STEMS),
    }
    if _drain_abandoned():  # QA-63: stems were skipped, or their files removed, by the drain
        log_structured("WARN", "stems_retain_abandoned_for_drain", job_id=job_id)
        return {**report, "complete": False, "abandoned": True}
    if _stopped():  # the song failed or was cancelled: files are missing on purpose
        log_structured("INFO", "stems_retain_stopped", job_id=job_id)
        return {**report, "complete": False, "stopped": True}
    # Seconds summed over the files of each kind, so with several at once they add up to more
    # than wall_s. This is the line to compare before and after a change of STEM_FILES_AT_ONCE.
    log_structured(
        "INFO",
        "stems_retain_timing",
        job_id=job_id,
        at_once=at_once,
        wall_s=round(time.monotonic() - started, 2),
        **{
            f"{kind}_s": round(sum(took.get(kind, 0.0) for *_, took in done), 2)
            for kind in ("encode", "play", "download")
        },
    )
    log_structured("INFO", "stems_retained", job_id=job_id, **report)
    # A short playback set means the mixer cannot present this song properly. Make it
    # visible where someone actually looks, not only in a log line nobody greps.
    # The WAV count distinguishes the two causes: six WAVs with zero Opus is an
    # ENCODER problem (libopus missing, ffmpeg broken); zero of both is an upload or
    # R2 problem.
    if len(played) != len(ALL_STEMS):
        # A reviewer caught this labelling a PARTIAL encoder failure (say 3 playable,
        # 6 downloadable) as "upload_or_r2". The distinguishing fact is not "zero
        # playable" — it is that FEWER stems encoded than uploaded, which can only be
        # the encoder. Only when nothing uploaded either is it an upload/R2 problem.
        cause = "encoder" if len(downloadable) > len(played) else "upload_or_r2"
        log_structured(
            "ERROR",
            "stems_retained_incomplete",
            job_id=job_id,
            playable=len(played),
            downloadable=len(downloadable),
            expected=len(ALL_STEMS),
            likely_cause=cause,
        )
        # Bare capture_message with the facts in the string, matching how the rest of
        # this module reports to Sentry. Wrapped because a Sentry outage must not take
        # a job down over an optional artifact.
        with contextlib.suppress(Exception):  # telemetry is never load-bearing
            sentry_sdk.capture_message(
                f"V3-J2 stem retention incomplete: {len(played)}/{len(ALL_STEMS)} "
                f"playable, {len(downloadable)}/{len(ALL_STEMS)} downloadable, "
                f"likely_cause={cause}, job_id={job_id}",
                level="error",
            )
    return report


def process_stems(job_id, stem_paths, requested_stems, bars, sr=44100) -> int:
    """Extract + tag + RECORD + CUT, all in one pass. Returns loops cut.

    NOT what the live pipeline does any more — `_run_pipeline` stops after
    `record_loops` and the cut waits for a `loop_requests` row (migration 033).
    This composition is kept because it is the fixture / Gate-2 end-to-end path
    (`tests/test_pipeline_fixtures.py`): it exercises extract → record → cut →
    R2 → DB against a real Postgres and MinIO in one call, which is still the
    only test that proves the whole audio core agrees with itself.
    """
    loops, tags, seg_label, seg_energy = extract_and_tag(
        job_id, stem_paths, requested_stems, bars, sr
    )
    record_loops(job_id, loops, tags, seg_label, seg_energy, bars)
    return cut_recorded_loops(job_id, stem_paths, sr)


# --------------------------- Y1.1: chord recognition ----------------------------
# Real stem set emitted by htdemucs_6s (see replicate_client.STEM_RENAME: piano -> keys):
#   vocals, drums, bass, other, guitar, keys.
# There is NO 'instrumental' stem. In a 6-stem split, 'other' is the residue left AFTER
# guitar and keys were extracted, so it is the harmonically thinnest non-vocal stem.
# Real songs spread harmony across instruments, so by default we sum the harmonic stems
# into one temporary file ("harmonic_mix") and hand that to the provider.
HARMONIC_MIX = "harmonic_mix"
# Stems that carry harmony, in single-stem fallback order (harmony-richest first). 'other'
# is LAST on purpose: under a 6-stem split it is the leftover residue.
_HARMONIC_STEMS = ("keys", "guitar", "other")
# Added to the mix (never used alone): bass supplies chord roots/inversions.
_MIX_EXTRA_STEMS = ("bass",)
# Legacy / alias values of CHORDS_STEM that mean "the harmonic mix". 'instrumental' was a
# 4-stem-era assumption; existing deployments still set CHORDS_STEM=instrumental. Any other
# unknown value (including 'vocals' / 'drums') also resolves to the mix: those two are never
# selectable because only _HARMONIC_STEMS are ever candidates.
CHORDS_DEFAULT_STEM = os.environ.get("CHORDS_STEM", HARMONIC_MIX)


def _mix_stems_to_wav(stem_paths: list[str]) -> str | None:
    """Sum stems into one 44.1k stereo WAV in a job-scoped tmpdir. None on any failure."""
    try:
        out = os.path.join(tmpdirs.mkdtemp(prefix="sl_chordmix_"), "harmonic_mix.wav")
        cmd = [_ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-y"]
        for p in stem_paths:
            cmd += ["-i", p]
        cmd += [
            "-filter_complex",
            f"amix=inputs={len(stem_paths)}:normalize=0:duration=longest,alimiter=limit=0.95",
            "-ac",
            "2",
            "-ar",
            "44100",
            "-c:a",
            "pcm_s16le",
            out,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if proc.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) == 0:
            log_structured("WARN", "chords_mix_failed", error=proc.stderr[:200])
            return None
        return out
    except Exception as exc:  # noqa: BLE001 — caller falls back to a single stem
        log_structured("WARN", "chords_mix_failed", error=str(exc)[:200])
        return None


def _choose_chord_input(stem_paths: dict, preferred: str = HARMONIC_MIX) -> tuple[str, str] | None:
    """Pick the audio handed to the (billable) chord provider, or ``None`` to skip.

    Returns ``(label, local_path)``. ``label`` is ``'harmonic_mix'`` for a synthesised mix or
    the stem name (``keys`` / ``guitar`` / ``other``) for an explicitly requested single stem.

    * ``preferred`` is a real harmonic stem name (keys/guitar/other) and present -> that stem.
      This is an explicit operator override (``CHORDS_STEM``), honoured as asked.
    * Otherwise (``harmonic_mix``, legacy ``instrumental``, anything unknown) -> mix the
      harmonic stems (keys + guitar + other, plus bass for roots) but ONLY when 2+ harmonic
      stems exist. In a 6-stem split ``other`` is the residue left after guitar and keys were
      extracted, so ``other`` alone (what survives when a user deselects guitar/keys and the
      stems were never fetched) is plausible-looking but wrong, and Klangio would bill for it.
      With fewer than two harmonic stems we return ``None``: skip WITHOUT spending.
    * If the mix itself fails there is deliberately NO single-stem fallback: the old
      keys -> guitar -> other fallback sent a possibly near-silent ``keys`` stem to a paid API.
    * ``vocals`` / ``drums`` are never selected, even if requested. Bass alone is not usable
      harmony.
    """
    harmonic = [n for n in _HARMONIC_STEMS if stem_paths.get(n)]
    if preferred in _HARMONIC_STEMS and stem_paths.get(preferred):
        return preferred, stem_paths[preferred]
    if len(harmonic) < 2:
        return None
    names = harmonic + [n for n in _MIX_EXTRA_STEMS if stem_paths.get(n)]
    mixed = _mix_stems_to_wav([stem_paths[n] for n in names])
    if mixed:
        return HARMONIC_MIX, mixed
    return None


def _existing_play_chords(job_id: str) -> bool:
    """See ``_stored_chord_segments``: any list there, an empty one too, is a finished result."""
    return _stored_chord_segments(job_id) is not None


def _stored_chord_segments(job_id: str) -> list | None:
    """The ``segments`` list of ``jobs/<job_id>/play.chords.json`` in R2; None without a VALID one.

    Makes chord recognition idempotent per job: a reaper requeue (OOM in extract/upload)
    re-runs the whole pipeline, and Klangio has no idempotency key, so without this every
    rerun is another billed request. ``put_object`` is atomic on R2, so a half-written
    object cannot occur; but a zero-byte / non-JSON / segment-less object must not
    permanently suppress chords, so a bare existence (HEAD) check is NOT enough. We GET the
    (small) object and require a JSON object with a ``segments`` LIST. An empty list is a
    valid, complete result: a silent or atonal track legitimately yields ``[]``, and the
    request for it was already paid for, so it must suppress reruns. A tombstone
    (``{"status": "unavailable", ...}``) has no ``segments`` and still counts as absent.
    Anything else is treated as absent and regenerated (overwrites in place; bounded by the
    reaper's attempt cap; a recorded Klangio job id makes the regeneration free). A missing key is the normal first-run case. Any other R2 error fails
    OPEN (returns None, logged): a transient R2 blip then costs at most one request,
    whereas failing closed would silently drop chords.
    """
    import json as _json  # noqa: PLC0415

    from .storage import r2_uploader  # noqa: PLC0415

    key = f"jobs/{job_id}/play.chords.json"
    try:
        obj = r2_uploader._r2().get_object(Bucket=os.environ["R2_BUCKET_NAME"], Key=key)
        raw = obj["Body"].read()
    except Exception as exc:  # noqa: BLE001
        code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
        if code not in ("NoSuchKey", "404", "NotFound"):
            log_structured("WARN", "chords_reuse_check_failed", job_id=job_id, error=str(exc)[:200])
        return None
    try:
        payload = _json.loads(raw)
        segments = payload.get("segments") if isinstance(payload, dict) else None
    except (ValueError, TypeError):
        segments = None
    if not isinstance(segments, list):
        log_structured(
            "WARN",
            "chords_existing_artifact_invalid",
            job_id=job_id,
            r2_key=key,
            bytes=len(raw) if isinstance(raw, (bytes, bytearray)) else -1,
        )
        return None
    return segments


def _fit_key_to_chords(job_id: str, tags: dict, chords_outcome: object) -> dict:
    """``tags`` with the key put right when this song's chords contradict it
    (tagger/key_from_chords.py), and the job row with it. Read back from storage, so a rerun
    that kept the chords of the first run gets the same key. Best-effort: never fails the job."""
    try:
        if not isinstance(chords_outcome, dict) or chords_outcome.get("chords") != CHORDS_OK:
            return tags
        key = key_that_fits(tags["musical_key"], _stored_chord_segments(job_id))
        if key is None:
            return tags
        fixed = {**tags, "musical_key": key}
        _update_job_tags(job_id, fixed)
        log_structured("INFO", "key_fit_to_chords", job_id=job_id, was=tags["musical_key"], now=key)
        return fixed
    except Exception as exc:  # noqa: BLE001 - a wrong key is cosmetic, a failed song is not
        log_structured("WARN", "key_fit_failed", job_id=job_id, error_type=type(exc).__name__)
        return tags


CHORDS_MAX_AUDIO_SEC_DEFAULT = 300.0


def _chords_max_audio_sec() -> float:
    """Longest track (seconds) we will send to the chord provider. Read at call time.

    Mirrors Klangio's 300 s limit on every tier below Enterprise (see
    ``KLANGIO_MAX_AUDIO_SEC``, which the provider still enforces independently). Invalid or
    non-positive values fall back to the default rather than silently disabling the guard.
    """
    raw = os.environ.get("CHORDS_MAX_AUDIO_SEC", "").strip()
    if not raw:
        return CHORDS_MAX_AUDIO_SEC_DEFAULT
    try:
        value = float(raw)
    except ValueError:
        value = 0.0
    if not value > 0 or value == float("inf"):
        log_structured("WARN", "chords_max_audio_sec_invalid", using=CHORDS_MAX_AUDIO_SEC_DEFAULT)
        return CHORDS_MAX_AUDIO_SEC_DEFAULT
    return value


def _probe_duration_sec(path: str) -> float | None:
    """Local duration probe (soundfile, then ffprobe). None if it cannot be measured. Not for a
    raw upload: see ``_probe_raw_upload_sec``."""
    try:
        import soundfile as sf  # noqa: PLC0415 — heavy native dep, keep import lazy

        return float(sf.info(path).duration)
    except Exception:  # noqa: BLE001 — fall through to ffprobe
        pass
    try:
        exe = shutil.which("ffprobe")
        if not exe:
            return None
        proc = subprocess.run(
            [exe, "-v", "error", *FFMPEG_UPLOAD_GUARD, "-show_entries", "format=duration"]
            + ["-of", "csv=p=0", path],
            capture_output=True,
            text=True,
            timeout=30,
        )
        return float(proc.stdout.strip()) if proc.returncode == 0 else None
    except Exception:  # noqa: BLE001
        return None


def _probe_raw_upload_sec(path: str) -> float | None:
    """The length a RAW upload declares, or None. ffprobe only, under the media-tool limits: the
    raw file is never opened by a library inside this process (``_probe_duration_sec`` reads it
    with libsndfile first, so it is only for files our own ffmpeg wrote). None is not a refusal:
    the decode that follows runs under the same limits and decides."""
    exe = shutil.which("ffprobe")
    if not exe:
        return None
    try:
        proc = run_media_tool(
            [exe, "-v", "error", *FFMPEG_RAW_UPLOAD_GUARD, "-show_entries", "format=duration"]
            + ["-of", "csv=p=0", path],
            timeout_s=UPLOAD_PROBE_TIMEOUT_SEC,
        )
        value = float(proc.stdout.strip()) if proc.returncode == 0 else 0.0
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    return value if 0 < value < float("inf") else None


def _write_chords_tombstone(job_id: str, reason: str, **detail) -> None:
    """Record WHY a job has no chords at ``jobs/<job_id>/play.chords.json``.

    Shape ``{"status": "unavailable", "reason": <reason>}`` is what the web loader
    (``play-chords-loader.ts``) already understands. It has no ``segments``, so
    ``_existing_play_chords`` treats it as absent and a reaper rerun still retries. Never
    raises: this is a best-effort UX hint on an optional feature.
    """
    import json as _json  # noqa: PLC0415

    try:
        upload_play_chords(
            job_id, _json.dumps({"status": "unavailable", "reason": reason, **detail}).encode()
        )
    except Exception as exc:  # noqa: BLE001
        log_structured(
            "WARN", "chords_tombstone_failed", job_id=job_id, reason=reason, error=str(exc)[:200]
        )


class _ChordSubmitAbandonedForDrain(Exception):
    """QA-63 / review F-3: the drain budget was spent before a Klangio POST began. The job has
    been (or is being) released to 'queued' and the process is about to exit, so no new paid
    request may start: one cut off between `claim()` and `record()` leaves the `submitting`
    sentinel behind and the rerun skips chords with the $0.20 spent. Raised BEFORE the
    sentinel is written, so the rerun submits normally."""


class _KlangioJobLedger:
    """``jobs.klangio_job_id`` as the durable at-most-once record of a Klangio spend.

    The Klangio analogue of ``replicate_prediction_id`` / ``submit_or_reattach``:
      NULL -> never submitted;  ``SENTINEL`` -> a POST began but its id was not recorded
      (cannot reattach, must not re-POST);  anything else -> the Klangio job id (reattach).
    Every transition is one conditional UPDATE, so two workers cannot both claim a job.
    Migration 030 adds the column and must be applied before this code ships.
    """

    SENTINEL = "submitting"

    def __init__(self, job_id: str) -> None:
        self.job_id = job_id

    def existing(self) -> str | None:
        with _db() as c:
            row = c.execute(
                "SELECT klangio_job_id FROM jobs WHERE id=%s", (self.job_id,)
            ).fetchone()
        value = row[0] if row else None
        if value is None:
            return None
        if value == self.SENTINEL:
            raise ChordSubmitUncertain(
                "a Klangio submit began for this job but its id was never recorded; "
                "not submitting again (possible double bill)"
            )
        return str(value)

    def claim(self) -> None:
        if _drain_abandoned():  # before the sentinel and before the POST (review F-3)
            raise _ChordSubmitAbandonedForDrain(self.job_id)
        with _db() as c:
            cur = c.execute(
                "UPDATE jobs SET klangio_job_id=%s WHERE id=%s AND klangio_job_id IS NULL",
                (self.SENTINEL, self.job_id),
            )
            claimed = cur.rowcount == 1
            c.commit()
        if not claimed:
            raise ChordSubmitUncertain("another worker already holds or recorded a Klangio submit")

    def record(self, provider_job_id: str) -> None:
        with _db() as c:
            cur = c.execute(
                "UPDATE jobs SET klangio_job_id=%s WHERE id=%s AND klangio_job_id=%s",
                (provider_job_id, self.job_id, self.SENTINEL),
            )
            recorded = cur.rowcount == 1
            c.commit()
        if not recorded:
            raise InternalError("klangio_job_id claim missing when recording the job id")

    def release(self) -> None:
        with _db() as c:
            c.execute(
                "UPDATE jobs SET klangio_job_id=NULL WHERE id=%s AND klangio_job_id=%s",
                (self.job_id, self.SENTINEL),
            )
            c.commit()


# B-8c: the chords marker. ``_maybe_run_chord_recognition`` returns one of these and
# ``_run_pipeline`` adds it to the detail of the EXISTING extracting/completed job_events
# row (chords run inside 'extracting'; no new row, stage or phase). Reasons are fixed
# machine codes, never upstream text. A new no-chords branch must go through
# ``_chords_unavailable`` with a code listed here (tests/test_chords_marker.py enforces it).
CHORDS_OK = "ok"
CHORDS_UNAVAILABLE = "unavailable"
CHORDS_UNAVAILABLE_REASONS = frozenset(
    {
        "disabled",  # CHORDS_PROVIDER='' (no tombstone)
        "too_long",  # tombstone too_long
        "no_harmonic_stem",  # tombstone not_attempted
        "quota",  # Klangio monthly cap / HTTP 402; tombstone not_attempted
        "provider_paused",  # K-2 submit circuit breaker open, nothing sent; tombstone not_attempted
        "submit_uncertain",  # ledger sentinel / claim held; tombstone provider_failed
        "submit_unanswered",  # the billable POST got no answer; tombstone provider_failed
        "provider_failed",  # any other provider error; tombstone provider_failed
        "upload_failed",  # recognised, but the R2 upload failed (no tombstone)
    }
)


def _chords_ok() -> dict:
    return {"chords": CHORDS_OK, "reason": None}


def _chords_unavailable(job_id: str, reason: str, tombstone: str | None = None, **detail) -> dict:
    """Write the tombstone (when the branch has one) and return the ``unavailable`` marker.
    The ONLY caller of ``_write_chords_tombstone``, so no tombstone can lack a marker."""
    if tombstone is not None:
        _write_chords_tombstone(job_id, tombstone, **detail)
    return {"chords": CHORDS_UNAVAILABLE, "reason": reason}


def _with_chords_marker(job_id: str, detail: dict | None, outcome: object) -> dict | None:
    """``detail`` plus the chords marker as ``chords`` (+ ``chords_reason`` when unavailable).

    The reason is stored as ``chords_reason`` because ``detail.reason`` already means
    ``no_reliable_beat`` on this row (B5). ``None`` outcome (drain abandon) adds nothing.
    Best-effort: any problem returns ``detail`` unchanged; it never fails the job.
    """
    if outcome is None:
        return detail
    try:
        status = outcome["chords"]  # type: ignore[index]
        reason = outcome.get("reason")  # type: ignore[union-attr]
        if status == CHORDS_OK:
            marker: dict = {"chords": CHORDS_OK}
        elif status == CHORDS_UNAVAILABLE and reason in CHORDS_UNAVAILABLE_REASONS:
            marker = {"chords": CHORDS_UNAVAILABLE, "chords_reason": reason}
        else:
            raise ValueError("unrecognised chords outcome")
        return {**(detail or {}), **marker}
    except Exception as exc:  # noqa: BLE001 — a marker must never fail the job
        log_structured("WARN", "chords_marker_failed", job_id=job_id, error=str(exc)[:200])
        return detail


def _run_chord_shadow(
    job_id: str, provider_name: str, result, audio_path: str, duration, shadow_out: dict
) -> None:
    """B4: BTC beside a Klangio result already in hand. Never raises, never calls Klangio,
    never changes the chords outcome or artifact (those are fixed before this runs)."""
    try:
        if provider_name != "klangio" or getattr(result, "provider", None) != "klangio":
            return
        from .chord_shadow import shadow_compare  # noqa: PLC0415 — flag-on path only

        payload = shadow_compare(job_id, audio_path, result, duration)
        if payload:
            shadow_out.update(payload)
    except Exception as exc:  # noqa: BLE001 — shadow must never affect the job
        log_structured(
            "WARN", "chords_shadow_failed", job_id=job_id, error_class=type(exc).__name__
        )


def _maybe_run_chord_recognition(
    job_id: str, stem_paths: dict, requested_stems, shadow_out: dict | None = None
) -> dict | None:
    """Y1.1 feature-flag entry point. Uploads ``play.chords.json`` to R2 or no-ops.

    ``shadow_out`` (B4 chord shadow-compare, passed only when ``CHORDS_SHADOW_BTC`` is on):
    after a Klangio result is in hand, BTC runs on the same input and the agreement dict is
    put into ``shadow_out`` for the extracting/completed row. See ``chord_shadow``.

    Returns the B-8c chords outcome (``_chords_ok()`` / ``_chords_unavailable(...)``), or
    ``None`` only when the job is being abandoned for a drain (the rerun does the chords).

    Guard: ``CHORDS_PROVIDER`` empty string (explicit disable) short-circuits
    without importing the provider — important for Gate-2 fixture runs that
    must not hit Klangio. Any provider-side error (missing API key, quota,
    network) is logged and swallowed; the pipeline MUST NOT fail here.

    The JSON artifact lands at ``jobs/<job_id>/play.chords.json`` in R2 (not on
    the worker's local disk — Fly machines are ephemeral). The web loader reads
    it via a short-TTL signed URL; the key is kept private.
    """
    provider_name = os.environ.get("CHORDS_PROVIDER", DEFAULT_CHORDS_PROVIDER)
    if not provider_name:
        log_structured("INFO", "chords_skipped_disabled", job_id=job_id)
        return _chords_unavailable(job_id, "disabled")
    # Idempotency gate: BEFORE stem selection (which may run an ffmpeg mix) and before the
    # provider, whose recognize() is where the Klangio quota is reserved. Returning here means
    # no ffmpeg, no quota increment, no billed request on a reaper rerun.
    if _existing_play_chords(job_id):
        log_structured(
            "INFO",
            "chords_reused_existing_artifact",
            job_id=job_id,
            r2_key=f"jobs/{job_id}/play.chords.json",
        )
        return _chords_ok()
    # Duration gate: BEFORE stem selection so an over-length track also skips the ffmpeg
    # harmonic mix. The track is still accepted (stems/loops are the product); only the
    # optional chord overlay is skipped, with a specific reason for the UI.
    probe_path = next(
        (stem_paths[n] for n in (*_HARMONIC_STEMS, *_MIX_EXTRA_STEMS) if stem_paths.get(n)),
        next((p for p in stem_paths.values() if p), None),
    )
    duration = _probe_duration_sec(probe_path) if probe_path else None
    max_sec = _chords_max_audio_sec()
    if duration is not None and duration > max_sec:
        log_structured(
            "INFO",
            "chords_skipped_too_long",
            job_id=job_id,
            duration_sec=round(duration, 1),
            max_sec=max_sec,
        )
        return _chords_unavailable(
            job_id, "too_long", tombstone="too_long", duration_sec=round(duration, 1)
        )
    chosen = _choose_chord_input(stem_paths, preferred=CHORDS_DEFAULT_STEM)
    if not chosen:
        log_structured(
            "WARN",
            "chords_skipped_no_harmonic_stem",
            job_id=job_id,
            harmonic_available=sum(1 for n in _HARMONIC_STEMS if stem_paths.get(n)),
            stems=sorted(stem_paths.keys()),
            preferred=CHORDS_DEFAULT_STEM,
        )
        return _chords_unavailable(job_id, "no_harmonic_stem", tombstone="not_attempted")
    stem_name, audio_path = chosen
    log_structured(
        "INFO",
        "chords_input_selected",
        job_id=job_id,
        chord_input=stem_name,
        preferred=CHORDS_DEFAULT_STEM,
        available_stems=sorted(stem_paths.keys()),
    )

    try:
        # Import locally — a missing chord_providers package would otherwise
        # crash workers that haven't opted in.
        from dataclasses import asdict as _asdict  # noqa: PLC0415
        from pathlib import Path as _Path  # noqa: PLC0415

        from .chord_source import get_chord_source  # noqa: PLC0415

        # The ledger makes the billable POST at-most-once per job: a recorded Klangio job id
        # is reattached (free GETs) after a reaper requeue / deploy / failed R2 upload.
        result = get_chord_source(provider_name).recognize(
            _Path(audio_path), stem=stem_name, ledger=_KlangioJobLedger(job_id)
        )

        import json as _json  # noqa: PLC0415

        body = _json.dumps(_asdict(result)).encode("utf-8")
        try:
            r2_key = upload_play_chords(job_id, body)
        except Exception as upload_exc:  # noqa: BLE001 — chords are optional
            # Upload failure is NON-FATAL: chord recognition itself succeeded,
            # so we logged the result below. A missing object just means the
            # web overlay degrades to the live tab-capture path (Y1 UX only).
            log_structured(
                "WARN",
                "play_chords_upload_failed",
                job_id=job_id,
                provider=provider_name,
                error=str(upload_exc)[:200],
            )
            sentry_sdk.capture_exception(upload_exc)
            r2_key = None

        log_structured(
            "INFO",
            "chords_complete",
            job_id=job_id,
            provider=result.provider,
            provider_version=result.provider_version,
            segments=len(result.segments),
            model_ms=result.model_ms,
            key=result.key,
            stem=stem_name,
            r2_key=r2_key,
        )
        if shadow_out is not None:
            _run_chord_shadow(job_id, provider_name, result, audio_path, duration, shadow_out)
        if r2_key:
            return _chords_ok()
        # Recognised but not stored: the job has no chords file. No tombstone (the write
        # just failed), the marker says so.
        return _chords_unavailable(job_id, "upload_failed")
    except _ChordSubmitAbandonedForDrain:
        # Not a failure and not a skip: the job is going back to the queue and the rerun does
        # the chords. No tombstone (it would tell the user chords failed) and no Sentry event.
        log_structured("WARN", "chords_abandoned_for_drain", job_id=job_id)
        return None  # B-8c: no marker at all; the rerun's extracting/completed row has it
    except ChordQuotaExceeded as exc:
        # Two sources. Our own monthly cap (klangio._reserve_quota): NO request was sent. A
        # 402: the request WAS sent and Klangio answered that the plan's quota is exhausted
        # (the quota slot stays counted and the job's ledger claim is kept, as for any
        # answered submit). Either way no recognition ran and the cause is the account, not
        # the song, so do not tell the user detection "failed for this track" -- that invites
        # a retry that costs another credit and hits the same cap until the cycle resets.
        # 'not_attempted' is the truthful existing reason. Ops still see it: ERROR
        # klangio_quota (provider), this WARN, and Sentry.
        log_structured("WARN", "chords_skipped_quota", job_id=job_id, error=str(exc)[:200])
        sentry_sdk.capture_exception(exc)
        return _chords_unavailable(job_id, "quota", tombstone="not_attempted")
    except ChordProviderPaused as exc:
        # K-2: the Klangio submit breaker is open (recent submits went unanswered). Nothing was
        # claimed, reserved or sent for this track. The breaker's own open/half-open/closed
        # logs + the Sentry event on open carry the incident; no per-job Sentry event here.
        log_structured(
            "INFO", "chords_skipped_provider_paused", job_id=job_id, error=str(exc)[:200]
        )
        return _chords_unavailable(job_id, "provider_paused", tombstone="not_attempted")
    except ChordSubmitUncertain as exc:
        # A previous run may already have paid for this job but lost the id: skip rather than
        # risk a second $0.20. Tombstone reason stays one the web loader maps.
        log_structured(
            "WARN", "chords_skipped_submit_uncertain", job_id=job_id, error=str(exc)[:200]
        )
        sentry_sdk.capture_exception(exc)
        return _chords_unavailable(job_id, "submit_uncertain", tombstone="provider_failed")
    except Exception as exc:  # noqa: BLE001 — chords are optional
        log_structured(
            "WARN",
            "chords_failed",
            job_id=job_id,
            provider=provider_name,
            error=str(exc)[:200],
        )
        # Also tell Sentry so the Y1 bridge visibility doesn't die silently.
        sentry_sdk.capture_exception(exc)
        # We tried and it failed: tell the user that, not the generic text. The tombstone
        # reason stays one the web loader maps; the marker separates an unanswered submit
        # (Klangio not answering POST /chord-recognition; the ledger keeps 'submitting').
        reason = (
            "submit_unanswered" if isinstance(exc, ChordSubmitUnanswered) else "provider_failed"
        )
        return _chords_unavailable(job_id, reason, tombstone="provider_failed")


@contextlib.asynccontextmanager
async def _stage_heartbeat(job_id: str):
    """Bump ``jobs.updated_at`` every HEARTBEAT_SECONDS while a long stage runs.

    Any stage that can run longer than the reaper's STALE_SECONDS (300s) without
    emitting an event MUST hold this, or a second machine's reaper re-queues a LIVE
    job and the rerun pays for a second separation. The chord stage needed it for
    Klangio polling; stem retention needs it because six Opus encodes plus ~300 MB
    of uploads is easily minutes with nothing else bumping updated_at.
    """
    from .replicate_client import HEARTBEAT_SECONDS, _heartbeat  # noqa: PLC0415

    async def _beat() -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            await asyncio.to_thread(_heartbeat, job_id)  # best-effort; never raises

    task = asyncio.create_task(_beat())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


# --------------------------- async orchestrator ----------------------------
async def emit_event(
    job_id: str, stage: str, phase: str, pct: int | None = None, detail: dict | None = None
) -> None:
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        await conn.execute(
            "INSERT INTO job_events(job_id, stage, phase, pct, detail) VALUES(%s,%s,%s,%s,%s)",
            (job_id, stage, phase, pct, Json(detail) if detail is not None else None),
        )
        await conn.commit()


async def set_status(job_id: str, status: str) -> None:
    """Advance a job that is still in flight. Never overwrites a terminal state (review MF-1):
    if the reaper or the deadline already failed (and refunded) the job, or it is done, this
    run is a zombie -- a second machine's live run after the reaper gave up on it. It must not
    resurrect the job to 'done' (the user would keep the result AND the credit), so it raises
    JobNoLongerActive and the run stops writing."""
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        row = await (
            await conn.execute(
                "UPDATE jobs SET status=%s, updated_at=now()"
                " WHERE id=%s AND status NOT IN ('done','failed') RETURNING id",
                (status, job_id),
            )
        ).fetchone()
        await conn.commit()
    if row is None:
        log_structured("WARN", "job_no_longer_active", job_id=job_id, wanted_status=status)
        raise JobNoLongerActive(job_id)


def _chords_shadow_enabled() -> bool:
    """B4: ``CHORDS_SHADOW_BTC`` exactly ``1``/``true`` (any case). Default OFF."""
    return os.environ.get("CHORDS_SHADOW_BTC", "").strip().lower() in ("1", "true")


def _chords_enabled() -> bool:
    """Same switch the hook uses: ``CHORDS_PROVIDER=''`` disables chords entirely."""
    return bool(os.environ.get("CHORDS_PROVIDER", DEFAULT_CHORDS_PROVIDER))


class _StemDeadline(Exception):
    """A stem download ran past STEM_FETCH_DEADLINE_SEC (not retried)."""


# QA track B, B-09: Replicate's output is external data. Its KEYS become file names here and
# its VALUES are fetched, so both are allow-listed at this boundary before either is used.
#   * a key must be one of ALL_STEMS (never a path fragment like "../x");
#   * a URL must be https on an expected host (Replicate serves outputs from
#     replicate.delivery and its subdomains), and so must every redirect hop, which is
#     followed by hand (at most STEM_MAX_REDIRECTS) so a redirect cannot leave the list.
# Module attributes, not env vars: a deployment cannot widen them by accident. The local
# browser-gate stack (packages/web-browser-gate/stack/run_worker.py) points them at its
# loopback Replicate mock, exactly as it re-points replicate_client.API.
STEM_URL_SCHEMES: tuple[str, ...] = ("https",)
STEM_URL_ALLOWED_HOSTS: tuple[str, ...] = ("replicate.delivery",)
STEM_MAX_REDIRECTS = 3


def _stem_url_allowed(url: object) -> bool:
    if not isinstance(url, str):
        return False
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    if parts.scheme not in STEM_URL_SCHEMES or not host or parts.username or parts.password:
        return False
    return any(host == h or host.endswith("." + h) for h in STEM_URL_ALLOWED_HOSTS)


def _fetch_stems(stem_urls: dict, requested_stems, also: tuple[str, ...] = ()) -> dict:
    """Download the user's requested stems plus any ``also`` stems the pipeline needs itself.

    ``also`` is for stems that are not loop output but are inputs to another stage (the
    chord harmonic mix). They are fetched regardless of what the user toggled, so the chord
    input never silently degrades to the post-extraction ``other`` residue. Loop extraction
    still honours ``requested_stems`` (``extract_and_tag`` filters), so no unrequested loops.

    Unknown stem names are DROPPED (logged), never used in a path. A URL off the allow-list
    fails the job (InternalError) before anything is fetched.
    """
    unknown = sorted(str(n) for n in stem_urls if n not in ALL_STEMS)
    if unknown:
        log_structured("WARN", "stem_name_rejected", names=[n[:40] for n in unknown][:10])
    wanted = [
        (name, url)
        for name, url in stem_urls.items()
        if name in ALL_STEMS and (not requested_stems or name in requested_stems or name in also)
    ]
    bad = [name for name, url in wanted if not _stem_url_allowed(url)]
    if bad:
        raise InternalError(f"stem output URL not on the allow-list for: {', '.join(bad)}")
    tmpdir = tmpdirs.mkdtemp(prefix="sl_stems_")

    def _get(item):
        name, url = item
        path = os.path.join(tmpdir, f"{name}.wav")
        # Stream to disk with retries. Replicate's CDN can drop a large stem body
        # mid-download (httpx RemoteProtocolError). Real songs → 40-60MB stems, so
        # chunk-stream + retry instead of buffering .content in one shot.
        # The whole download, retries included, is bounded by one deadline (QA C-06).
        budget = _stem_fetch_deadline_sec()
        deadline = time.monotonic() + budget
        last_exc = None
        for attempt in range(4):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                # B-09 redirect hops (each re-checked against the allow-list) INSIDE #297's
                # one deadline (QA C-06): every hop's read timeout is what is left of the
                # whole download's budget, so redirects cannot stretch the worst case.
                target = url
                for _hop in range(STEM_MAX_REDIRECTS + 1):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise _StemDeadline(name)
                    read_timeout = min(STEM_FETCH_READ_TIMEOUT_SEC, remaining)
                    with httpx.stream(
                        "GET", target, timeout=read_timeout, follow_redirects=False
                    ) as r:
                        if r.is_redirect:
                            nxt = urljoin(target, r.headers.get("location", ""))
                            if not _stem_url_allowed(nxt):
                                raise InternalError(
                                    f"stem {name}: redirect off the allow-list "
                                    f"({urlsplit(nxt).hostname})"
                                )
                            target = nxt
                            continue
                        r.raise_for_status()
                        with open(path, "wb") as f:
                            # No chunk_size: yield bytes as they arrive, so a trickle is
                            # checked against the deadline on every read, not once per 1 MiB.
                            for chunk in r.iter_bytes():
                                if time.monotonic() > deadline:
                                    raise _StemDeadline(name)
                                f.write(chunk)
                        return name, path
                raise InternalError(f"stem {name}: more than {STEM_MAX_REDIRECTS} redirects")
            except InternalError:
                raise  # an allow-list refusal is not a transient CDN drop: never retried
            except _StemDeadline:
                break
            except Exception as exc:  # noqa: BLE001 — retry transient CDN drops
                last_exc = exc
                log_structured(
                    "WARN", "stem_fetch_retry", stem=name, attempt=attempt, error=str(exc)[:160]
                )
        if time.monotonic() >= deadline:
            log_structured("WARN", "stem_fetch_deadline", stem=name, budget_s=budget)
            raise InternalError(f"stem download exceeded its {budget:g}s budget: {name}")
        raise InternalError(f"stem download failed after retries: {last_exc}")

    # Download stems concurrently — each is a full-length WAV.
    with ThreadPoolExecutor(max_workers=6) as ex:
        return dict(ex.map(_get, wanted))


# ------------------------------ T10 stub path -------------------------------
def _stub_placeholder_wav() -> str | None:
    """A tiny silent 24-bit WAV so stub-mode loop downloads RESOLVE (make dev /
    Gate 1 stays fully offline — no Replicate). Returns a temp path, or None if
    audio libs are unavailable."""
    try:
        import numpy as np
        import soundfile as sf

        sr = 44100
        path = os.path.join(tmpdirs.mkdtemp(prefix="stub_ph_"), "silent.wav")
        sf.write(path, np.zeros(sr, dtype="float32"), sr, subtype="PCM_24")  # 1s mono
        return path
    except Exception as exc:  # noqa: BLE001
        log_structured("WARN", "stub_placeholder_failed", error=str(exc)[:120])
        return None


def _insert_stub_loops(job_id: str, requested_stems, bars: int) -> int:
    """Phase-1 STUB: write fake loops to the DB AND upload a tiny silent 24-bit WAV
    to each loop's r2_key (via upload_loop → same key scheme + audio/wav content-type
    as production), so the full offline loop (upload → stub → DOWNLOAD) actually
    returns real bytes without Replicate. The signed GET must not 404.

    These rows are written with `cut_at = now()`, unlike the live pipeline's: the
    bytes really are in R2 by then, and `cut_at IS NULL` is what makes the API
    withhold a signed URL (migration 033). A stub row left uncut would make the
    offline download path 404 — which is the exact thing this function exists to
    prevent."""
    bpm, key = 120.0, "C major"
    stems = list(requested_stems) if requested_stems else ["drums", "bass", "vocals", "other"]
    sections = ["intro", "verse", "chorus", "bridge", "outro"]
    bar_sec = 4 * 60.0 / bpm
    placeholder = _stub_placeholder_wav()  # tiny silent 24-bit WAV, uploaded per loop
    n = 0
    with _db() as c:
        c.execute("UPDATE jobs SET bpm=%s, musical_key=%s WHERE id=%s", (bpm, key, job_id))
        for stem in stems:
            for i in range(5):  # >=5 loops/stem (PRD §4.3) even in stub
                start = i * bars * bar_sec
                end = start + bars * bar_sec
                section = sections[i % len(sections)]
                # Default to upload_loop's key scheme even if the upload is skipped.
                r2_key = loop_r2_key(job_id, stem, bars, section, i)
                if placeholder:
                    try:
                        r2_key = upload_loop(job_id, stem, bars, section, i, placeholder)
                    except (
                        Exception
                    ) as exc:  # noqa: BLE001 — no R2 (pure-DB test): skip, don't crash
                        log_structured("WARN", "stub_upload_skipped", error=str(exc)[:120])
                        placeholder = None  # stop retrying for the rest of the loops
                c.execute(
                    """
                    INSERT INTO loops(id, job_id, stem, section_label, energy_class, start_sec,
                        end_sec, start_bar, bar_count, bpm, musical_key, r2_key, filename,
                        duration_ms, waveform_peaks, cut_at)
                    VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,now())
                    ON CONFLICT(job_id, r2_key) DO NOTHING
                    """,
                    (
                        str(uuid.uuid4()),
                        job_id,
                        stem,
                        section,
                        "mid",
                        start,
                        end,
                        int(start / bar_sec),
                        bars,
                        bpm,
                        key,
                        r2_key,
                        f"{job_id}_{stem}_{i:04d}.wav",
                        int(bars * bar_sec * 1000),
                        Json([0.1, 0.5, 0.3, 0.6, 0.2]),
                    ),
                )
                n += 1
        c.commit()
    return n


async def _run_stub(job_id: str, requested_stems, bars: int) -> None:
    """Walk the §6.3 state machine emitting events, then write fake loops + done."""
    for stage, p0, p1 in (
        ("downloading", 0, 100),
        ("separating", 15, 100),
        ("extracting", 70, 100),
        ("uploading", 90, 100),
    ):
        await set_status(job_id, stage)
        await emit_event(job_id, stage, "started", pct=p0)
        await emit_event(job_id, stage, "completed", pct=p1)
    await asyncio.to_thread(_insert_stub_loops, job_id, requested_stems, bars)
    await set_status(job_id, "done")


# STAGE GATES (Jon, 2026-12-19: several users must convert at once, on the one machine).
# The consumer runs up to WORKER_JOB_SLOTS jobs at the same time (consumer.py). Two stages
# stay one-at-a-time per process, so running two jobs costs no extra RAM/CPU peak and no
# extra YouTube load:
#   * _DOWNLOAD_GATE: the YouTube fetch. A burst of parallel fetches is what YouTube blocks
#     (2026-12-19: 1 in 3 blocked in a 25-song burst); one at a time keeps today's pattern.
#   * _CPU_GATE: extracting (decode six stems, loops, tags, chords) through uploading (Opus
#     encodes + stem retention): the memory/CPU-heavy part, as one job held it before.
# Separation (Replicate, remote) and the stem fetch run outside both gates, so job B's
# download/separation overlaps job A's extraction. Gates are always taken D then C, never
# both at once, so they cannot deadlock. Waiting is heartbeated so the reaper never takes a
# job that is only waiting its turn.
_DOWNLOAD_GATE = asyncio.Semaphore(1)
_CPU_GATE = asyncio.Semaphore(1)


def _song_overlap() -> bool:
    """SONG_OVERLAP=0: the stem files are made after the analysis, one step after the other."""
    return os.environ.get("SONG_OVERLAP", "").strip() != "0"


def _play_sooner() -> bool:
    """PLAY_SOONER exactly ``1``/``true`` (any case). Default OFF: the pipeline is the one below.

    ON, the owner may play the song while its parts, beats and loops are still being found: the
    chords are made first, the six play files go up before the downloads, and one event row says
    when both are saved (apps/web/src/lib/song-playable.ts reads it). Only with our own chord
    model: a paid chord request must wait until ``extract_and_tag`` has succeeded."""
    return (
        os.environ.get("PLAY_SOONER", "").strip().lower() in ("1", "true")
        and _song_overlap()
        and os.environ.get("CHORDS_PROVIDER", DEFAULT_CHORDS_PROVIDER) == "btc"
        and not _chords_shadow_enabled()
    )


# 'started' without a figure: the progress bar skips it, and nothing else reads that phase of
# this stage. Written only for a song that is still being made by a run.
_PLAYABLE_SQL = """
INSERT INTO job_events(job_id, stage, phase, detail)
SELECT id, 'extracting', 'started', '{"playable": true}'::jsonb FROM jobs
 WHERE id = %s AND status IN ('extracting', 'uploading')
"""


async def _say_playable(job_id: str, began: float) -> None:
    """Never fails the song: without the row it opens when it is done."""
    try:
        if _drain_abandoned():
            return
        async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
            said = (await conn.execute(_PLAYABLE_SQL, (job_id,))).rowcount
            await conn.commit()
    except Exception as exc:  # noqa: BLE001
        log_structured("WARN", "song_playable_failed", job_id=job_id, error=str(exc)[:200])
        return
    if said:
        after = round(time.monotonic() - began, 2)
        log_structured("INFO", "song_playable", job_id=job_id, after_s=after)


class _EarlyUpload:
    """``retain_stems`` running beside the analysis: the encoder and the network need little of
    the CPU time the analysis waits for. Exactly one of these ends it:

    * ``result()``: the analysis is done; wait for the files, as the one-after-another order does.
    * ``end()``: the song failed. No new file is started, the files in hand end, and the report
      of what was uploaded comes back. Call it BEFORE the job is failed, requeued or left: then
      nothing is still uploading when its files are deleted or another run takes the job.
    * ``abandon()``: the run was cancelled (drain, wall-clock deadline) and must leave at once.
      A thread cannot be cancelled, so it is told to stop and to report nothing as missing:
      its scratch files are about to be deleted.
    """

    def __init__(self, job_id: str, stem_paths: dict, play_first: bool = False) -> None:
        self._job_id = job_id
        self._stop = threading.Event()
        self._began = time.monotonic()
        self._played = asyncio.Event() if play_first else None
        self._saying: asyncio.Task | None = None
        self._task = asyncio.create_task(self._run(stem_paths))
        # Read every error, so a cancelled run leaves no "never retrieved" report behind.
        self._task.add_done_callback(lambda t: t.cancelled() or t.exception())

    async def _run(self, stem_paths: dict) -> dict:
        _upload_stop.set(self._stop)  # this task's own context, not the pipeline's
        if self._played is not None:
            loop = asyncio.get_running_loop()
            _upload_all_played.set(partial(loop.call_soon_threadsafe, self._played.set))
        return await asyncio.to_thread(retain_stems, self._job_id, stem_paths)

    def say_when_playable(self) -> None:
        """PLAY_SOONER: the chords are saved; say so once the six play files are up too."""

        async def say() -> None:
            await self._played.wait()
            await _say_playable(self._job_id, self._began)

        self._saying = asyncio.create_task(say())

    async def _said(self) -> None:
        """The row is written or never will be: nothing about the song may follow its end."""
        if self._saying is not None:
            if self._stop.is_set() or not self._played.is_set():
                self._saying.cancel()
            await asyncio.wait({self._saying})

    async def result(self) -> dict:
        report = await self._task
        await self._said()
        return report

    async def end(self) -> dict | None:
        self._stop.set()
        await self._said()
        try:
            return await self._task
        except Exception as exc:  # noqa: BLE001 — the failure being handled is the one to report
            log_structured(
                "WARN", "early_upload_failed", job_id=self._job_id, error_type=type(exc).__name__
            )
            return None  # what it uploaded is unknown: left to the retention sweep

    def abandon(self) -> None:
        # Also when the task is done: a cancel during ``result()`` ends the task, not its thread.
        self._stop.set()
        self._task.cancel()
        if self._saying is not None:
            self._saying.cancel()


def _rss_mb() -> float | None:
    """The memory this process uses now. None where /proc does not exist (a Mac)."""
    try:
        with open("/proc/self/statm") as f:
            pages = int(f.read().split()[1])
        return round(pages * os.sysconf("SC_PAGE_SIZE") / 1024**2, 1)
    except (OSError, ValueError, IndexError):
        return None


async def run_pipeline(job_id: str) -> None:
    """Run the pipeline; every scratch dir it creates is removed when it ends (retention).
    The CPU gate, once taken, is released here whatever way the pipeline ends."""
    try:
        async with contextlib.AsyncExitStack() as gates:
            with tmpdirs.job_scope():
                await _run_pipeline(job_id, gates)
    finally:
        # What the worker still holds once the song is over: a peak never falls, this must.
        log_structured("INFO", "song_memory", job_id=job_id, rss_mb=_rss_mb())


async def _run_pipeline(job_id: str, gates: contextlib.AsyncExitStack | None = None) -> None:
    """Real pipeline. download_audio + Replicate are gated (S1 bake-off / P2-12+);
    the audio core runs against the produced stems. Typed errors set status=failed."""
    short_stem_report: dict | None = None  # #490: set only while a short stem set is failing
    early: _EarlyUpload | None = None  # set only until its files are handed over
    try:
        row = await asyncio.to_thread(_fetch_job, job_id)
        url, requested_stems, bars, input_kind, upload_r2_key, original_filename = row
        log_structured("INFO", "pipeline_start", job_id=job_id, input_kind=input_kind)

        # T10 STUB short-circuit: full UI→queue→worker→DB loop with fake loops and
        # no YouTube/Replicate. The real pipeline below is unchanged and stays gated
        # on the S1 bake-off (T12).
        if os.environ.get("STUB_MODE", "").lower() == "true":
            await _run_stub(job_id, requested_stems, bars)
            log_structured("INFO", "pipeline_done", job_id=job_id, stub=True)
            return

        await set_status(job_id, "downloading")
        await emit_event(job_id, "downloading", "started", pct=0)
        trim: dict | None = None
        title: str | None = None
        override_url = os.environ.get("STEMLOOPS_AUDIO_URL")
        override_file = os.environ.get("STEMLOOPS_AUDIO_FILE")
        if override_url:
            # Gate 2 / testing escape hatch: a pre-downloaded PUBLIC WAV URL fed
            # straight to Replicate (which fetches the audio itself), skipping Cobalt.
            audio_src, _source = override_url, "override_url"
            log_structured("INFO", "audio_source_override_url", job_id=job_id)
        elif override_file:
            # Option A: a local WAV (e.g. operator upload). Stage it to R2 and hand
            # Replicate a presigned URL — Replicate can't read a local path.
            audio_src = await asyncio.to_thread(upload_input, job_id, override_file)
            _source = "override_file"
            log_structured("INFO", "audio_source_override_file", job_id=job_id)
        elif input_kind == "upload":
            # V2 PRIMARY input: user-uploaded file already in R2. Normalize it to WAV
            # and hand Replicate a presigned URL. No YouTube dependency.
            audio_src, trim = await asyncio.to_thread(_prepare_upload_source, job_id, upload_r2_key)
            _source = "upload"
            title = upload_title(original_filename)
            log_structured("INFO", "audio_source_upload", job_id=job_id)
        else:
            # YouTube-link path (T12/C4) — DEFERRED post-launch (off-datacenter egress).
            # SECURITY / A1 (review #7): stay fully inert unless explicitly enabled, so a
            # youtube job that slips past the API gate can't trigger the real Cobalt/yt-dlp
            # path (STUB_MODE is not set in prod env). Defense-in-depth behind route.ts.
            # QK-4: reaching here with the flag off means the web accepted a link this worker
            # refuses (a Fly/Vercel env split): OUR configuration, so INTERNAL_ERROR (the song
            # comes back, Sentry once per process), never the user-fault DOWNLOAD_BLOCKED.
            if os.environ.get("ALLOW_YOUTUBE_INPUT", "").lower() != "true":
                raise YoutubeInputDisabledError("YouTube ingestion is disabled on this worker")
            link_meta: dict = {}
            # QK-1 review F2 (#477): fetch + trim + R2 staging run with nothing else bumping
            # updated_at, and their paper worst case (probe 15 + N x (live 15 + bound 120 +
            # kill waits 15) + (N-1) x 2, held to about FETCH_SONG_BUDGET_SEC, + trim 30+120+30 +
            # the R2 PUT, bounded since #491;
            # N = YTDLP_MAX_ATTEMPTS, default 4 since #1024; an unknown length's last run is bound 30, #511)
            # is past the reaper's 300 s stale window. Heartbeated like every other long stage; a hang
            # here is still cut by the consumer's per-job wall deadline.
            async with _stage_heartbeat(job_id):
                # The gate covers the YouTube fetch only (bounded: FETCH_SONG_BUDGET_SEC). The
                # trim and the R2 PUT talk to neither YouTube nor the proxy, so the next song's
                # fetch does not wait for them.
                async with _DOWNLOAD_GATE:
                    dl_result, _source = await asyncio.to_thread(
                        download_audio, url, job_id, _max_upload_duration_sec(), meta=link_meta
                    )
                title = link_meta.get("title")
                # R2 fix (found in staging E2E test — T12 was never actually run before):
                # Cobalt's success path returns an already-public stream URL (Replicate can
                # fetch it directly), but yt-dlp's success path returns a LOCAL file path
                # (same shape as override_file/upload) — Replicate's API 422'd on it because
                # it can't read a local path (r2_uploader.upload_input's own docstring: "it
                # cannot read a local path"). Stage local results to R2 exactly like the
                # override_file/upload paths already do; leave an already-a-URL result alone.
                if _source == "ytdlp":
                    # The ceiling, applied to the bytes themselves and BEFORE submit_or_reattach
                    # below, i.e. before a single billed GPU-second: a track over the cap is cut
                    # to its first MAX_UPLOAD_DURATION_SEC seconds, and one that cannot be cut or
                    # measured fails closed (LinkUnmeasurableError).
                    staged, trim = await asyncio.to_thread(
                        _trim_link_source,
                        job_id,
                        dl_result,
                        link_meta.get("download_trimmed_from_sec"),
                        # #511: the key alone (value None) = cut at download, length unknown
                        cut_at_download="download_trimmed_from_sec" in link_meta,
                    )
                    audio_src = await _stage_link_input(job_id, staged)
                else:
                    # Cobalt returns a public tunnel URL and no local bytes, so there is nothing
                    # here to measure OR to trim. The ceiling for this leg is therefore enforced
                    # UPSTREAM, in download_audio: it only tries Cobalt when gate 0c READ the
                    # video's length and found it at or under the cap. An unreadable or
                    # over-cap length never reaches this arm (yt-dlp is the only leg that can
                    # trim). If a future change lets one through, this line is the only trace.
                    log_structured("WARN", "link_duration_unenforced_source", job_id=job_id)
                    audio_src = dl_result
            if not title:
                # 30B item 1: the metadata probe met a blocked exit, so the song has no name.
                # A name is never worth holding the song for: LOOKUP_WALL_S, then no name.
                try:
                    title = (
                        await asyncio.wait_for(asyncio.to_thread(lookup_title, url), LOOKUP_WALL_S)
                    ).title
                except TimeoutError:
                    title = None
                log_structured("INFO", "title_lookup", job_id=job_id, found=bool(title))
        # P5.1: name the song now, so the library and the job page show it while it processes.
        await asyncio.to_thread(_record_title, job_id, title)
        # `trim` is None for an untouched track (detail stays NULL, as before), else
        # {"trimmed": True, "source_sec": X, "used_sec": N}; GET /api/jobs/:id reads it.
        await emit_event(job_id, "downloading", "completed", pct=100, detail=trim)

        await set_status(job_id, "separating")
        await emit_event(job_id, "separating", "started", pct=15)
        pred_id = await asyncio.to_thread(submit_or_reattach, job_id, audio_src)
        # Retry-on-deadline (QA P1): a slow-but-fine separation must not permanently fail.
        # On a poll timeout the prediction is still running server-side, so re-poll the
        # SAME prediction (re-attach — no new prediction, no double charge) up to N times
        # before giving up terminally. Distinct from the reaper (restart-orphan recovery).
        for attempt in range(1, SEPARATION_MAX_ATTEMPTS + 1):
            try:
                stem_urls, sep_cost = await asyncio.to_thread(poll_until_done, job_id, pred_id)
                break
            except SeparationTimeout as exc:
                reason = getattr(exc, "failure_reason", "poll_deadline")
                if attempt >= SEPARATION_MAX_ATTEMPTS:
                    raise SeparationFailedError(
                        f"separation exceeded its time budget after {attempt} attempts",
                        failure_reason=reason,
                    ) from exc
                log_structured(
                    "WARN",
                    "separation_timeout_retry",
                    job_id=job_id,
                    attempt=attempt,
                    pred_id=pred_id,
                    reason=reason,
                )
        # Chord recognition needs the harmonic stems whether or not the user toggled them as
        # loop output (deselecting guitar/keys must not leave only the `other` residue).
        # V3-J2: fetch ALL SIX stems, not just the requested ones plus the chord
        # stage's harmonic set. `_fetch_stems` filters on `requested_stems`, so a job
        # that asked for only vocals previously retained vocals/keys/guitar/other/bass
        # and NO DRUMS — and the mixer would then play a drumless song with no error
        # at all. `requested_stems` governs which LOOPS get cut (extract_and_tag
        # filters independently); it must not govern which stems the mixer can fade.
        # Heartbeated: six stems at up to STEM_FETCH_DEADLINE_SEC each can outlast the reaper's
        # stale window, and nothing else bumps updated_at here (QA C-06).
        async with _stage_heartbeat(job_id):
            stem_paths = await asyncio.to_thread(
                _fetch_stems, stem_urls, requested_stems, ALL_STEMS
            )
        # Persist the Replicate cost so the admission spend-ceiling (which sums
        # job_events.detail->>'cost_usd' over 24h) actually enforces (P4).
        await emit_event(job_id, "separating", "completed", pct=100, detail={"cost_usd": sep_cost})

        if gates is not None:  # held to the end of the job; released by run_pipeline
            async with _stage_heartbeat(job_id):
                await gates.enter_async_context(_CPU_GATE)
        await set_status(job_id, "extracting")
        await emit_event(job_id, "extracting", "started", pct=70)
        play_sooner = _play_sooner()
        if _song_overlap():
            early = _EarlyUpload(job_id, stem_paths, play_first=play_sooner)
        if play_sooner:
            async with _stage_heartbeat(job_id):
                chords_outcome = await asyncio.to_thread(
                    _maybe_run_chord_recognition, job_id, stem_paths, requested_stems
                )
            if chords_outcome and chords_outcome["chords"] == CHORDS_OK:  # else it opens when done
                early.say_when_playable()
        # The song's parts and its beat 1, heard before the loops are laid out on the bars.
        # Off unless SONG_PARTS=1; never raises.
        heard = None
        if song_parts_enabled():
            async with _stage_heartbeat(job_id):
                heard = await asyncio.to_thread(listen_for_parts, job_id, stem_paths)
        heard_beat_one = {"downbeats": heard.downbeats} if heard else {}
        async with _stage_heartbeat(job_id):
            loops, tags, seg_label, seg_energy = await asyncio.to_thread(
                extract_and_tag, job_id, stem_paths, requested_stems, bars, **heard_beat_one
            )
        # Y1.1: Chord recognition (feature-flagged). Runs AFTER extract_and_tag succeeds: a
        # too-short track fails the job there, and must do so BEFORE the $0.20 Klangio
        # request is made, not after. A beatless / rubato track does NOT fail there (B5):
        # it returns 0 loops and its chords ARE run, because stems + chords is what it gets. Default provider
        # is our own model (DEFAULT_CHORDS_PROVIDER). Set CHORDS_PROVIDER='' to
        # DISABLE — useful for fixture / Gate-2 runs that must not call the
        # provider. Failures here NEVER fail the pipeline: chords are an optional
        # overlay feature; a missing play.chords.json degrades Y1 UI only.
        # Klangio polling runs up to POLL_DEADLINE_SEC (120s default, env-overridable and
        # previously 600s) on top of loop extraction, and nothing else bumps updated_at
        # here. Keep the heartbeat whatever the deadline: it is env-tunable, and the
        # reaper's stale window is 300s, so heartbeat for the duration.
        # Otherwise a second machine's reaper (deploy overlap) requeues a LIVE job and
        # the rerun submits a second billed request before the first artifact exists.
        # B4: CHORDS_SHADOW_BTC off (default) -> the first branch is the exact old call.
        shadow: dict | None = {} if _chords_shadow_enabled() else None
        async with _stage_heartbeat(job_id):
            if play_sooner:
                pass  # made above, before the parts
            elif shadow is None:
                chords_outcome = await asyncio.to_thread(
                    _maybe_run_chord_recognition, job_id, stem_paths, requested_stems
                )
            else:
                chords_outcome = await asyncio.to_thread(
                    _maybe_run_chord_recognition,
                    job_id,
                    stem_paths,
                    requested_stems,
                    shadow_out=shadow,
                )

        # Before the loops are recorded: each one carries the key.
        async with _stage_heartbeat(job_id):
            tags = await asyncio.to_thread(_fit_key_to_chords, job_id, tags, chords_outcome)

        # B5: say WHY there are no loops, so the job page can explain it.
        extracting_detail = None if loops else {"loops": 0, "reason": "no_reliable_beat"}
        # B-8c: chords ok/unavailable on this same row (best-effort, never raises).
        extracting_detail = _with_chords_marker(job_id, extracting_detail, chords_outcome)
        # Named song parts (verse, chorus, solo...), on the bars the loops use. Never raises.
        named_parts = song_parts(job_id, heard, loops, tags["bpm"]) if heard else None
        if named_parts:
            extracting_detail = {**(extracting_detail or {}), "song_parts": named_parts}
        if shadow:
            # B4: agreement numbers only, on the same row (no new row, stage or phase).
            extracting_detail = {**(extracting_detail or {}), **shadow}
        await emit_event(job_id, "extracting", "completed", pct=100, detail=extracting_detail)

        await set_status(job_id, "uploading")
        await emit_event(job_id, "uploading", "started", pct=90)
        # ON-DEMAND LOOP CUTTING (migration 033). This stage DESCRIBES every loop
        # and cuts NONE of them. The 24-bit encode and the R2 PUT happen only when
        # a `loop_requests` row says someone asked — Jon, 2026-11-11: "only do the
        # processing work to create loops when the user asks for the loops to be
        # created."
        #
        # The play-along player is NOT degraded by this. It derives its section
        # regions from `loops.section_label / start_sec / end_sec`
        # (apps/web/src/lib/play/sections.ts), all three of which `record_loops`
        # writes. The stage keeps its name because `job_events.stage` is
        # CHECK-constrained to the four V2 stages (002_job_events.sql) and the
        # full-length stems ARE still uploaded below — that is what the mixer
        # streams, and it stays eager.
        count = await asyncio.to_thread(
            record_loops,
            job_id,
            loops,
            tags,
            seg_label,
            seg_energy,
            bars,
            title=_title_slug(original_filename, job_id),
        )
        # V3-J2: retain the full-length stems for the play-along faders. After the
        # loops, so a stem-upload problem can never cost us the loops.
        async with _stage_heartbeat(job_id):
            if early is None:
                stem_report = await asyncio.to_thread(retain_stems, job_id, stem_paths)
            else:
                stem_report = await early.result()
                early = None
        # #490: if the set is short, the StemLoopsError branch below fails the job and, only
        # when THIS run marked it failed, deletes what this report uploaded (review B-1).
        short_stem_report = stem_report
        _require_a_full_stem_set(stem_report)
        short_stem_report = None
        await emit_event(job_id, "uploading", "completed", pct=100, detail={"stems": stem_report})

        await set_status(job_id, "done")
        # Peak worker RSS (kernel high-water mark) — real evidence for sizing the Option-B
        # Fly VM. On Fly each deploy is a fresh machine, so ru_maxrss here IS this job's peak
        # memory, letting us downsize 4GB→2GB on data not a guess. (ru_maxrss is KB on Linux.)
        log_structured(
            "INFO",
            "pipeline_done",
            job_id=job_id,
            loops=count,
            peak_rss_mb=round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1),
        )

    except JobNoLongerActive:
        # Already terminal (failed and refunded by the reaper, or done): write nothing more.
        log_structured("WARN", "pipeline_abandoned_terminal_job", job_id=job_id)
        if early is not None:
            # Nothing is deleted: the files may be the other run's (review B-1). The retention
            # sweep lists the job's whole prefix, so it finds them.
            await early.end()
        raise
    except StemLoopsError as exc:
        if early is not None:
            short_stem_report = await _end_early_upload(job_id, early)
        # AUTO-RETRY (Jon, 2026-12-20): a link song YouTube blocked (or timed out) goes back in
        # the queue ONCE, held for AUTO_RETRY_DELAY_SECONDS, instead of failing. Blocks come in
        # bursts, so the same song often downloads fine minutes later. Nothing is charged or
        # refunded here: only the final failure gives anything back (job_failure LINK GIVE-BACK).
        # A video that YouTube says does not exist is not asked for again.
        if not isinstance(exc, VideoGoneError) and await _schedule_auto_retry(
            job_id, exc.error_code
        ):
            return
        # User/input-caused typed errors (DOWNLOAD_BLOCKED, UPLOAD_TOO_LONG, etc.) are the
        # designed paths working as intended and are NOT sent to Sentry - that would be noise.
        # OUR-fault codes (provider outage, our storage) ARE reported, at warning level:
        # 2026-11-14 two Replicate-502 SEPARATION_FAILED jobs never reached Sentry at all.
        _report_our_fault(exc)
        marked = await _fail(job_id, exc.error_code, exc.user_message)
        if marked and short_stem_report is not None:
            # #490: the failed job's stems are unreachable; delete them rather than leave them
            # in R2 until the retention sweep. Review B-1: only after THIS run marked the job
            # failed. A run that found it already terminal ('done' by another run of the same
            # job, whose objects share these deterministic keys; or failed by the reaper)
            # deletes nothing. Best-effort, never masks the failure.
            await asyncio.to_thread(_discard_retained_stems, job_id, short_stem_report)
        raise
    except Exception as exc:  # noqa: BLE001 — surface as typed INTERNAL_ERROR
        # This IS worth reporting — an exception that fell through every typed error
        # class is by definition something nobody anticipated. No-op if SENTRY_DSN
        # isn't configured (main.py only calls sentry_sdk.init when it's set).
        sentry_sdk.capture_exception(exc)
        uploaded = await _end_early_upload(job_id, early) if early is not None else None
        err = InternalError(str(exc)[:200])
        marked = await _fail(job_id, err.error_code, err.user_message)
        if marked and uploaded is not None:
            await asyncio.to_thread(_discard_retained_stems, job_id, uploaded)
        raise
    finally:
        if early is not None:
            early.abandon()  # only a cancelled run still has files in hand here


async def _end_early_upload(job_id: str, early: _EarlyUpload) -> dict | None:
    """``early.end()`` for a job that is still active: heartbeated, or the reaper could requeue
    it while the last files go up."""
    async with _stage_heartbeat(job_id):
        return await early.end()


def _require_a_full_stem_set(stem_report: dict) -> None:
    """QK-2 + #490: a job is 'done' only with ALL of the htdemucs_6s stems playable.

    N = ``len(ALL_STEMS)`` = 6: the separation model (htdemucs_6s) emits six stems and the
    pipeline fetches and retains all six whatever ``requested_stems`` says, so any shorter
    playable set is a defect of ours (an Opus encode or R2 PUT that failed), never the input.

    ``retain_stems`` swallows each failed R2 PUT / encode, so an R2 outage or rotated
    credentials used to end the job ``done`` with 0/6 stems (QK-2), and a partial set (1-5
    playable) still ended ``done`` with the credit / monthly song kept (#490). Both now raise
    ``UploadFailedError`` (UPLOAD_FAILED, in OUR_FAULT_CODES): the job fails through the normal
    path, the credit or allowance unit is returned (idempotent, job_failure), and the failure
    is reported to Sentry by ``_report_our_fault``. Jon, E2 = (a): refund a partial set.

    Counted on the PLAYABLE (Opus) artifact, the one the mixer streams: six WAVs with zero
    Opus (the encoder case) is still a song the player cannot present. Names are counted as a
    set against ALL_STEMS, so a duplicate or unknown name cannot make a short set look full.
    A report marked ``abandoned`` (QA-63: a drain put the job back in the queue and is deleting
    its scratch files) is never failed here: the rerun uploads all six again.
    """
    if stem_report.get("abandoned"):
        return
    expected = len(ALL_STEMS)
    playable = len(set(stem_report.get("play") or []) & set(ALL_STEMS))
    if playable < expected:
        downloadable = len(stem_report.get("download") or [])
        raise UploadFailedError(
            (
                f"stem set incomplete ({playable}/{expected} playable, {downloadable} downloadable)"
                if playable
                else f"no playable stem retained (0 playable, {downloadable} downloadable)"
            ),
            failure_reason="partial_stem_set" if playable else "no_playable_stems",
        )


def _discard_retained_stems(job_id: str, stem_report: dict) -> int:
    """#490: delete the stem objects a failing job DID upload (Opus and WAV), one key at a
    time so one refused delete never skips the rest. Never raises: what is left is still
    removed by the retention sweep. Returns the count deleted."""
    keys = [stem_play_r2_key(job_id, n) for n in (stem_report.get("play") or []) if n in ALL_STEMS]
    keys += [
        stem_download_r2_key(job_id, n)
        for n in (stem_report.get("download") or [])
        if n in ALL_STEMS
    ]
    deleted = 0
    for key in dict.fromkeys(keys):
        try:
            delete_objects([key])
            deleted += 1
        except Exception as exc:  # noqa: BLE001 — cleanup must not mask the job's failure
            log_structured(
                "WARN",
                "stem_discard_failed",
                job_id=job_id,
                r2_key=key,
                error_type=type(exc).__name__,
                error=str(exc)[:200],
            )
    log_structured("INFO", "stems_discarded_for_failed_job", job_id=job_id, deleted=deleted)
    return deleted


# Failures that are OUR fault: the credit the web route debited for this job is returned.
# The policy, the SQL and its idempotency live in job_failure.py, shared with the reaper and
# the consumer (QA C-05: every path that fails a job refunds the same way).
_OUR_FAULT_CODES = OUR_FAULT_CODES

# QK-4: our-fault causes that are a standing configuration state rather than a per-job event.
# Reported to Sentry once per process each (the WARN log still records every job).
_ONCE_PER_PROCESS_REASONS = frozenset({"fetch_paused", "youtube_input_disabled"})
_reported_once: set[str] = set()


def _report_our_fault(exc: StemLoopsError) -> None:
    """Send an our-fault typed failure to Sentry at warning level. Tags are low-cardinality
    only (error_code, failure_reason such as 'poll_http_502'): no job ids, prediction ids or
    URLs. No-op for user/input-caused codes, and if SENTRY_DSN is unset (sdk not initialised).
    Never raises: reporting must not mask the failure being reported."""
    if exc.error_code not in _OUR_FAULT_CODES:
        return
    if exc.error_code == "FETCH_PROXY_FAILED":
        cause = getattr(exc, "cause", None)
        if cause in fetch_canary.ATTRIBUTED_CAUSES.values():
            # Q-B (review F-4): a block reclassified because the canary is failing. The
            # canary's own hysteresis-gated alert covers the outage; one per-job ERROR here
            # is the noise QA-65 removed. Logged, not sent.
            log_structured("WARN", "fetch_proxy_failed_canary_attributed", cause=cause)
            return
        # QA-61: an outage of our proxy fails EVERY link job the same way. One ERROR per
        # process per cause (fetch_alerts), not one warning per job.
        try:
            report_proxy_failure(getattr(exc, "cause", None) or "unknown")
        except Exception as report_exc:  # noqa: BLE001
            log_structured("WARN", "sentry_report_failed", error=str(report_exc)[:120])
        return
    reason = getattr(exc, "failure_reason", None)
    # QK-4: a standing state (kill switch engaged, worker flag off), not a per-job event:
    # every link job fails the same way until it changes, so one event per process.
    if reason in _ONCE_PER_PROCESS_REASONS and reason in _reported_once:
        log_structured("WARN", "our_fault_repeat_not_reported", failure_reason=reason)
        return
    tags = {"error_code": exc.error_code}
    if reason:
        tags["failure_reason"] = str(reason)[:64]
    try:
        sentry_sdk.capture_exception(exc, level="warning", tags=tags)
    except Exception as report_exc:  # noqa: BLE001
        log_structured("WARN", "sentry_report_failed", error=str(report_exc)[:120])
        return
    if reason in _ONCE_PER_PROCESS_REASONS:
        # #490: marked only AFTER a capture that did not raise, so a Sentry transport error
        # does not silence the standing state for the rest of the process.
        _reported_once.add(reason)


# AUTO-RETRY of a blocked link song (Jon, 2026-12-20: "yes, build the automatic retry").
# Only these codes: the video or YouTube's side, retried by "Try again" too
# (apps/web/src/lib/jobs/retry-policy.ts). The song comes back only when the job is marked failed
# (job_failure.LINK_GIVEBACK_CODES), so putting the SAME job back moves no money.
# FETCH_PROXY_FAILED is left out on purpose: it is ours and restores the unit on failure.
AUTO_RETRY_CODES = frozenset({"DOWNLOAD_BLOCKED", "DOWNLOAD_TIMEOUT"})
AUTO_RETRY_DELAY_DEFAULT_S = 900
AUTO_RETRY_DELAY_MAX_S = 3600


def _auto_retry_delay_s() -> int:
    """AUTO_RETRY_DELAY_SECONDS: how long the song waits before its one retry. Default 900
    (15 min). 0 turns auto-retry off. A typo or a negative value falls back to the default;
    anything above an hour is capped at an hour (the song must stay well inside its 24 h)."""
    raw = os.environ.get("AUTO_RETRY_DELAY_SECONDS", "").strip()
    if not raw:
        return AUTO_RETRY_DELAY_DEFAULT_S
    try:
        value = int(raw)
    except ValueError:
        log_structured("WARN", "env_int_invalid", name="AUTO_RETRY_DELAY_SECONDS")
        return AUTO_RETRY_DELAY_DEFAULT_S
    if value < 0:
        log_structured("WARN", "env_int_invalid", name="AUTO_RETRY_DELAY_SECONDS")
        return AUTO_RETRY_DELAY_DEFAULT_S
    return min(value, AUTO_RETRY_DELAY_MAX_S)


# One statement, so the requeue and its marker land together or not at all. The marker is a
# job_events row whose detail carries `auto_retry_until`: consumer.CLAIM_SQL skips the job
# until then, and its presence means "already retried once", so a second block fails the job
# as before. Guarded like set_status: a job already done or failed is never moved. `attempts`
# is not bumped (that counter is the reaper's poison budget; a block is not a crash).
_AUTO_RETRY_SQL = """
WITH moved AS (
    UPDATE jobs SET status='queued', updated_at=now()
     WHERE id=%(id)s
       AND status NOT IN ('queued','done','failed')
       AND input_kind='youtube'
       AND NOT EXISTS (
           SELECT 1 FROM job_events e
            WHERE e.job_id=%(id)s AND e.detail ? 'auto_retry_until')
    RETURNING id
)
INSERT INTO job_events(job_id, stage, phase, detail)
SELECT id, 'downloading', 'failed',
       jsonb_build_object(
           'auto_retry_until', now() + %(delay)s * interval '1 second',
           'error_code', %(code)s::text)
  FROM moved
RETURNING job_id
"""


async def _schedule_auto_retry(job_id: str, error_code: str) -> bool:
    """Put a blocked link song back in the queue once, held for the retry delay. True if
    THIS call requeued it (the caller then stops: no failure is written). Never raises: on
    any problem the job fails exactly as it did before this feature."""
    if error_code not in AUTO_RETRY_CODES:
        return False
    delay = _auto_retry_delay_s()
    if delay <= 0:
        return False
    try:
        async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
            row = await (
                await conn.execute(
                    _AUTO_RETRY_SQL, {"id": job_id, "delay": delay, "code": error_code}
                )
            ).fetchone()
            await conn.commit()
    except Exception as exc:  # noqa: BLE001 -- the normal failure path is the fallback
        log_structured("WARN", "auto_retry_schedule_failed", job_id=job_id, error=str(exc)[:200])
        return False
    if row is None:
        return False
    log_structured(
        "INFO", "auto_retry_scheduled", job_id=job_id, error_code=error_code, delay_s=delay
    )
    return True


async def _fail(job_id: str, error_code: str, user_message: str) -> bool:
    """Mark the job failed and return its credit / link allowance unit if owed
    (job_failure.fail_job). True if THIS call marked the job failed."""
    return await fail_job(DATABASE_URL, job_id, error_code, user_message)
