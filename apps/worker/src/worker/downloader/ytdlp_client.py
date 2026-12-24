"""yt-dlp fallback client (T12) — server-managed cookies, never user-exposed.

Captured stderr is passed through redact_secrets() (via redact_tail) before it is logged, so no
cookie/token material can leak (PRD §6.1). NOT wired into the live pipeline until
the S1 bake-off passes.

R2 addendum (2026-07-16, see documents/requirements/stem-loops/
youtube-input-v2-research.md): S1's 0/50 result was IP-reputation, not a code
bug (positive control + IP-bound byte-URLs). PROXY_URL routes this client's
egress through a residential/mobile proxy instead of datacenter egress — the
one variable the R2 research found actually addresses the confirmed root
cause. Optional and additive: unset PROXY_URL and behavior is byte-for-byte
identical to the original T12 client. Gated on the residential_bakeoff.py
spike clearing the same >=95%/p90<10s bar S1 used, before ALLOW_YOUTUBE_INPUT
is ever flipped on in prod.
"""

import base64
import contextlib
import hashlib
import math
import os
import re
import secrets
import signal
import socket
import ssl
import string
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from urllib.parse import unquote, urlsplit, urlunsplit

from .. import tmpdirs
from ..errors import (
    DownloadAgeRestrictedError,
    DownloadBlockedError,
    DownloadInvalidUrlError,
    DownloadPrivateError,
    DownloadTimeoutError,
    FetchProxyFailedError,
    LiveStreamNotSupportedError,
)
from ..logger import log_structured, redact_tail
from ..titles import clean_title

COOKIE_DIR = os.environ.get("YTDLP_COOKIE_DIR", "")
PROXY_URL = os.environ.get("PROXY_URL", "")  # e.g. http://user:pass@geo.iproyal.com:12321
# R2 spike (r2_decision.md) measured p50~4.5s / p90~10-13s / occasional outliers to ~26s
# through the residential proxy — 20s cut off legitimate slow-but-successful fetches
# (false DOWNLOAD_TIMEOUT), so give proxied fetches real headroom.
TIMEOUT = 10 if not PROXY_URL else 30
# QK-1: TIMEOUT bounds the WHOLE yt-dlp run (extractor + full media download + ffmpeg WAV
# conversion), not a socket read. For a video fetched in full, both the bytes (~1 MB/min) and the
# conversion (~0.4 s/min measured) grow with its length, so a flat 30 s failed long videos that were downloading fine.
# The per-attempt bound therefore grows with the length gate 0c read from metadata:
# TIMEOUT + TIMEOUT_PER_DECLARED_MIN_S per declared minute, never above TIMEOUT_CEILING_S.
# Unknown length -> TIMEOUT, exactly as before. The link stage (fetch + trim + R2 staging) is
# heartbeated in pipeline._run_pipeline (review F2, #477): its paper worst case is longer
# than the reaper's 300 s stale window whatever this ceiling is (see the PR body).
TIMEOUT_PER_DECLARED_MIN_S = 2.5
TIMEOUT_CEILING_S = 120.0
# QK-1: a proxied run that WAS receiving media bytes when its bound cut it was killed by OUR
# budget on OUR exit: FETCH_PROXY_FAILED(download_timeout) -- but ONLY when the declared length
# was known and the bound was NOT ceiling-capped (review F1, #477). A video too long for the
# ceiling fails the same way every time; giving the song back for it would be a refund for
# over length (Jon 2026-11-18: "No refund for over length."), repeatable at will and read as
# a proxy outage. That case, and an unknown length, stay DOWNLOAD_TIMEOUT exactly as before.
DOWNLOAD_TIMEOUT_CAUSE = "download_timeout"

# CUT LONG VIDEOS AT DOWNLOAD. On (the default), every video declared longer than the cap fetches
# only the part we use (``--download-sections``), as #491 already does past ~36 min. ``0`` / ``off``
# puts back the full fetch for videos up to ~36 min: read per fetch, so changing the setting is
# enough, no new code needed.
CUT_LONG_VIDEOS_ENV = "FETCH_CUT_LONG_VIDEOS"
# Bound for a cut run of a video whose full fetch would also fit. A cut run shows no progress, so a
# dead exit cannot be told from a slow one; 60 s is ample for ~5 MB and leaves time for another try.
CUT_TIMEOUT_S = 60.0

# ONE SONG'S FETCH TIME. Links are fetched one at a time (pipeline._DOWNLOAD_GATE), so everything
# one song does in the downloader (length probe, every attempt) must end within this many seconds.
# ``0`` = no limit; other values are clamped to [120, 900].
#   * An attempt starts only with MIN_ATTEMPT_S left; a run never lasts past the song's time.
#   * With less than MIN_ATTEMPT_S + FINAL_ATTEMPT_RESERVE_S left, an attempt counts as the final
#     one (never stopped by the first-byte check), so a stall is never a song's last error.
#   * A cut run shows no progress, so one with another attempt after it leaves the reserve free.
SONG_BUDGET_ENV = "FETCH_SONG_BUDGET_SEC"
SONG_BUDGET_DEFAULT_S = 180.0
SONG_BUDGET_MIN_S = 120.0
SONG_BUDGET_MAX_S = 900.0
FINAL_ATTEMPT_RESERVE_S = 50.0
MIN_ATTEMPT_S = 40.0
LIVE_CHECK_TIMEOUT_S = 15.0

# #320: first-byte stall deadline. A NON-FINAL attempt whose media download has received NO
# media byte this many seconds after the download subprocess started is cut (whole process
# group killed) and handed back to download_audio()'s retry loop, which rotates the exit.
# The FINAL attempt is never cut (review B-1): it runs to TIMEOUT exactly as before, so the
# cut can only move a retry earlier, never turn a slow-but-successful last chance into a
# failure. A download that has received a byte is never cut: only TIMEOUT applies to it.
# Read per call; 0 = off; other values clamped to [5, 60]. A deadline >= the attempt's TIMEOUT
# is off too (review m-1: TIMEOUT wins, never a stall).
FIRST_BYTE_DEADLINE_ENV = "FETCH_FIRST_BYTE_DEADLINE_SEC"
FIRST_BYTE_DEADLINE_DEFAULT_S = 15.0
FIRST_BYTE_DEADLINE_MIN_S = 5.0
FIRST_BYTE_DEADLINE_MAX_S = 60.0
FIRST_BYTE_STALL = "first_byte_stall"
# yt-dlp's exit status when --break-match-filters rejects the video (review m-2).
_YTDLP_REJECTED_BY_FILTER = 101
# yt-dlp prints one line per progress-hook call with this prefix (``--progress-template`` +
# ``--newline``). Only the number is ever read; a line must match exactly.
_PROGRESS_MARK = "__sl_fb__"
_PROGRESS_LINE = re.compile(r"^__sl_fb__ (\d+)$")


# R2 fix (found during staging end-to-end test): the original bare "age" substring
# match false-positived on ordinary words like "webpage"/"message", mislabeling a bot
# block as DOWNLOAD_AGE_RESTRICTED. Bot-block phrases are checked first (mirrors the
# classify() taxonomy already proven out in spikes/s1_bakeoff/*_bakeoff.py), and every
# remaining keyword is a multi-word phrase so it can't match inside an unrelated word.
_STDERR_MAP = [
    ("sign in to confirm", DownloadBlockedError),
    ("not a bot", DownloadBlockedError),
    ("confirm your age", DownloadAgeRestrictedError),
    ("age-restricted", DownloadAgeRestrictedError),
    ("private video", DownloadPrivateError),
    ("video is private", DownloadPrivateError),
    ("video unavailable", DownloadBlockedError),
    ("video is not available", DownloadBlockedError),
    ("invalid url", DownloadInvalidUrlError),
]


# QA-61: failures of OUR proxy, not of YouTube. Checked BEFORE _STDERR_MAP so a proxy outage
# can never be reported to the user as "YouTube is blocking" again.
#
# NOT USER-CONTROLLABLE (review M-1). yt-dlp echoes the video id ("ERROR: [youtube] <id>: ..."),
# and an id is 11 user-chosen characters of [A-Za-z0-9_-]: "x-407-proxy" or "-proxyerror" must
# not read as a proxy failure. So (1) the id, and every "[extractor] <token>:" prefix, is cut
# out of the text before matching, and (2) every pattern is either a phrase too long to fit in
# an id or carries a character an id cannot contain ("(", ":", " "). A "407" is only read
# inside the proxy's own "Tunnel connection failed: 407" clause.
PROXY_AUTH = "proxy_auth"
PROXY_CONNECT = "proxy_connect"
YOUTUBE_BOT_CHECK = "youtube_bot_check"
OTHER = "other"
_PROXY_PATTERNS = [
    # Credentials: the proxy answered and refused us. Not transient.
    (re.compile(r"proxy authentication required", re.I), PROXY_AUTH),
    (re.compile(r"tunnel connection failed: 407\b", re.I), PROXY_AUTH),
    # Reachability: the proxy could not be reached, could not open the CONNECT tunnel, or
    # dropped / reset the connection (review m-2). Only consulted when a proxy was in use, and
    # with a proxy every byte goes through it.
    (re.compile(r"unable to connect to proxy", re.I), PROXY_CONNECT),
    (re.compile(r"cannot connect to proxy", re.I), PROXY_CONNECT),
    (re.compile(r"tunnel connection failed", re.I), PROXY_CONNECT),
    (re.compile(r"ProxyError\("), PROXY_CONNECT),
    (re.compile(r"RemoteDisconnected\("), PROXY_CONNECT),
    (re.compile(r"remote end closed connection without response", re.I), PROXY_CONNECT),
    (re.compile(r"ConnectionResetError\("), PROXY_CONNECT),
    (re.compile(r"connection reset by peer", re.I), PROXY_CONNECT),
]
_BOT_CHECK_PHRASES = ("sign in to confirm", "not a bot")
# "[youtube] <token>:" / "[youtube:tab] <token>:" -- yt-dlp's per-item prefix. The token is
# whatever the user's URL carried.
_ITEM_PREFIX = re.compile(r"\[[\w:.-]+\]\s+[^\s:]+:")
_VIDEO_ID_IN_URL = re.compile(r"(?<=[?&]v=)[A-Za-z0-9_-]+|(?<=youtu\.be/)[A-Za-z0-9_-]+")


def _strip_user_tokens(text: str, video_id: str | None) -> str:
    text = _ITEM_PREFIX.sub("[item]:", text)
    text = _VIDEO_ID_IN_URL.sub("[id]", text)
    if video_id:
        text = text.replace(video_id, "[id]")
    return text


def proxy_failure_cause(stderr: str | None, video_id: str | None = None) -> str | None:
    """``proxy_auth`` / ``proxy_connect`` when yt-dlp's stderr shows OUR proxy failed, else None.

    Auth patterns are tried first: "Unable to connect to proxy ... Tunnel connection failed:
    407 Proxy Authentication Required" is a credential failure, not a reachability one.
    ``video_id`` (when known) is removed from the text first, as are yt-dlp's item prefixes.
    """
    text = _strip_user_tokens(stderr or "", video_id)
    for pattern, cause in _PROXY_PATTERNS:
        if pattern.search(text):
            return cause
    return None


def classify_fetch_failure(stderr: str | None, video_id: str | None = None) -> str:
    """Cause class for a failed yt-dlp call: proxy_auth / proxy_connect / youtube_bot_check /
    other. Used by the fetch canary; never returns any part of the stderr itself."""
    cause = proxy_failure_cause(stderr, video_id)
    if cause:
        return cause
    lower = _strip_user_tokens(stderr or "", video_id).lower()
    if any(p in lower for p in _BOT_CHECK_PHRASES):
        return YOUTUBE_BOT_CHECK
    return OTHER


def _video_id(youtube_url: str) -> str | None:
    m = _VIDEO_ID_IN_URL.search(youtube_url or "")
    return m.group(0) if m else None


# SL21: per-thread record of the LAST attempt's exit-session hash so downloader/__init__.py can
# log it to fetch_attempts without touching proxy behaviour. Only a hash of the sticky session
# id is kept, never the id or any proxy credential.
_attempt = threading.local()


def last_session_hash() -> str | None:
    return getattr(_attempt, "session_hash", None)


def begin_attempt(*, stall_cut: bool | None = None) -> None:
    """Start the clock for one fetch attempt and clear the last attempt's first-byte reading.

    ``ms_first_byte`` (fetch_attempts, #320) is measured from HERE -- the same instant
    download_audio() starts ``ms_total`` from -- so ``ms_first_byte <= ms_total`` and both
    include the live-stream probe.

    ``stall_cut``: download_audio() passes True for an attempt that has another attempt after
    it, False for the final one. ``None`` (fetch_audio_file's own call) leaves the caller's
    choice in place. fetch_audio_file consumes the flag, so it never carries over to a later
    call; a direct fetch_audio_file call with no flag set is never cut (the pre-#320
    behaviour)."""
    _attempt.t0 = time.monotonic()
    _attempt.ms_first_byte = None
    if stall_cut is not None:
        _attempt.stall_cut = stall_cut


def set_declared_duration(duration_sec: float | None, max_sec: float | None = None) -> None:
    """QK-1: the length gate 0c read for the video about to be fetched (None = unknown), and
    (#491) the trim length in force (None = no cap). download_audio() sets both before its
    attempts and clears both after, so a pooled thread never carries one job's length or cap
    into the next."""
    _attempt.declared_sec = duration_sec
    _attempt.max_sec = max_sec
    _attempt.cut_failed = False


def _cut_failed() -> bool:
    """True once a cut run of the current song failed in a way a YouTube block does not explain."""
    return bool(getattr(_attempt, "cut_failed", False))


def cut_long_videos() -> bool:
    return os.environ.get(CUT_LONG_VIDEOS_ENV, "").strip().lower() not in (
        "0",
        "off",
        "false",
        "no",
    )


def song_budget_s() -> float | None:
    """``FETCH_SONG_BUDGET_SEC``: default 180; ``0`` -> None (no limit); else clamped to
    [120, 900]; unparseable, negative or NaN -> 180 with a WARN."""
    raw = os.environ.get(SONG_BUDGET_ENV, "").strip()
    try:
        value = float(raw) if raw else SONG_BUDGET_DEFAULT_S
    except ValueError:
        value = -1.0
    if not value >= 0:
        log_structured("WARN", "env_float_invalid", name=SONG_BUDGET_ENV)
        return SONG_BUDGET_DEFAULT_S
    if value == 0:
        return None
    return min(max(value, SONG_BUDGET_MIN_S), SONG_BUDGET_MAX_S)


def start_song_clock() -> None:
    """Start this song's fetch time. ``clear_song_clock`` ends it, so a pooled thread never
    carries one song's deadline into the next."""
    budget = song_budget_s()
    _attempt.song_deadline = None if budget is None else time.monotonic() + budget


def clear_song_clock() -> None:
    _attempt.song_deadline = None


def song_time_left() -> float | None:
    """Seconds left of this song's fetch time (never negative), or None when there is no limit."""
    deadline = getattr(_attempt, "song_deadline", None)
    return None if deadline is None else max(0.0, deadline - time.monotonic())


def time_for_an_attempt() -> bool:
    left = song_time_left()
    return left is None or left >= MIN_ATTEMPT_S


def time_for_two_attempts() -> bool:
    left = song_time_left()
    return left is None or left >= MIN_ATTEMPT_S + FINAL_ATTEMPT_RESERVE_S


def _bounded_by_song(timeout_s: float, keep_s: float = 0.0) -> float:
    left = song_time_left()
    return timeout_s if left is None else max(1.0, min(timeout_s, left - keep_s))


def _declared(declared_sec: float | None) -> float:
    """The usable declared length in seconds; 0.0 when unknown / zero / negative / NaN."""
    if declared_sec is None:
        declared_sec = getattr(_attempt, "declared_sec", None)
    try:
        d = float(declared_sec) if declared_sec is not None else 0.0
    except (TypeError, ValueError):
        return 0.0
    return d if d > 0 else 0.0  # NaN fails `d > 0`


def bound_is_fit(declared_sec: float | None = None) -> bool:
    """True when the declared length is KNOWN and its scaled bound fits under the ceiling, i.e.
    our bound was sized for this video (QK-1 review F1). Only then is a cut with bytes flowing
    ours. False for an unknown length or a ceiling-capped bound."""
    d = _declared(declared_sec)
    if not d:
        return False
    return TIMEOUT + TIMEOUT_PER_DECLARED_MIN_S * d / 60.0 <= max(float(TIMEOUT), TIMEOUT_CEILING_S)


def attempt_timeout_s(declared_sec: float | None = None) -> float:
    """Wall-clock bound for ONE yt-dlp run (QK-1). ``TIMEOUT`` for an unknown, zero, negative
    or NaN length; else ``TIMEOUT + TIMEOUT_PER_DECLARED_MIN_S`` per declared minute, capped at
    ``max(TIMEOUT, TIMEOUT_CEILING_S)``. Never below ``TIMEOUT``."""
    d = _declared(declared_sec)
    if not d:  # None, 0, negative, NaN (inf falls through to the ceiling)
        return float(TIMEOUT)
    scaled = TIMEOUT + TIMEOUT_PER_DECLARED_MIN_S * d / 60.0
    return min(scaled, max(float(TIMEOUT), TIMEOUT_CEILING_S))


def download_trim_sec(
    declared_sec: float | None = None, max_sec: float | None = None
) -> float | None:
    """#491: the length to cut a video to AT DOWNLOAD, or None to fetch it in full.

    Every video declared longer than the cap is cut, so no data is fetched that we then throw
    away. With ``FETCH_CUT_LONG_VIDEOS`` off, only a video whose full fetch cannot fit the
    per-attempt ceiling (``bound_is_fit`` False: past 36 min at the shipped values) is: its full
    fetch failed DOWNLOAD_TIMEOUT every time, against Jon's rule (a long song is converted from
    its first 5 minutes, never refused). A video at or under the cap keeps the full fetch. None
    for no cap, or a cap that is not a positive finite number.

    #511: an UNKNOWN length (gate 0c's probe timed out or read nothing) with a cap set is cut
    too. Before, it got the full fetch inside the flat TIMEOUT, so a long video whose probe
    timed out (prod job 78941e02, 1 h 49 min) failed DOWNLOAD_TIMEOUT on every attempt. The cut
    is harmless for a song under the cap (the section is the whole song), and the bytes are
    still measured and, if need be, re-cut by ``pipeline._trim_link_source``."""
    d = _declared(declared_sec)
    if max_sec is None:
        max_sec = getattr(_attempt, "max_sec", None)
    try:
        cap = float(max_sec) if max_sec is not None else 0.0
    except (TypeError, ValueError):
        return None
    if not (cap > 0 and math.isfinite(cap)):
        return None
    if not d:
        return cap
    if d <= cap or (bound_is_fit(d) and not cut_long_videos()):
        return None
    return cap


def _take_stall_cut() -> bool:
    allowed = bool(getattr(_attempt, "stall_cut", False))
    _attempt.stall_cut = False
    return allowed


def last_first_byte_ms() -> int | None:
    """Milliseconds from attempt start to the first MEDIA byte of the last attempt, or None
    when no media byte arrived (a stall, a failure before the download, or no attempt)."""
    return getattr(_attempt, "ms_first_byte", None)


def first_byte_deadline_s() -> float | None:
    """``FETCH_FIRST_BYTE_DEADLINE_SEC``: default 15; ``0`` -> None (cut off); any other value
    clamped to [5, 60]; unparseable, negative or NaN -> 15 with a WARN."""
    raw = os.environ.get(FIRST_BYTE_DEADLINE_ENV, "").strip()
    if not raw:
        return FIRST_BYTE_DEADLINE_DEFAULT_S
    try:
        value = float(raw)
    except ValueError:
        log_structured("WARN", "env_float_invalid", name=FIRST_BYTE_DEADLINE_ENV)
        return FIRST_BYTE_DEADLINE_DEFAULT_S
    if value != value or value < 0:  # NaN / negative
        log_structured("WARN", "env_float_invalid", name=FIRST_BYTE_DEADLINE_ENV)
        return FIRST_BYTE_DEADLINE_DEFAULT_S
    if value == 0:
        return None
    return min(max(value, FIRST_BYTE_DEADLINE_MIN_S), FIRST_BYTE_DEADLINE_MAX_S)


def _record_session(proxy: str) -> None:
    m = re.search(r"_session-([a-z0-9]+)_", proxy or "")
    _attempt.session_hash = hashlib.sha256(m.group(1).encode()).hexdigest()[:16] if m else None


def clear_probe_proxy() -> None:
    """Forget any exit a metadata probe proved. Called at the start of every probe and of
    every fetch (downloader._fetch), so a stale exit can never leak into another job."""
    _attempt.probe_proxy = None


def _take_probe_proxy() -> str | None:
    """The sticky proxy string of the metadata probe that just SUCCEEDED for this job, once.

    Prod data 2026-12-19..22: about 6 in 10 first attempts were blocked, each on a freshly
    rolled exit, while the probe a few seconds earlier had already resolved the same video
    through an exit of its own. Reusing that exit for attempt 1 tries a known-good exit
    first. The string carries its own `_lifetime-2m` session, which comfortably covers the
    gap (the probe is bounded at 15 s). Consumed on read: attempt 2+ always roll fresh exits,
    exactly as before.
    """
    proxy = getattr(_attempt, "probe_proxy", None)
    _attempt.probe_proxy = None
    return proxy


def _pick_cookie_file() -> str | None:
    if not COOKIE_DIR or not os.path.isdir(COOKIE_DIR):
        return None
    files = sorted(f for f in os.listdir(COOKIE_DIR) if f.endswith(".txt"))
    return os.path.join(COOKIE_DIR, files[0]) if files else None


def _sticky_proxy_url() -> str:
    """R2 fix (found during staging E2E test — real full downloads, not the bake-off's
    --simulate metadata probe): a plain IPRoyal connection string rotates its exit IP
    per NEW connection by default. yt-dlp makes several requests per video (webpage,
    player API, then the actual byte download), and the signed googlevideo.com media
    URL it gets back is itself IP-bound — so if the byte-download request lands on a
    different rotated IP than the one that resolved the URL, it 403s even though
    everything is going through the same proxy account. Symptom seen live: webpage/API
    extraction consistently succeeded, the very next request (the byte fetch) 403'd,
    every time, for the same video.

    Fix: IPRoyal supports "sticky sessions" — appending `_session-<id>_lifetime-<dur>`
    to the password pins ALL requests using that exact proxy string to one exit IP for
    the session's lifetime (docs.iproyal.com/proxies/residential/proxy/rotation). A
    FRESH random session id is generated on every call (i.e. every fetch attempt), so
    within one attempt all of yt-dlp's requests share one IP (fixing the 403), while a
    RETRY (download_audio()'s bounded retry loop, __init__.py) still gets a brand new
    IP rather than being stuck retrying the same bad one.

    IPRoyal-specific syntax — only applied when the configured host looks like an
    IPRoyal endpoint, so a future switch to a different proxy vendor doesn't silently
    corrupt that vendor's password with a suffix it doesn't understand.
    """
    if not PROXY_URL:
        return PROXY_URL
    parts = urlsplit(PROXY_URL)
    if "iproyal.com" not in (parts.hostname or "") or not parts.username or not parts.password:
        return PROXY_URL
    session_id = "".join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(8))
    new_password = f"{parts.password}_session-{session_id}_lifetime-2m"
    netloc = f"{parts.username}:{new_password}@{parts.hostname}"
    if parts.port:
        netloc += f":{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _reject_if_live(youtube_url: str, proxy: str) -> None:
    """R2 fix (found during staging E2E test): one of the fixture URLs turned out to be
    a 24/7 lofi-radio live stream — yt-dlp happily tries to download an HLS live stream
    forever since it has no fixed end, which manifested as a mysterious ~2min+ hang /
    DOWNLOAD_TIMEOUT that had nothing to do with the proxy. A `--simulate` metadata-only
    probe is fast (no download) and lets us reject deterministically before burning the
    full download timeout AND the retry budget on a video that will never finish. Fails
    open on any probe hiccup (timeout/error here just proceeds to the real attempt,
    which has its own error handling) — this is a fast-path optimization, not a gate.
    """
    cmd = [sys.executable, "-m", "yt_dlp", "--simulate", "--no-warnings", "--print", "is_live"]
    if proxy:
        cmd += ["--proxy", proxy]
    # `--` ends option parsing (QA track B, B-09): the URL can never be read as a flag.
    cmd += ["--", youtube_url]
    try:
        r = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=_bounded_by_song(LIVE_CHECK_TIMEOUT_S),
        )
    except subprocess.TimeoutExpired:
        return
    if r.returncode == 0 and r.stdout.strip().splitlines()[:1] == ["True"]:
        raise LiveStreamNotSupportedError("is_live=True")
    # A bot check HERE is the same exit and the same video the download would use, so the
    # download is blocked too: fail this attempt now and let the retry loop roll a fresh exit,
    # instead of running the full download first (blocked attempts took ~13-23 s in prod,
    # 2026-12-19..22). Not when a cookie file is configured: the download sends cookies and
    # this probe does not, so the probe's block would prove nothing. A proxy failure is left
    # to the download, which classifies it (FETCH_PROXY_FAILED) with its full error mapping.
    if (
        r.returncode != 0
        and _pick_cookie_file() is None
        and classify_fetch_failure(r.stderr, _video_id(youtube_url)) == YOUTUBE_BOT_CHECK
    ):
        log_structured("WARN", "ytdlp_live_check_bot_check", proxied=bool(proxy))
        raise DownloadBlockedError("yt-dlp: sign in to confirm (live check)")


@dataclass(frozen=True)
class LinkMetadata:
    """What one metadata-only yt-dlp call tells us about a link (design v1.4, P5.1).

    ``duration_sec``: ``None`` means UNKNOWN, never "short enough" (see ``probe_metadata``).
    ``title``: already passed through ``titles.clean_title``; ``None`` when absent.
    """

    duration_sec: float | None
    title: str | None


UNKNOWN = LinkMetadata(duration_sec=None, title=None)


def _parse_duration(line: str) -> float | None:
    try:
        value = float(line.strip())
    except ValueError:
        return None
    return value if 0 < value < float("inf") else None


def probe_metadata(youtube_url: str, proxy: str | None = None) -> LinkMetadata:
    """Length and title from yt-dlp's METADATA, downloading nothing. ONE subprocess, one
    request: ``--print duration --print title`` is the duration call this worker already made,
    with the title added (P5.1: "same request, no extra proxy traffic").

    Same ``--simulate`` mechanism ``_reject_if_live`` above already uses, and cheap for the
    same reason: under SABR it is the MEDIA request that 403s from a datacenter IP while the
    metadata resolve still succeeds (see yt-session/fly.toml), so a reading is usually
    available even where a byte fetch is not.

    Output contract: yt-dlp prints each ``--print`` field on its own line, in the order
    given. Line 1 is the duration; EVERYTHING after it is the title. The title is printed
    LAST on purpose: a title containing a line break can then only spill into its own field,
    never shift the duration.

    ``duration_sec`` is ``None`` when the length cannot be read -- probe error, timeout,
    yt-dlp's ``NA``, or a non-finite/non-positive value. ``None`` means UNKNOWN and must never
    be treated as "short enough": the enforcing measurement is taken on the staged file
    (``pipeline._trim_link_source``, which cuts to the cap), on bytes we hold. ``title`` is
    ``None`` when absent; a failed probe yields neither.
    """
    cmd = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--simulate",
        "--no-warnings",
        "--print",
        "duration",
        "--print",
        "title",
    ]
    clear_probe_proxy()
    if proxy is None:
        proxy = _sticky_proxy_url()
    if proxy:
        cmd += ["--proxy", proxy]
    # `--` ends option parsing (QA track B, B-09): the URL can never be read as a flag.
    cmd += ["--", youtube_url]
    try:
        # Titles are arbitrary Unicode: decode as UTF-8 whatever the worker's locale is, and
        # never let one undecodable byte throw away the duration reading.
        r = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15
        )
    except subprocess.TimeoutExpired:
        return UNKNOWN
    if r.returncode != 0:
        return UNKNOWN
    # The metadata resolve worked through this exit, so the first download attempt reuses it
    # (see _take_probe_proxy) instead of rolling a fresh, untested one.
    lines = (r.stdout or "").splitlines()
    if not lines:
        return UNKNOWN
    _attempt.probe_proxy = proxy or None
    duration = _parse_duration(lines[0])
    title = clean_title(" ".join(lines[1:])) if len(lines) > 1 else None
    return LinkMetadata(duration_sec=duration, title=title)


@dataclass(frozen=True)
class CanaryResult:
    """One metadata-only probe through the production proxy path (QA-61 fetch canary).

    ``cause`` is None on success, else one of proxy_auth / proxy_connect / youtube_bot_check /
    other. Carries no stderr: the canary reports a class, never text that could hold the
    proxy URL's credentials.
    """

    ok: bool
    cause: str | None


def _run_bounded(cmd: list[str], timeout_s: float) -> tuple[int, str, str] | None:
    """Run ``cmd`` in its OWN process group; on timeout kill the whole group (review m-7:
    yt-dlp can start a JS-runtime grandchild that a plain child kill would orphan). Returns
    (returncode, stdout, stderr), or None on timeout."""
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(Exception):
            os.killpg(proc.pid, signal.SIGKILL)
        with contextlib.suppress(Exception):
            proc.kill()
        with contextlib.suppress(Exception):
            proc.communicate(timeout=5)
        return None
    return proc.returncode, out or "", err or ""


EXITED = "exited"
STALLED = "stalled"
TIMED_OUT = "timed_out"


@dataclass(frozen=True)
class DownloadRun:
    """How one media-download subprocess ended (#320).

    ``ended``: ``exited`` (the process finished; ``returncode`` is set), ``stalled`` (no media
    byte within the first-byte deadline; process group killed) or ``timed_out`` (the overall
    ``TIMEOUT``; process group killed). ``first_byte_at``: ``time.monotonic()`` when the first
    progress line with ``downloaded_bytes > 0`` was read, else None. ``reaped``: the process
    was waited for (no zombie left behind), on every path. ``media_bytes``: the last
    ``downloaded_bytes`` yt-dlp reported (a cut run reports it once, at its end), else None.
    """

    ended: str
    returncode: int | None
    stderr: str
    first_byte_at: float | None
    reaped: bool = True
    media_bytes: int | None = None


def _kill_group(proc: subprocess.Popen) -> None:
    with contextlib.suppress(Exception):
        os.killpg(proc.pid, signal.SIGKILL)
    with contextlib.suppress(Exception):
        proc.kill()


def _run_download(
    cmd: list[str], timeout_s: float, first_byte_deadline: float | None
) -> DownloadRun:
    """Run the yt-dlp media download in its OWN process group, watching for the first byte.

    FIRST MEDIA BYTE (the definition behind ``fetch_attempts.ms_first_byte``): the first line
    yt-dlp's progress hook prints (``--progress-template download:...``) whose
    ``downloaded_bytes`` is > 0. The hook only runs for the media download itself (never for
    the webpage / player-API requests), so this is the first byte of the media response as
    yt-dlp counts it, within ~one read buffer.

    If no such line has arrived ``first_byte_deadline`` seconds after the process started,
    the whole group is killed. ``None``, or a deadline >= ``timeout_s``, means no stall cut at
    all: the overall timeout always wins a tie (review m-1). Otherwise
    the whole group is killed (yt-dlp may run an ffmpeg / JS-runtime grandchild) and the run
    is ``stalled``. Independently, the whole run is bounded by ``timeout_s`` (``timed_out``),
    as before. stdout and stderr are drained by threads so a chatty child can never block on
    a full pipe.
    """
    start = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=True,
    )
    first: list[float] = []
    received: list[int] = [0]
    err_chunks: list[str] = []

    def read_stdout() -> None:
        with contextlib.suppress(Exception):
            for line in proc.stdout:  # type: ignore[union-attr]
                m = _PROGRESS_LINE.match(line.strip())
                if m and int(m.group(1)) > 0:
                    received[0] = int(m.group(1))
                    if not first:
                        first.append(time.monotonic())

    def read_stderr() -> None:
        with contextlib.suppress(Exception):
            err_chunks.append(proc.stderr.read())  # type: ignore[union-attr]

    readers = [
        threading.Thread(target=read_stdout, daemon=True),
        threading.Thread(target=read_stderr, daemon=True),
    ]
    for t in readers:
        t.start()

    end_at = start + timeout_s
    cut = first_byte_deadline is not None
    stall_at = start + first_byte_deadline if cut else end_at  # type: ignore[operator]
    # The timeout is checked FIRST, so a deadline >= timeout_s can never report a stall: at a
    # tie, and past it, the run is timed_out (review m-1).
    ended = EXITED
    while proc.poll() is None:
        now = time.monotonic()
        if now >= end_at:
            ended = TIMED_OUT
            break
        if cut and not first and now >= stall_at:
            ended = STALLED
            break
        next_check = end_at if first or not cut else min(stall_at, end_at)
        with contextlib.suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=max(0.0, min(next_check - now, 0.25)))
    if ended != EXITED:
        _kill_group(proc)
        with contextlib.suppress(Exception):
            proc.wait(timeout=5)
    for t in readers:
        t.join(timeout=5)
    return DownloadRun(
        ended=ended,
        returncode=proc.returncode if ended == EXITED else None,
        stderr="".join(err_chunks),
        first_byte_at=first[0] if first else None,
        reaped=proc.returncode is not None,
        media_bytes=received[0] or None,
    )


def canary_probe(youtube_url: str, timeout_s: float) -> CanaryResult:
    """FULL canary: resolve ``youtube_url``'s metadata through the same path a real fetch uses
    (``_sticky_proxy_url`` + the server cookie file, review m-6), downloading no media.

    A full YouTube extraction (watch page + player API, ~0.25-0.6 MB through the proxy), so
    it runs rarely (fetch_canary: every 12 h by default); ``proxy_tunnel_probe`` is the
    frequent, ~1 KB check. Bounded by ``timeout_s`` (the whole process group is killed);
    never raises (a timeout or a failure to start is ``other``).
    """
    cmd = [sys.executable, "-m", "yt_dlp", "--simulate", "--no-warnings", "--print", "id"]
    cf = _pick_cookie_file()
    if cf:
        cmd += ["--cookies", cf]
    proxy = _sticky_proxy_url()
    if proxy:
        cmd += ["--proxy", proxy]
    # `--` ends option parsing (QA track B, B-09): the URL can never be read as a flag.
    cmd += ["--", youtube_url]
    try:
        res = _run_bounded(cmd, timeout_s)
    except Exception:  # noqa: BLE001 — a canary must never raise
        return CanaryResult(ok=False, cause=OTHER)
    if res is None:
        return CanaryResult(ok=False, cause=OTHER)
    code, out, err = res
    if code == 0 and out.strip():
        return CanaryResult(ok=True, cause=None)
    return CanaryResult(ok=False, cause=classify_fetch_failure(err, _video_id(youtube_url)))


TUNNEL_TARGET = "www.youtube.com:443"
_TUNNEL_READ_MAX = 1024


def proxy_tunnel_probe(timeout_s: float, proxy_url: str | None = None) -> CanaryResult | None:
    """QUICK canary (review B-2): can our proxy open a tunnel to YouTube with our credentials?

    Opens one TCP connection to the proxy from ``_sticky_proxy_url()`` (the same credentials
    and sticky-session form a real fetch uses), sends ``CONNECT www.youtube.com:443`` with
    ``Proxy-Authorization``, reads at most 1 KB of the reply and closes WITHOUT any TLS to
    YouTube. Roughly 0.5-1 KB on the wire. 200 -> ok; 407 -> proxy_auth; any other status,
    a connect/DNS error, a reset, a close or a timeout -> proxy_connect.

    None when no proxy is configured (nothing to check), or for a proxy scheme this cannot
    speak (socks*). Never raises; never returns or logs any part of the URL.
    """
    proxy = proxy_url if proxy_url is not None else _sticky_proxy_url()
    if not proxy:
        return None
    try:
        parts = urlsplit(proxy)
        scheme = (parts.scheme or "http").lower()
        if scheme not in ("http", "https") or not parts.hostname:
            return None
        port = parts.port or (443 if scheme == "https" else 80)
        lines = [f"CONNECT {TUNNEL_TARGET} HTTP/1.1", f"Host: {TUNNEL_TARGET}"]
        if parts.username is not None:
            creds = f"{unquote(parts.username)}:{unquote(parts.password or '')}"
            lines.append("Proxy-Authorization: Basic " + base64.b64encode(creds.encode()).decode())
        request = ("\r\n".join(lines) + "\r\n\r\n").encode()
    except Exception:  # noqa: BLE001 — a malformed PROXY_URL is a connect-class failure
        return CanaryResult(ok=False, cause=PROXY_CONNECT)
    # ONE deadline for the whole probe (QA-65, review R-2): connect, TLS to an https proxy,
    # send and every read. A per-call timeout let a proxy that trickles a byte at a time
    # hold the canary thread for ~1024 x timeout_s.
    deadline = time.monotonic() + timeout_s

    def remaining() -> float:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("proxy tunnel probe deadline")
        return left

    try:
        with socket.create_connection((parts.hostname, port), timeout=remaining()) as raw:
            raw.settimeout(remaining())
            sock = raw
            if scheme == "https":
                sock = ssl.create_default_context().wrap_socket(raw, server_hostname=parts.hostname)
            sock.settimeout(remaining())
            sock.sendall(request)
            buf = b""
            while b"\r\n" not in buf and len(buf) < _TUNNEL_READ_MAX:
                sock.settimeout(remaining())
                chunk = sock.recv(_TUNNEL_READ_MAX - len(buf))
                if not chunk:
                    break
                buf += chunk
    except Exception:  # noqa: BLE001 — refused, DNS, reset, timeout: the proxy is not usable
        return CanaryResult(ok=False, cause=PROXY_CONNECT)
    status = buf.split(b"\r\n", 1)[0].split()
    code = status[1] if len(status) >= 2 and status[0].startswith(b"HTTP/") else b""
    if code == b"200":
        return CanaryResult(ok=True, cause=None)
    if code == b"407":
        return CanaryResult(ok=False, cause=PROXY_AUTH)
    return CanaryResult(ok=False, cause=PROXY_CONNECT)


def fetch_audio_file(youtube_url: str) -> str:
    """Download audio via yt-dlp; return a local .wav path or raise a typed error."""
    # One sticky-session proxy string for this WHOLE attempt (live-check + the actual
    # download) — see _sticky_proxy_url(). A retry (download_audio(), __init__.py)
    # calls this function again, generating a fresh session/IP each time.
    begin_attempt()
    stall_cut = _take_stall_cut()
    probed = _take_probe_proxy()
    proxy = probed or _sticky_proxy_url()
    if probed:
        log_structured("INFO", "ytdlp_reused_probe_exit")
    _record_session(proxy)
    try:
        _reject_if_live(youtube_url, proxy)
    except DownloadBlockedError:
        # Review B-1 (#320) applies here too: only an attempt with another one after it
        # (``stall_cut``) is failed on the live check alone. The final attempt runs the
        # download exactly as before, so the fast fail can never cost the last chance.
        if stall_cut:
            raise
    tmpdir = tmpdirs.mkdtemp(prefix="sl_ytdlp_")
    # Invoke via `python -m yt_dlp` rather than a bare `yt-dlp` — the worker's venv
    # puts the console-script on .venv/bin, which isn't guaranteed to be on PATH for
    # every process manager that launches this worker (found via the R2 staging test:
    # a bare "yt-dlp" subprocess call raised FileNotFoundError under PM2). `-m` always
    # resolves relative to whichever interpreter is running this file.
    cmd = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--no-playlist",
        "-x",
        "--audio-format",
        "wav",
        "-o",
        f"{tmpdir}/%(id)s.%(ext)s",
        # #320: one stdout line per progress-hook call, so the first media byte can be seen
        # while the download runs (see _run_download).
        "--newline",
        "--progress-template",
        f"download:{_PROGRESS_MARK} %(progress.downloaded_bytes)s",
        # Review m-2: _reject_if_live fails open, and a live stream reaching the download
        # would be fetched by ffmpeg with no progress hook -- it must never look like a
        # stall. yt-dlp refuses it here instead and exits 101 (mapped below).
        "--break-match-filters",
        "!is_live",
    ]
    # #491: a video longer than the cap is cut AT DOWNLOAD (see download_trim_sec) to its
    # first ``trim_sec`` seconds. It stays ONE yt-dlp run with the SAME ``--proxy`` string:
    # yt-dlp hands that string to its ffmpeg sub-download (as http_proxy), and the sticky
    # session id lives in the string, so every request of the attempt keeps one exit IP.
    # pipeline._trim_link_source still measures (and, if it overshot, re-cuts) the result.
    trim_sec = download_trim_sec()
    if trim_sec is not None and not _declared(None) and not stall_cut:
        # #511 R1 B1: for an UNKNOWN length the cut is used only on attempts that have another
        # attempt after them. The FINAL one is the pre-#511 full fetch with the flat TIMEOUT,
        # so a normal song whose probe failed can never do worse than before, while the
        # section path is still unproven through the proxy. A known >36-min video is cut on
        # every attempt, as since #504.
        trim_sec = None
    if trim_sec is not None and _cut_failed() and bound_is_fit():
        # Fallback: the cut itself failed on this song (not a YouTube block, which hits both ways
        # the same), so the rest of its attempts fetch in full, for a video short enough to fit.
        trim_sec = None
    if trim_sec is not None:
        cmd += ["--download-sections", f"*0-{trim_sec:g}"]
    cf = _pick_cookie_file()
    if cf:
        cmd += ["--cookies", cf]
    if proxy:
        cmd += ["--proxy", proxy]
    # `--` ends option parsing (QA track B, B-09): the URL can never be read as a flag.
    cmd += ["--", youtube_url]

    # #491: ffmpeg's section download reports no progress until it ends, so it is never
    # first-byte cut (it would always look stalled). Its bound is attempt_timeout_s(), which is
    # the ceiling for such a video, and bound_is_fit() is False for it: a timeout stays
    # DOWNLOAD_TIMEOUT exactly as before (no new refund route).
    deadline = first_byte_deadline_s() if stall_cut and trim_sec is None else None
    left = song_time_left()
    if deadline is not None and left is not None and left < deadline + MIN_ATTEMPT_S + 5:
        deadline = None  # no time for another attempt after a stall: let this one run
    # #511: a cut run always gets the ceiling. For a known >36-min video attempt_timeout_s()
    # already is the ceiling; for an unknown length it would be the flat TIMEOUT, too short
    # for the extraction of a long video plus a section download that shows no progress.
    # A cut run of a video whose full fetch would fit gets CUT_TIMEOUT_S.
    if trim_sec is None:
        full_bound = attempt_timeout_s()
    else:
        full_bound = max(float(TIMEOUT), CUT_TIMEOUT_S if bound_is_fit() else TIMEOUT_CEILING_S)
    # Never past this song's fetch time (see SONG_BUDGET_ENV).
    keep_s = FINAL_ATTEMPT_RESERVE_S if stall_cut and trim_sec is not None else 0.0
    timeout_s = _bounded_by_song(full_bound, keep_s)
    # Not ours: a cut run (it shows no progress, so nothing says media was flowing), and a video
    # over the cap whose run was shortened by the song's fetch time (no refund for over length).
    over_cap = _declared(None) > (getattr(_attempt, "max_sec", None) or math.inf)
    ours_if_cut = bound_is_fit() and trim_sec is None and not (over_cap and timeout_s < full_bound)
    r = _run_download(cmd, timeout_s, deadline)
    log_structured(
        "INFO",
        "ytdlp_media_run",
        path="full" if trim_sec is None else "cut",
        declared_sec=round(_declared(None), 1) or None,
        ended=r.ended,
        returncode=r.returncode,
        media_bytes=r.media_bytes,
        timeout_s=round(timeout_s, 1),
    )
    if r.first_byte_at is not None:
        _attempt.ms_first_byte = max(0, int((r.first_byte_at - _attempt.t0) * 1000))

    if r.ended == STALLED:
        # No media byte inside the deadline: this exit is dead for media. Cut now and let the
        # retry loop rotate to a fresh exit, instead of waiting out TIMEOUT (#320). With a
        # proxy it is OUR exit that failed us (FETCH_PROXY_FAILED: retried, allowance given
        # back if it is the final error). Direct, there is no exit to blame: DOWNLOAD_TIMEOUT.
        # Nothing from stderr is logged here: a stall says nothing the deadline does not.
        log_structured("WARN", "ytdlp_first_byte_stall", deadline_s=deadline, proxied=bool(proxy))
        if proxy:
            raise FetchProxyFailedError(FIRST_BYTE_STALL)
        raise DownloadTimeoutError("yt-dlp: no first byte", failure_reason=FIRST_BYTE_STALL)
    if r.ended == TIMED_OUT:
        _attempt.cut_failed = trim_sec is not None or _cut_failed()
        # The final attempt is never cut (B-1): if it never got a byte, it fails exactly as
        # before (DOWNLOAD_TIMEOUT), with the stall recorded as the reason for observability.
        # A cut-at-download run shows no progress by design: not a first-byte stall (#491).
        stalled = r.first_byte_at is None and trim_sec is None
        if proxy and not stalled and ours_if_cut:
            # QK-1: media was flowing and a bound sized for this video's declared length cut
            # it -- ours, not the user's. Retried like proxy_connect; as a final error the
            # allowance is given back (OUR_FAULT). A ceiling-capped or unknown-length bound
            # falls through to DOWNLOAD_TIMEOUT (review F1: no refund for over length).
            log_structured("WARN", "ytdlp_download_timeout", timeout_s=timeout_s, proxied=True)
            raise FetchProxyFailedError(DOWNLOAD_TIMEOUT_CAUSE)
        raise DownloadTimeoutError(
            "yt-dlp timed out", failure_reason=FIRST_BYTE_STALL if stalled else None
        )
    if r.returncode == _YTDLP_REJECTED_BY_FILTER:
        raise LiveStreamNotSupportedError("is_live=True (download filter)")

    if r.returncode != 0:
        # Redact BEFORE cutting (QA-65, review R-3): a cut that lands mid-password leaves a
        # fragment no pattern can recognise.
        safe_err = redact_tail(r.stderr or "", 1000)
        log_structured("ERROR", "ytdlp_failed", stderr=safe_err)
        proxy_cause = proxy_failure_cause(r.stderr, _video_id(youtube_url)) if proxy else None
        if proxy_cause:
            raise FetchProxyFailedError(proxy_cause)
        lower = (r.stderr or "").lower()
        for kw, exc_cls in _STDERR_MAP:
            if kw in lower:
                raise exc_cls(f"yt-dlp: {kw}")
        _attempt.cut_failed = trim_sec is not None or _cut_failed()
        raise DownloadBlockedError("yt-dlp download failed")

    for f in os.listdir(tmpdir):
        if f.endswith(".wav"):
            return os.path.join(tmpdir, f)
    _attempt.cut_failed = trim_sec is not None or _cut_failed()
    raise DownloadBlockedError("yt-dlp produced no output")
