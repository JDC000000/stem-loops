"""Ask YouTube for a song's name when the download's own metadata probe did not give one (30B item 1).

THE PROBLEM. ``ytdlp_client.probe_metadata`` runs once per song, through one residential exit.
When YouTube blocks that exit the probe yields nothing, a later attempt still downloads the
song, and the title is never asked for again: 85 of the 128 finished link songs in production
on 2026-12-22 had ``jobs.title`` NULL, and the library showed "YouTube song" for each.

THE LOOKUP. YouTube's public oEmbed endpoint answers a few hundred bytes of JSON with the
video's title. It needs no key, no cookies and no media request. It is asked directly first; only
when YouTube refuses this machine is it asked once more through the download proxy, so a normal
lookup uses no proxy traffic.

SAFETY. The host is a constant and only an 11-character video id goes into the query, so a stored
link can never steer the request elsewhere. Redirects are not followed, the body is capped, and
both the connection and the reading are bounded in time. The answer is a stranger's text: it goes through
``titles.clean_title`` like every other title. Nothing here raises, and no log line carries a
title, a link or the proxy string.

TWO CALLERS: ``pipeline`` for the song in hand, and the background pass below for finished songs
that never got a name.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from dataclasses import dataclass

import httpx
import psycopg

from . import fetch_canary
from .cleanup import PURGED_MARKER, RETAINED_UNTIL_SQL
from .downloader import ytdlp_client
from .logger import log_structured
from .shutdown import drain
from .titles import clean_title

OEMBED_URL = "https://www.youtube.com/oembed"
REQUEST_TIMEOUT_S = 4.0  # per connect and per read
CALL_BUDGET_S = 6.0  # a slow, dripping body is cut here (checked after every chunk)
# The two budgets above do not cover slow response headers or name resolution, so a caller with
# a song waiting (pipeline) stops waiting here, whatever the network does.
LOOKUP_WALL_S = 20.0
MAX_BODY_BYTES = 64 * 1024
# ``video_is_gone`` runs inside a download, which holds the one-at-a-time gate: no answer by then
# means "not known to be gone", and the song carries on.
GONE_WALL_S = 12.0
_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")

FOUND = "found"
NO_TITLE = "no_title"  # YouTube answered: this video has no public title (removed, private, ...)
REFUSED = "refused"  # YouTube, or the way to it, turned THIS machine away: worth another route


@dataclass(frozen=True)
class Lookup:
    outcome: str
    title: str | None = None


def _client(proxy: str | None) -> httpx.Client:
    return httpx.Client(
        follow_redirects=False, timeout=REQUEST_TIMEOUT_S, trust_env=False, proxy=proxy or None
    )


def _ask(video_id: str, proxy: str | None) -> Lookup:
    """One bounded request. Never raises."""
    started = time.monotonic()
    params = {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"}
    try:
        with _client(proxy) as client, client.stream("GET", OEMBED_URL, params=params) as r:
            # 400 bad id, 401 not embeddable or private, 404 removed: about the video, so
            # another route gets the same answer. Anything else but 200 is about us.
            if r.status_code in (400, 401, 404):
                return Lookup(NO_TITLE)
            if r.status_code != 200:
                return Lookup(REFUSED)
            body = b""
            for chunk in r.iter_bytes():
                body += chunk
                if len(body) > MAX_BODY_BYTES or time.monotonic() - started > CALL_BUDGET_S:
                    return Lookup(REFUSED)
        data = json.loads(body)
    except Exception:  # noqa: BLE001 - a name is cosmetic; the text could hold the proxy string
        return Lookup(REFUSED)
    title = clean_title(data.get("title")) if isinstance(data, dict) else None
    return Lookup(FOUND, title) if title else Lookup(NO_TITLE)


def lookup_title(youtube_url: str | None) -> Lookup:
    """The video's public title: asked directly, then once through the download proxy if refused."""
    video_id = ytdlp_client._video_id(youtube_url or "")
    if not video_id or not _VIDEO_ID.fullmatch(video_id):
        return Lookup(NO_TITLE)
    result = _ask(video_id, None)
    if result.outcome == REFUSED:
        try:
            proxy = ytdlp_client._sticky_proxy_url()
        except Exception:  # noqa: BLE001 - a malformed proxy setting costs the name, not the song
            proxy = None
        if proxy:
            result = _ask(video_id, proxy)
    return result


def _status(video_id: str) -> int | None:
    """What oEmbed answers for this video, asked directly; no body is read. None: no answer."""
    params = {"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"}
    try:
        with _client(None) as client, client.stream("GET", OEMBED_URL, params=params) as r:
            return r.status_code
    except Exception:  # noqa: BLE001 - no answer is not an answer about the video
        return None


def video_is_gone(video_id: str) -> bool:
    """True only when YouTube says twice that this video does not exist AND, asked the same way
    in between, says that a video known to exist does. So one odd answer, a refusal of this
    machine, or a change to the endpoint never reads as a missing video. 401 and 403 (private, or
    no embedding allowed) are not "gone": some of those videos play. Never uses the proxy, never
    takes longer than ``GONE_WALL_S``, never raises."""
    known = fetch_canary.canary_video_id()
    if not _VIDEO_ID.fullmatch(video_id) or video_id == known:
        return False
    answer: list[bool] = []

    def ask() -> None:
        no = (400, 404)
        answer.append(_status(video_id) in no and _status(known) == 200 and _status(video_id) in no)

    try:
        # A daemon: httpx's own limits do not cover slow headers or name resolution.
        asking = threading.Thread(target=ask, name="video-gone", daemon=True)
        asking.start()
        asking.join(GONE_WALL_S)
    except RuntimeError:  # no thread to be had
        return False
    return answer == [True]


# ------------------------------------------------------------------ finished songs with no name

FIRST_PASS_DELAY_S = 60.0  # let a fresh worker pick up waiting songs first
PASS_INTERVAL_S = 6 * 3600.0
PACE_S = 1.0  # one song a second
BATCH = 500
# YouTube refusing this many in a row means it is refusing us: stop, and try at the next pass.
MAX_REFUSED_IN_A_ROW = 5

# Only a FINISHED YouTube song that still has its link, has no title, and that the cleanup has
# neither blanked nor is entitled to (the same rule as pipeline._RECORD_TITLE_SQL). The write
# repeats every condition, so a song deleted, swept or named between the read and the write is
# left alone. (Jon, 2026-12-22, JON 30B-PRODUCT: "only where it is empty".)
_UNNAMED_SQL = (
    "title IS NULL AND status = 'done' AND input_kind = 'youtube' "
    "AND COALESCE(youtube_url, '') <> '' AND client_ip_hash IS DISTINCT FROM %s "
    f"AND {RETAINED_UNTIL_SQL} > now()"
)
_SELECT_SQL = (
    f"SELECT id::text, youtube_url FROM jobs WHERE {_UNNAMED_SQL} "
    f"ORDER BY created_at DESC LIMIT {BATCH}"
)
_NAME_SQL = f"UPDATE jobs SET title = %s WHERE id = %s AND {_UNNAMED_SQL}"

_no_title: set[str] = set()  # job ids YouTube has no name for; not asked again by this process
_refused: set[str] = set()  # job ids refused before: asked after the others at the next pass
_thread: threading.Thread | None = None
_start_lock = threading.Lock()


def _db():
    return psycopg.connect(os.environ["DATABASE_URL"])


def enabled() -> bool:
    return (
        os.environ.get("ALLOW_YOUTUBE_INPUT", "").lower() == "true"
        and os.environ.get("STUB_MODE", "").lower() != "true"
        and os.environ.get("TITLE_BACKFILL", "").strip().lower() not in ("off", "false", "0")
        and bool(os.environ.get("DATABASE_URL"))
    )


def name_finished_songs(sleep=time.sleep) -> dict:
    """One pass over the unnamed finished songs, newest first. Returns the counts it logs."""
    with _db() as c:
        rows = c.execute(_SELECT_SQL, (PURGED_MARKER,)).fetchall()
    # Stable, so newest first within each half: songs YouTube keeps refusing cannot fill the
    # front of every pass and stop it before the older songs are asked for.
    rows.sort(key=lambda row: row[0] in _refused)
    counts = {"unnamed": len(rows), "named": 0, "no_title": 0, "refused": 0}
    refused_in_a_row = 0
    for job_id, url in rows:
        if drain.requested:
            break
        if job_id in _no_title:
            counts["no_title"] += 1
            continue
        found = lookup_title(url)
        if found.outcome == REFUSED:
            counts["refused"] += 1
            refused_in_a_row += 1
            _refused.add(job_id)
            if refused_in_a_row >= MAX_REFUSED_IN_A_ROW:
                break
        else:
            refused_in_a_row = 0
            if found.title:
                with _db() as c:
                    cur = c.execute(_NAME_SQL, (found.title, job_id, PURGED_MARKER))
                    counts["named"] += cur.rowcount
            else:
                _no_title.add(job_id)
                counts["no_title"] += 1
        sleep(PACE_S)
    log_structured("INFO", "title_backfill_pass", **counts)
    return counts


def _loop() -> None:
    time.sleep(FIRST_PASS_DELAY_S)
    while not drain.requested:
        try:
            name_finished_songs()
        except Exception as exc:  # noqa: BLE001 - a DB blip must not end the thread
            log_structured("WARN", "title_backfill_failed", error=type(exc).__name__)
        time.sleep(PASS_INTERVAL_S)


def start_title_backfill() -> threading.Thread | None:
    """Start the background pass once per process, on a daemon thread. Returns at once."""
    global _thread
    if not enabled():
        return None
    with _start_lock:
        if _thread is not None and _thread.is_alive():
            return _thread
        _thread = threading.Thread(target=_loop, name="title-backfill", daemon=True)
        _thread.start()
        return _thread
