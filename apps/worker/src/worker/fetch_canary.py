"""Fetch canary: is the link path (our proxy + YouTube) working right now? (QA-61)

From 2026-11-18 23:04Z the residential-proxy credentials were rejected (HTTP 407) and every
link job failed; nothing said so until a user's job did. The canary finds that out without a
user, with two checks on one daemon thread:

* PROXY check, every ``FETCH_CANARY_INTERVAL_SECONDS`` (default 900): open a CONNECT tunnel
  to www.youtube.com:443 through the SAME sticky proxy URL a real fetch uses and read the
  status line (``ytdlp_client.proxy_tunnel_probe``): 200 ok, 407 proxy_auth, anything else
  proxy_connect. About 1 KB on the wire, no TLS to YouTube: ~96/day = ~3 MB/month.
* FULL check, every ``FETCH_CANARY_FULL_INTERVAL_SECONDS`` (default 43200 = 12 h, and once
  at start-up): a metadata-only yt-dlp resolve of ``CANARY_YOUTUBE_ID`` with the server
  cookies, through the proxy (``ytdlp_client.canary_probe``). Catches what the proxy check
  cannot (a bot wall, expired cookies, an extractor break). A full YouTube extraction is
  ~0.25-0.6 MB through the proxy, so at 2/day it is ~15-40 MB/month (plus one per restart).
  The proxy plan is metered (1 GB/month): this is why the full probe is NOT the frequent one.
  YouTube turns away most single exits, and a real song asks again through a new one, so a
  bot wall is only reported after ``FULL_CHECK_TRIES`` exits in a row met it. A real song that
  downloads also clears a failed full check (``note_song_downloaded``).

Alerting, per check, with hysteresis (QA-65): a check alerts only once it has failed
``alert_after`` times IN A ROW: ``FETCH_CANARY_PROXY_ALERT_AFTER`` (default 2) for the proxy
check, 1 for the full check (it runs every 12 h; waiting for a second failure would mean a day).
Production had single proxy-check blips (one failed CONNECT, the next one fine) 6 times in
~32 h while every real job succeeded: each one paged an ERROR and then a "recovered". Now:

* below the threshold a failure logs WARN ``fetch_canary_failed`` and sends nothing;
* at the threshold (or a cause change while alerting) it logs ERROR and sends one Sentry ERROR,
  fingerprint ``["fetch-canary", cause]``, tag ``check``; a persisting failure logs ERROR each
  time but does not re-send;
* a success after an ALERTED failure logs INFO and sends one Sentry event at level INFO
  (never error); a success after an un-alerted blip logs INFO ``fetch_canary_blip_cleared``
  and sends nothing.

/health shows every result at once (no hysteresis there). A success re-arms the per-job
FETCH_PROXY_FAILED reports so the next outage reports.

``canary_state()`` is served on /health as ``fetch_canary``. /health stays 200 whatever it
says: a dead proxy is not a reason for Fly to restart the worker.

Runs only where the link path is live (``ALLOW_YOUTUBE_INPUT=true``) and the interval is
positive. Never raises, never blocks the poll loop, every probe is bounded, and nothing from
yt-dlp or the proxy URL is logged or sent: only cause classes. PROXY_URL carries
``user:pass``.
"""

from __future__ import annotations

import contextlib
import os
import re
import threading
import time
from datetime import UTC, datetime

import sentry_sdk

from .fetch_alerts import rearm_proxy_failure_reports
from .logger import log_structured

# "Me at the zoo" (2005), the first video uploaded to YouTube: public, short, not
# age-gated, and as close to permanent as a YouTube video gets.
DEFAULT_CANARY_YOUTUBE_ID = "jNQXAC9IVRw"
DEFAULT_INTERVAL_S = 900.0
DEFAULT_FULL_INTERVAL_S = 43200.0
DEFAULT_TIMEOUT_S = 45.0
DEFAULT_PROXY_TIMEOUT_S = 10.0
DEFAULT_PROXY_ALERT_AFTER = 2
RECOVERY_LEVEL = "info"
# YouTube turned away 62% of single exits (measured 2026-12-19), so one try reported "blocked" at
# most start-ups while real songs, which retry, downloaded. Six blocked exits in a row is about
# 1 in 17 by chance. Only a bot wall is tried again, and the first good answer ends it.
FULL_CHECK_TRIES = 6
FULL_CHECK_PAUSE_S = 2.0
MIN_SLEEP_S = 60.0
_VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")

_state_lock = threading.Lock()
_thread: threading.Thread | None = None
_start_lock = threading.Lock()


def _blank() -> dict:
    return {"ok": None, "last_checked": None, "cause": None}


_state: dict = {"enabled": False, "proxy": _blank(), "youtube": _blank()}


def _blank_streak() -> dict:
    return {"failures": 0, "alerted_cause": None}


# Per-check failure streaks for the alert hysteresis. Kept out of ``_state`` so /health's
# shape does not change.
_streak: dict = {"proxy": _blank_streak(), "youtube": _blank_streak()}


def canary_video_id() -> str:
    raw = os.environ.get("CANARY_YOUTUBE_ID", "").strip()
    if not raw:
        return DEFAULT_CANARY_YOUTUBE_ID
    if not _VIDEO_ID.match(raw):
        log_structured("WARN", "fetch_canary_bad_video_id", using=DEFAULT_CANARY_YOUTUBE_ID)
        return DEFAULT_CANARY_YOUTUBE_ID
    return raw


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    try:
        value = float(raw) if raw else default
    except ValueError:
        log_structured("WARN", "env_float_invalid", name=name)
        return default
    return value if 0 <= value < float("inf") else default


def interval_s() -> float:
    return _env_float("FETCH_CANARY_INTERVAL_SECONDS", DEFAULT_INTERVAL_S)


def full_interval_s() -> float:
    """0 turns the full (yt-dlp) probe off; the proxy check keeps running."""
    return _env_float("FETCH_CANARY_FULL_INTERVAL_SECONDS", DEFAULT_FULL_INTERVAL_S)


def timeout_s() -> float:
    value = _env_float("FETCH_CANARY_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_S)
    return value if value > 0 else DEFAULT_TIMEOUT_S


def proxy_timeout_s() -> float:
    value = _env_float("FETCH_CANARY_PROXY_TIMEOUT_SECONDS", DEFAULT_PROXY_TIMEOUT_S)
    return value if value > 0 else DEFAULT_PROXY_TIMEOUT_S


def proxy_alert_after() -> int:
    """Consecutive failed proxy checks before an alert. Default 2; a bad or < 1 value -> 2."""
    raw = os.environ.get("FETCH_CANARY_PROXY_ALERT_AFTER", "").strip()
    if not raw:
        return DEFAULT_PROXY_ALERT_AFTER
    try:
        value = int(raw)
    except ValueError:
        log_structured("WARN", "env_int_invalid", name="FETCH_CANARY_PROXY_ALERT_AFTER")
        return DEFAULT_PROXY_ALERT_AFTER
    return value if value >= 1 else DEFAULT_PROXY_ALERT_AFTER


def _alert_after(check: str) -> int:
    return proxy_alert_after() if check == "proxy" else 1


def enabled() -> bool:
    return os.environ.get("ALLOW_YOUTUBE_INPUT", "").lower() == "true" and interval_s() > 0


def canary_state() -> dict:
    """The canary's last results for /health. Holds no secrets: bools, timestamps and cause
    classes. Top-level ``ok`` is False if either check last failed, True if at least one
    passed and none failed, None before any result; ``cause`` is the failing check's cause
    (the proxy check's first); ``last_checked`` is the latest of the two."""
    with _state_lock:
        proxy, youtube = dict(_state["proxy"]), dict(_state["youtube"])
        enabled_ = _state["enabled"]
    results = [c for c in (proxy, youtube) if c["ok"] is not None]
    failing = [c for c in (proxy, youtube) if c["ok"] is False]
    stamps = [c["last_checked"] for c in (proxy, youtube) if c["last_checked"]]
    return {
        "enabled": enabled_,
        "ok": (not failing) if results else None,
        "last_checked": max(stamps) if stamps else None,
        "cause": failing[0]["cause"] if failing else None,
        "proxy": proxy,
        "youtube": youtube,
    }


# Q-B: an absolute ceiling on the freshness window, whatever FETCH_CANARY_INTERVAL_SECONDS says
# (review F-3): a 24 h interval must not let one failed result count for 48 h.
MAX_OUTAGE_WINDOW_S = 1800.0

# Q-B (review F-2): only these failure causes are evidence that OUR path is down. ``other``
# (a probe that raised, the 45 s full-probe timeout on a loaded machine at start-up, an
# unrecognised yt-dlp error) is not: it never opens the refund window. Values are
# ytdlp_client.PROXY_AUTH / PROXY_CONNECT / YOUTUBE_BOT_CHECK (pinned by a test; not imported
# here because ytdlp_client is loaded lazily).
OUTAGE_CAUSES = frozenset({"proxy_auth", "proxy_connect", "youtube_bot_check"})

# The FetchProxyFailedError cause given to a DownloadBlockedError reclassified because a canary
# check was failing (downloader._attribute_block_to_outage). The canary's own alert already
# reports the outage, so pipeline._report_our_fault sends NO per-job Sentry event for these
# (review F-4: QA-65 hysteresis exists to stop exactly that noise).
ATTRIBUTED_CAUSES = {"proxy": "canary_proxy", "youtube": "canary_youtube"}


def outage_window_s() -> float:
    """How old a FAILED canary result may be and still count as "failing now" (Q-B).

    Two proxy-check periods, capped at ``MAX_OUTAGE_WINDOW_S`` (30 min): the loop runs the
    proxy check every ``interval_s()`` (default 900 s; never faster than ``MIN_SLEEP_S``), so
    a running canary always holds a result at most one period old, plus the probe's own time
    (<= ``proxy_timeout_s()``, 10 s). Twice the period tolerates one late or slow tick; a
    result older than that means the canary is not running on schedule, so we no longer know
    -- and an unknown canary must not refund (fail closed). 0 when the canary is off
    (interval <= 0): nothing is ever fresh. The same window applies to the youtube (full)
    check: a 12-hourly result is "now" only within this window of when it ran, never for the
    12 h it sits in ``_state``."""
    every = interval_s()
    if every <= 0:
        return 0.0
    return min(2.0 * max(every, MIN_SLEEP_S), MAX_OUTAGE_WINDOW_S)


def outage_confirmed(now: datetime | None = None) -> str | None:
    """Q-B: the name of a canary check ("proxy" or "youtube") that is in a real failing state
    right now, else None. The proxy check is consulted first and wins if both qualify.

    A check qualifies only if ALL hold:
      * its LAST result is a failure whose cause is in ``OUTAGE_CAUSES`` (not ``other``);
      * that result is no older than ``outage_window_s()`` and not dated in the future;
      * its consecutive-failure streak has reached the same threshold the alerting uses
        (QA-65 hysteresis, ``_alert_after``: 2 for the proxy check by default, 1 for the
        full check). A single sub-threshold proxy blip -- production saw 6 in ~32 h while
        every real job succeeded -- does not refund (review F-1).

    Fail closed -- None -- whenever we do not positively know the path is failing: canary
    not enabled or off, no result yet, last result ok, ``ok=None`` (no proxy configured),
    a missing or unreadable timestamp, a stale or future result, cause ``other``, or a
    streak below the threshold. Never raises."""
    try:
        window = outage_window_s()
        if window <= 0:
            return None
        now = now or datetime.now(UTC)
        with _state_lock:
            if not _state["enabled"]:
                return None
            checks = [
                (name, dict(_state[name]), _streak[name]["failures"])
                for name in ("proxy", "youtube")
            ]
        for name, result, failures in checks:
            if result.get("ok") is not False or not result.get("last_checked"):
                continue
            if result.get("cause") not in OUTAGE_CAUSES:
                continue
            if failures < _alert_after(name):
                continue
            checked = datetime.fromisoformat(result["last_checked"])
            age = (now - checked).total_seconds()
            if 0 <= age <= window:
                return name
    except Exception as exc:  # noqa: BLE001 — unknown canary state never refunds
        log_structured("WARN", "fetch_canary_outage_check_failed", error=type(exc).__name__)
    return None


def reset_state() -> None:
    """Tests only."""
    with _state_lock:
        _state.update({"enabled": False, "proxy": _blank(), "youtube": _blank()})
        _streak.update({"proxy": _blank_streak(), "youtube": _blank_streak()})


def _send(message: str, level: str, check: str, cause: str | None) -> None:
    with contextlib.suppress(Exception), sentry_sdk.new_scope() as scope:
        scope.set_tag("check", check)
        scope.set_tag("cause", cause or "none")
        scope.fingerprint = ["fetch-canary", cause or "recovered"]
        sentry_sdk.capture_message(message, level=level)


def _record(check: str, result) -> dict:
    """Store one check's result and alert on transitions. ``result`` None means the check
    does not apply (no proxy configured): stored as ok=None, never alerts."""
    now = datetime.now(UTC).isoformat(timespec="seconds")
    if result is None:
        with _state_lock:
            _state["enabled"] = True
            _state[check] = {"ok": None, "last_checked": now, "cause": None}
        return canary_state()
    ok = bool(result.ok)
    cause = None if ok else (result.cause or "other")
    threshold = _alert_after(check)
    with _state_lock:
        _state["enabled"] = True
        _state[check] = {"ok": ok, "last_checked": now, "cause": cause}
        streak = _streak[check]
        alerted_cause = streak["alerted_cause"]
        if ok:
            failures = streak["failures"]
            _streak[check] = _blank_streak()
            send_alert = False
        else:
            streak["failures"] += 1
            failures = streak["failures"]
            send_alert = failures >= threshold and alerted_cause != cause
            if send_alert:
                streak["alerted_cause"] = cause

    if ok:
        if alerted_cause is not None:
            log_structured(
                "INFO", "fetch_canary_recovered", check=check, previous_cause=alerted_cause
            )
            _send(f"fetch canary recovered ({check})", RECOVERY_LEVEL, check, None)
        elif failures:
            log_structured("INFO", "fetch_canary_blip_cleared", check=check, failures=failures)
        rearm_proxy_failure_reports()
    elif failures >= threshold:
        log_structured("ERROR", "fetch_canary_failed", check=check, cause=cause, failures=failures)
        if send_alert:
            _send(f"fetch canary failed: {check} ({cause})", "error", check, cause)
    else:
        log_structured(
            "WARN",
            "fetch_canary_failed",
            check=check,
            cause=cause,
            failures=failures,
            alert_after=threshold,
        )
    return canary_state()


def _default_proxy_probe():
    from .downloader import ytdlp_client

    return ytdlp_client.proxy_tunnel_probe(proxy_timeout_s())


def _default_full_probe():
    from .downloader import ytdlp_client

    url = f"https://www.youtube.com/watch?v={canary_video_id()}"
    for tries in range(1, FULL_CHECK_TRIES + 1):
        result = ytdlp_client.canary_probe(url, timeout_s())  # a new proxy exit each time
        if result.ok or result.cause != ytdlp_client.YOUTUBE_BOT_CHECK:
            break
        if tries < FULL_CHECK_TRIES:
            time.sleep(FULL_CHECK_PAUSE_S)
    log_structured("INFO", "fetch_canary_full_check", ok=result.ok, cause=result.cause, tries=tries)
    return result


def _run(check: str, probe) -> dict:
    try:
        result = probe()
    except Exception as exc:  # noqa: BLE001 — a canary must never take anything down
        log_structured("WARN", "fetch_canary_probe_error", check=check, error=type(exc).__name__)
        result = _PROBE_RAISED
    return _record(check, result)


class _ProbeRaised:
    ok = False
    cause = "other"


_PROBE_RAISED = _ProbeRaised()


def run_proxy_check(probe=None) -> dict:
    """The cheap check (~1 KB). Never raises."""
    return _run("proxy", probe or _default_proxy_probe)


def run_full_check(probe=None) -> dict:
    """The yt-dlp metadata check (~0.25-0.6 MB). Never raises."""
    return _run("youtube", probe or _default_full_probe)


class _SongDownloaded:
    ok = True
    cause = None


def note_song_downloaded() -> None:
    """A real song just came through yt-dlp: a FAILED full check is out of date, so clear it now
    and not at the next check, up to 12 h later. Does nothing in any other state. Never raises."""
    with contextlib.suppress(Exception):
        with _state_lock:
            failing = _state["youtube"]["ok"] is False
        if failing:
            _record("youtube", _SongDownloaded())


def _loop() -> None:
    next_full = 0.0  # the first pass runs the full check too
    while True:
        now = time.monotonic()
        with contextlib.suppress(Exception):  # the checks never raise; belt and braces
            run_proxy_check()
        full_every = full_interval_s()
        if full_every > 0 and now >= next_full:
            with contextlib.suppress(Exception):
                run_full_check()
            next_full = now + full_every
        time.sleep(max(interval_s(), MIN_SLEEP_S))


def start_fetch_canary() -> threading.Thread | None:
    """Start the canary daemon thread once per process. Returns at once; never raises."""
    global _thread
    try:
        if not enabled():
            log_structured("INFO", "fetch_canary_disabled")
            return None
        with _start_lock:
            if _thread is not None and _thread.is_alive():
                return _thread
            with _state_lock:
                _state["enabled"] = True
            _thread = threading.Thread(target=_loop, name="fetch-canary", daemon=True)
            _thread.start()
            return _thread
    except Exception as exc:  # noqa: BLE001
        log_structured("WARN", "fetch_canary_start_failed", error=type(exc).__name__)
        return None
