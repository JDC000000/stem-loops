"""How much proxy data is left, estimated from ``fetch_attempts``, with one alert when it is low.

The proxy is prepaid and no worker code can read the provider's balance. ``fetch_attempts`` already
holds one row per attempt, so an estimate needs no new storage and survives a restart.

Settings (all read per call; without the first two there is no estimate and no alert):
* ``PROXY_DATA_START_MB``  the balance shown in the provider's dashboard ...
* ``PROXY_DATA_START_AT``  ... and when it was read (ISO time, UTC if it names no zone). Set both
  again after every top-up.
* ``PROXY_DATA_ALERT_MB``  alert when the estimate of what is left is at or under this. Default 200.

AN ESTIMATE, built to read a little high on use:
* a song that arrived: its WAV size / 10. The WAV is 16-bit stereo (176-192 kB/s) and YouTube audio
  is 128-160 kbps (16-20 kB/s).
* an attempt that failed after media began, or timed out: a flat 5 MB (nothing records how much).
* every attempt: 1.2 MB for its two page reads; every song: 0.6 MB for its length probe (0.25 to
  0.6 MB each, fetch_canary).
* the canary: 1.5 MB a day.
Anything else that uses the same proxy account is not seen.

ONE ALERT per process and per ``PROXY_DATA_START_AT``, under one Sentry fingerprint, so a restart
adds an event to the same issue and never a new issue. Never raises: this must not fail a song.
"""

from __future__ import annotations

import os
import threading
from datetime import UTC, datetime

import sentry_sdk

from ..logger import log_structured
from . import fetch_gates

START_MB_ENV = "PROXY_DATA_START_MB"
START_AT_ENV = "PROXY_DATA_START_AT"
ALERT_MB_ENV = "PROXY_DATA_ALERT_MB"
ALERT_DEFAULT_MB = 200.0

WAV_BYTES_PER_MEDIA_BYTE = 10
FAILED_MEDIA_MB = 5.0
ATTEMPT_MB = 1.2
SONG_MB = 0.6
CANARY_MB_PER_DAY = 1.5
_MB = 1_000_000

_SQL = """
SELECT count(*),
       count(*) FILTER (WHERE attempt = 1),
       count(*) FILTER (WHERE outcome_class <> 'ok'
                          AND (ms_first_byte IS NOT NULL OR outcome_class = 'DOWNLOAD_TIMEOUT')),
       coalesce(sum(bytes) FILTER (WHERE outcome_class = 'ok'), 0)::bigint
  FROM public.fetch_attempts
 WHERE path = 'ytdlp_proxy' AND created_at >= %s
"""

_lock = threading.Lock()
_alerted_for: str | None = None
_warned: set[str] = set()


def reset_state() -> None:
    """Tests only."""
    global _alerted_for
    with _lock:
        _alerted_for = None
        _warned.clear()


def _bad_setting(name: str) -> None:
    """One WARN per setting per process: it would otherwise repeat on every song."""
    with _lock:
        if name in _warned:
            return
        _warned.add(name)
    log_structured("WARN", "proxy_data_setting_invalid", name=name)


def _mb(name: str, default: float | None) -> float | None:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        value = -1.0
    if not 0 <= value < float("inf"):
        _bad_setting(name)
        return default
    return value


def _start() -> tuple[float, datetime] | None:
    start_mb = _mb(START_MB_ENV, None)
    raw = os.environ.get(START_AT_ENV, "").strip()
    if start_mb is None or not raw:
        if start_mb is not None or raw:
            _bad_setting(START_AT_ENV if not raw else START_MB_ENV)  # only one of the two is set
        return None
    try:
        at = datetime.fromisoformat(raw)
    except ValueError:
        _bad_setting(START_AT_ENV)
        return None
    return start_mb, at if at.tzinfo else at.replace(tzinfo=UTC)


def used_mb(since: datetime, now: datetime | None = None) -> float:
    with fetch_gates._connect() as conn:
        conn.execute("SET LOCAL statement_timeout = '3s'")
        attempts, songs, failed_media, wav_bytes = conn.execute(_SQL, (since,)).fetchone()
    days = max(0.0, ((now or datetime.now(UTC)) - since).total_seconds() / 86400)
    return (
        wav_bytes / WAV_BYTES_PER_MEDIA_BYTE / _MB
        + failed_media * FAILED_MEDIA_MB
        + attempts * ATTEMPT_MB
        + songs * SONG_MB
        + days * CANARY_MB_PER_DAY
    )


def check() -> float | None:
    """Estimated MB left, or None when it is not set up or cannot be read. Sends the alert."""
    global _alerted_for
    try:
        start = _start()
        if start is None:
            return None
        start_mb, since = start
        left = start_mb - used_mb(since)
        limit = _mb(ALERT_MB_ENV, ALERT_DEFAULT_MB)
        log_structured("INFO", "proxy_data_estimate", left_mb=round(left), start_mb=start_mb)
        if left > limit:
            return left
        key = since.isoformat()
        with _lock:
            if _alerted_for == key:
                return left
            _alerted_for = key
        log_structured("ERROR", "proxy_data_low", left_mb=round(left), alert_mb=limit)
        with sentry_sdk.new_scope() as scope:
            scope.fingerprint = ["proxy-data-low"]
            scope.set_extra("estimated_left_mb", round(left))
            scope.set_extra("alert_mb", limit)
            sentry_sdk.capture_message(
                "Proxy data is low (estimate). YouTube links stop when it runs out: top up, then "
                f"set {START_MB_ENV} and {START_AT_ENV} again.",
                level="error",
            )
        return left
    except Exception as exc:  # noqa: BLE001 — an estimate must never fail a song
        log_structured("WARN", "proxy_data_estimate_failed", error=type(exc).__name__)
        return None
