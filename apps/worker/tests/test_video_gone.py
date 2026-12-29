"""A link to a video that does not exist says so at once, and the self-check asks again.

Offline: yt-dlp and YouTube's oEmbed are faked at the seams the other fetch tests use. No test
here may reach the network or the proxy.
"""

from __future__ import annotations

import threading
import time
import types

import httpx
import pytest

from worker import downloader, fetch_canary, job_failure, title_lookup
from worker.downloader import fetch_gates, ytdlp_client
from worker.errors import (
    DownloadBlockedError,
    DownloadTimeoutError,
    FetchProxyFailedError,
    VideoGoneError,
)

GONE = "dQw4w9WgXcQ"
URL = f"https://www.youtube.com/watch?v={GONE}"
KNOWN = fetch_canary.DEFAULT_CANARY_YOUTUBE_ID
JOB = "00000000-0000-4000-8000-0000000d3009"


@pytest.fixture
def oembed(monkeypatch):
    """``answers``: video id -> status, or an exception. ``asked``: (video id, proxy) in order."""
    box = types.SimpleNamespace(answers={GONE: 404, KNOWN: 200}, asked=[], requests=[])

    def client(proxy):
        def handle(request):
            vid = request.url.params["url"].rsplit("=", 1)[1]
            box.asked.append((vid, proxy))
            box.requests.append(request)
            answer = box.answers[vid]
            if isinstance(answer, list):  # one after the other
                answer = answer.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return httpx.Response(answer)

        return httpx.Client(transport=httpx.MockTransport(handle), follow_redirects=False)

    monkeypatch.setattr(title_lookup, "_client", client)
    return box


@pytest.fixture
def rig(monkeypatch, oembed):
    """``errors``: what each yt-dlp attempt raises; past the end it downloads."""
    box = types.SimpleNamespace(
        errors=[DownloadBlockedError("x")] * 9, fetches=0, burst=[], oembed=oembed
    )
    box.probe = ytdlp_client.LinkMetadata(duration_sec=None, title=None)

    def fetch(_url):
        box.fetches += 1
        if box.fetches <= len(box.errors):
            raise box.errors[box.fetches - 1]
        return "/tmp/song.wav"

    monkeypatch.setattr(ytdlp_client, "fetch_audio_file", fetch)
    monkeypatch.setattr(ytdlp_client, "probe_metadata", lambda *_a, **_k: box.probe)
    monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", 3)
    monkeypatch.setattr(downloader, "YTDLP_RETRY_DELAY_S", 0)
    monkeypatch.setattr(fetch_gates, "is_blocklisted", lambda _v: False)
    monkeypatch.setattr(fetch_gates, "fetch_paused", lambda: None)
    monkeypatch.setattr(fetch_gates, "cobalt_allowed", lambda: False)
    monkeypatch.setattr(fetch_gates, "log_attempt", lambda **_k: None)
    monkeypatch.setattr(
        downloader.burst_detector, "record_failure", lambda code, vid: box.burst.append(code)
    )
    return box


def fetch_error(meta=None):
    with pytest.raises(Exception) as ei:  # noqa: PT011 - the tests read the type
        downloader.download_audio(URL, JOB, 300.0, meta=meta)
    return ei.value


# ---------------------------------------------------------------- is the video gone?


@pytest.mark.parametrize(
    ("answer", "known", "gone"),
    [
        (404, 200, True),
        (400, 200, True),
        (401, 200, False),  # private, or no embedding allowed: some of those play
        (403, 200, False),
        (429, 200, False),
        (500, 200, False),
        (200, 200, False),
        (404, 404, False),  # the endpoint changed, or we are refused with a 404
        (404, 429, False),
        (404, 302, False),
        (404, 204, False),
        ([404, 200], 200, False),  # one odd answer
        (404, httpx.ConnectError("x"), False),
        (httpx.ConnectError("x"), 200, False),
    ],
)
def test_gone_needs_a_no_for_this_video_and_a_yes_for_a_known_one(oembed, answer, known, gone):
    oembed.answers = {GONE: answer, KNOWN: known}
    assert title_lookup.video_is_gone(GONE) is gone
    assert all(proxy is None for _vid, proxy in oembed.asked)


def test_what_is_asked_and_where(oembed):
    assert title_lookup.video_is_gone(GONE) is True
    seen = [
        (r.method, r.url.scheme, r.url.host, r.url.path, dict(r.url.params))
        for r in oembed.requests
    ]
    assert seen == [
        (
            "GET",
            "https",
            "www.youtube.com",
            "/oembed",
            {"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"},
        )
        for vid in (GONE, KNOWN, GONE)
    ]


def test_the_known_video_is_the_configured_one(oembed, monkeypatch):
    monkeypatch.setenv("CANARY_YOUTUBE_ID", "abcdefghijk")
    oembed.answers["abcdefghijk"] = 200
    assert title_lookup.video_is_gone("abcdefghijk") is False
    assert oembed.asked == []
    assert title_lookup.video_is_gone(GONE) is True
    assert [vid for vid, _p in oembed.asked] == [GONE, "abcdefghijk", GONE]


def test_a_lookup_that_never_ends_does_not_hold_the_song(monkeypatch):
    assert title_lookup.GONE_WALL_S == 12.0
    monkeypatch.setattr(title_lookup, "GONE_WALL_S", 0.1)
    let_go = threading.Event()
    monkeypatch.setattr(title_lookup, "_status", lambda _v: let_go.wait(20) and None)
    started = time.monotonic()
    assert title_lookup.video_is_gone(GONE) is False
    assert time.monotonic() - started < 5
    asking = [t for t in threading.enumerate() if t.name == "video-gone"]
    assert [t.daemon for t in asking] == [True]  # it can never hold up a shutdown
    let_go.set()
    for t in asking:  # over before the next test puts the real lookup back
        t.join(5)
        assert not t.is_alive()


def test_without_a_thread_the_song_carries_on(oembed, monkeypatch):
    def no_thread(_self):
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threading.Thread, "start", no_thread)
    assert title_lookup.video_is_gone(GONE) is False
    assert oembed.asked == []


def test_the_known_video_and_a_bad_id_are_never_asked_about(oembed):
    assert title_lookup.video_is_gone(KNOWN) is False
    assert title_lookup.video_is_gone("short") is False
    assert oembed.asked == []


# ---------------------------------------------------------------- the download


@pytest.mark.parametrize("first", [DownloadBlockedError("x"), DownloadTimeoutError("x")])
def test_a_missing_video_stops_after_one_attempt(rig, first):
    rig.errors[0] = first
    err = fetch_error()
    assert type(err) is VideoGoneError
    assert rig.fetches == 1
    assert [vid for vid, _p in rig.oembed.asked] == [GONE, KNOWN, GONE]
    assert rig.burst == []  # not a sign of an outage
    assert err.error_code == "DOWNLOAD_BLOCKED"  # so the give-back rule is the one it was
    assert err.error_code in job_failure.LINK_GIVEBACK_CODES


def test_a_video_that_exists_keeps_every_attempt_and_is_asked_about_once(rig):
    rig.oembed.answers[GONE] = 200
    err = fetch_error()
    assert type(err) is DownloadBlockedError
    assert rig.fetches == 3
    assert [vid for vid, _p in rig.oembed.asked] == [GONE]
    assert rig.burst == ["DOWNLOAD_BLOCKED"]


@pytest.mark.parametrize("probe", [(200.0, None), (None, "Lucky Ticket")])
def test_a_video_the_probe_saw_is_not_asked_about(rig, probe):
    rig.probe = ytdlp_client.LinkMetadata(duration_sec=probe[0], title=probe[1])
    assert type(fetch_error()) is DownloadBlockedError
    assert rig.fetches == 3 and rig.oembed.asked == []


def test_without_a_length_limit_there_is_no_probe_and_the_video_is_asked_about(rig):
    with pytest.raises(VideoGoneError):
        downloader.download_audio(URL, JOB)


def test_our_own_proxy_failing_does_not_ask(rig):
    rig.errors = [FetchProxyFailedError("proxy_connect")] * 3
    assert type(fetch_error()) is FetchProxyFailedError
    assert rig.oembed.asked == []


def test_a_song_that_downloads_first_time_asks_nothing(rig):
    rig.errors = []
    assert downloader.download_audio(URL, JOB, 300.0) == ("/tmp/song.wav", "ytdlp")
    assert rig.oembed.asked == []


def test_a_missing_video_during_an_outage_is_not_called_our_outage(rig, monkeypatch):
    monkeypatch.setattr(fetch_canary, "outage_confirmed", lambda: "proxy")
    assert type(fetch_error()) is VideoGoneError


# ---------------------------------------------------------------- the self-check asks again


def test_the_pause_between_exits():
    assert fetch_canary.FULL_CHECK_PAUSE_S == 2.0


def result(cause):
    return ytdlp_client.CanaryResult(ok=cause is None, cause=cause)


@pytest.fixture
def probes(monkeypatch):
    box = types.SimpleNamespace(script=[], asked=0, pauses=[])

    def probe(_url, _timeout):
        box.asked += 1
        return result(box.script[box.asked - 1])

    monkeypatch.setattr(ytdlp_client, "canary_probe", probe)
    monkeypatch.setattr(fetch_canary, "time", types.SimpleNamespace(sleep=box.pauses.append))
    monkeypatch.setattr(fetch_canary, "_send", lambda *a: None)
    return box


WALL = ytdlp_client.YOUTUBE_BOT_CHECK


@pytest.mark.parametrize(
    ("script", "asked", "cause"),
    [
        ([None], 1, None),
        ([WALL, WALL, None], 3, None),
        ([WALL] * 5 + [None], 6, None),
        ([WALL] * 6 + [None], 6, WALL),
        (["proxy_auth", None], 1, "proxy_auth"),
        ([WALL, "other", None], 2, "other"),
    ],
)
def test_the_self_check_asks_again_only_past_a_bot_wall(probes, script, asked, cause):
    probes.script = script
    state = fetch_canary.run_full_check()["youtube"]
    assert (state["ok"], state["cause"]) == (cause is None, cause)
    assert probes.asked == asked
    assert probes.pauses == [fetch_canary.FULL_CHECK_PAUSE_S] * (asked - 1)


def test_a_song_that_downloads_clears_a_failed_self_check(rig, monkeypatch):
    monkeypatch.setenv("FETCH_CANARY_INTERVAL_SECONDS", "900")
    fetch_canary.run_full_check(lambda: result(WALL))
    assert fetch_canary.outage_confirmed() == "youtube"
    rig.errors = []
    downloader.download_audio(URL, JOB, 300.0)
    assert fetch_canary.canary_state()["youtube"]["ok"] is True
    assert fetch_canary.outage_confirmed() is None


def test_a_song_changes_nothing_when_the_self_check_did_not_fail(rig, monkeypatch):
    recorded = []
    monkeypatch.setattr(fetch_canary, "_record", lambda *a: recorded.append(a))
    rig.errors = []
    downloader.download_audio(URL, JOB, 300.0)
    assert recorded == []
    assert fetch_canary.canary_state()["youtube"]["ok"] is None


def test_a_song_that_downloaded_is_kept_when_clearing_the_check_fails(rig, monkeypatch):
    fetch_canary.run_full_check(lambda: result(WALL))

    def boom(*_a):
        raise RuntimeError("x")

    monkeypatch.setattr(fetch_canary, "_record", boom)
    rig.errors = []
    assert downloader.download_audio(URL, JOB, 300.0) == ("/tmp/song.wav", "ytdlp")


def test_a_song_from_the_other_fetcher_says_nothing_about_youtube(monkeypatch):
    fetch_canary.run_full_check(lambda: result(WALL))
    monkeypatch.setattr(downloader, "_fetch", lambda *_a: ("https://x/y", "cobalt"))
    monkeypatch.setattr(fetch_gates, "is_blocklisted", lambda _v: False)
    monkeypatch.setattr(fetch_gates, "fetch_paused", lambda: None)
    downloader.download_audio(URL, JOB, 300.0)
    assert fetch_canary.canary_state()["youtube"]["ok"] is False
