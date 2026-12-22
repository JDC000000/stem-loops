"""Draft (29B, 2026-12-22, YouTube reliability plan): the first download attempt reuses the exit
the metadata probe just proved, and a bot check in the live check fails the attempt at once."""

from __future__ import annotations

import subprocess

import pytest

from worker.downloader import ytdlp_client
from worker.errors import DownloadBlockedError, LiveStreamNotSupportedError

URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
BOT = "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot."


@pytest.fixture(autouse=True)
def _clean():
    ytdlp_client.clear_probe_proxy()
    yield
    ytdlp_client.clear_probe_proxy()


def _run(rc: int, out: str = "", err: str = ""):
    return lambda cmd, **kw: subprocess.CompletedProcess(cmd, rc, out, err)


# ------------------------------- probe -> attempt 1 handoff -------------------------------


def test_a_successful_probe_hands_its_exit_to_one_attempt(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-aaaa_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "200\nSong\n"))
    ytdlp_client.probe_metadata(URL)
    assert ytdlp_client._take_probe_proxy() == "http://u:p_session-aaaa_x@h:1"
    assert ytdlp_client._take_probe_proxy() is None, "consumed: attempt 2+ roll fresh exits"


@pytest.mark.parametrize("rc", [1, 2])
def test_a_failed_probe_hands_over_nothing(monkeypatch: pytest.MonkeyPatch, rc: int):
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-bbbb_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(rc, "", BOT))
    ytdlp_client.probe_metadata(URL)
    assert ytdlp_client._take_probe_proxy() is None


def test_a_timed_out_probe_hands_over_nothing(monkeypatch: pytest.MonkeyPatch):
    def boom(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, 15)

    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-cccc_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", boom)
    ytdlp_client.probe_metadata(URL)
    assert ytdlp_client._take_probe_proxy() is None


def test_a_new_probe_clears_an_older_jobs_exit(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-old1_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "200\n"))
    ytdlp_client.probe_metadata(URL)
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    ytdlp_client.probe_metadata(URL)
    assert ytdlp_client._take_probe_proxy() is None


def test_no_proxy_configured_hands_over_nothing(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "PROXY_URL", "")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "200\n"))
    ytdlp_client.probe_metadata(URL)
    assert ytdlp_client._take_probe_proxy() is None


def test_fetch_audio_file_uses_the_probed_exit_then_fresh_ones(
    monkeypatch: pytest.MonkeyPatch, tmp_path
):
    used: list[str] = []
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", lambda url, proxy: used.append(proxy))

    class Stop(Exception):
        pass

    def stop(*a, **kw):
        raise Stop

    monkeypatch.setattr(ytdlp_client.tmpdirs, "mkdtemp", stop)
    ytdlp_client._attempt.probe_proxy = "http://u:p_session-probe_x@h:1"
    for _ in range(2):
        with pytest.raises(Stop):
            ytdlp_client.fetch_audio_file(URL)
    assert used == ["http://u:p_session-probe_x@h:1", "http://u:p_session-fresh_x@h:1"]


def test_downloader_fetch_clears_a_stale_exit_when_it_does_not_probe():
    import inspect

    from worker import downloader

    src = inspect.getsource(downloader._fetch)
    assert src.index("clear_probe_proxy()") < src.index(
        "probe_metadata("
    ), "cleared before any probe"


# --------------------------------- live check fast fail ---------------------------------


def test_bot_check_in_the_live_check_fails_the_attempt_now(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    with pytest.raises(DownloadBlockedError):
        ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_bot_check_is_ignored_when_cookies_are_configured(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "_pick_cookie_file", lambda: "/cookies/a.txt")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")  # proceeds to download


@pytest.mark.parametrize(
    "err",
    [
        "ERROR: Unable to connect to proxy: Tunnel connection failed: 407 Proxy Authentication Required",
        "ERROR: [youtube] x: Video unavailable",
        "ERROR: something else",
        "",
    ],
)
def test_other_live_check_failures_still_fail_open(monkeypatch: pytest.MonkeyPatch, err: str):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", err))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_a_video_id_spelling_bot_words_is_not_a_bot_check(monkeypatch: pytest.MonkeyPatch):
    url = "https://www.youtube.com/watch?v=not-a-bot12"
    monkeypatch.setattr(
        ytdlp_client.subprocess, "run", _run(1, "", "ERROR: [youtube] not-a-bot12: nope")
    )
    ytdlp_client._reject_if_live(url, "http://u:p@h:1")


def test_live_stream_still_rejected(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "True\n"))
    with pytest.raises(LiveStreamNotSupportedError):
        ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


# ------------------------------- R1 (fable) additions -------------------------------

PROXY_DOWN = (
    "ERROR: [youtube] dQw4w9WgXcQ: Unable to download webpage: ('Unable to connect to proxy', "
    "OSError('Tunnel connection failed: 502 Bad Gateway'))"
)
SECRET = "http://user:s3cr3tpw_session-abcd1234_lifetime-2m@geo.iproyal.com:12321"


@pytest.mark.parametrize(
    "err",
    [
        PROXY_DOWN,
        "ERROR: [youtube] dQw4w9WgXcQ: ConnectionResetError(104, 'Connection reset by peer')",
        PROXY_DOWN + "\n" + BOT,  # a proxy failure wins over bot words, as in the download
    ],
)
def test_a_proxy_failure_in_the_live_check_is_never_reported_as_blocked(
    monkeypatch: pytest.MonkeyPatch, err: str
):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", err))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_a_live_check_that_exited_0_never_raises_blocked(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "False\n", BOT))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_the_live_check_block_never_carries_the_proxy_string(monkeypatch: pytest.MonkeyPatch):
    logged: list = []
    monkeypatch.setattr(ytdlp_client, "log_structured", lambda *a, **kw: logged.append((a, kw)))
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    with pytest.raises(DownloadBlockedError) as ei:
        ytdlp_client._reject_if_live(URL, SECRET)
    assert logged, "the block is logged"
    for text in (repr(logged), str(ei.value), repr(ei.value), repr(ei.value.__dict__)):
        assert "s3cr3tpw" not in text and "abcd1234" not in text


def _stop_at_mkdtemp(monkeypatch: pytest.MonkeyPatch):
    class Stop(Exception):
        pass

    def stop(*a, **kw):
        raise Stop

    monkeypatch.setattr(ytdlp_client.tmpdirs, "mkdtemp", stop)
    return Stop


def test_the_reused_exit_is_the_one_recorded_for_fetch_attempts(monkeypatch: pytest.MonkeyPatch):
    import hashlib

    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", lambda url, proxy: None)
    stop = _stop_at_mkdtemp(monkeypatch)
    ytdlp_client._attempt.probe_proxy = "http://u:p_session-probe_x@h:1"
    for session in ("probe", "fresh"):
        with pytest.raises(stop):
            ytdlp_client.fetch_audio_file(URL)
        assert ytdlp_client.last_session_hash() == hashlib.sha256(session.encode()).hexdigest()[:16]


def test_a_probe_that_exits_0_with_no_output_hands_over_nothing(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-dddd_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, ""))
    assert ytdlp_client.probe_metadata(URL) == ytdlp_client.UNKNOWN
    assert ytdlp_client._take_probe_proxy() is None


def test_downloader_fetch_drops_a_stale_exit_when_it_does_not_probe(
    monkeypatch: pytest.MonkeyPatch,
):
    from worker import downloader
    from worker.errors import DownloadInvalidUrlError

    seen: list = []

    def fake(url):
        seen.append(ytdlp_client._take_probe_proxy())
        raise DownloadInvalidUrlError("stop")

    monkeypatch.setattr(ytdlp_client, "fetch_audio_file", fake)
    monkeypatch.setattr(downloader.fetch_gates, "log_attempt", lambda **kw: None)
    monkeypatch.setattr(downloader.fetch_gates, "ytdlp_version", lambda: "x")
    ytdlp_client._attempt.probe_proxy = "http://u:p_session-stale_x@h:1"
    with pytest.raises(DownloadInvalidUrlError):
        downloader._fetch(URL, "dQw4w9WgXcQ", None, None, None)  # max_duration_sec None: no probe
    assert seen == [None]


def test_the_final_attempt_runs_the_download_despite_a_live_check_block(
    monkeypatch: pytest.MonkeyPatch,
):
    """B-1 (#320): a fast fail may only move a retry earlier, never cost the last chance."""
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    stop = _stop_at_mkdtemp(monkeypatch)
    ytdlp_client.begin_attempt(stall_cut=True)  # another attempt follows: rotate now
    with pytest.raises(DownloadBlockedError):
        ytdlp_client.fetch_audio_file(URL)
    ytdlp_client.begin_attempt(stall_cut=False)  # the final attempt: reaches the download
    with pytest.raises(stop):
        ytdlp_client.fetch_audio_file(URL)


def test_a_live_stream_is_rejected_on_the_final_attempt_too(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "True\n"))
    _stop_at_mkdtemp(monkeypatch)
    ytdlp_client.begin_attempt(stall_cut=False)  # the final attempt
    with pytest.raises(LiveStreamNotSupportedError):
        ytdlp_client.fetch_audio_file(URL)


def test_the_reuse_log_fires_once_and_never_carries_the_proxy_string(monkeypatch):
    logged: list = []
    monkeypatch.setattr(ytdlp_client, "log_structured", lambda *a, **kw: logged.append((a, kw)))
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", lambda url, proxy: None)
    stop = _stop_at_mkdtemp(monkeypatch)
    ytdlp_client._attempt.probe_proxy = SECRET
    for _ in range(2):  # attempt 1 reuses the probed exit, attempt 2 rolls a fresh one
        with pytest.raises(stop):
            ytdlp_client.fetch_audio_file(URL)
    assert logged == [(("INFO", "ytdlp_reused_probe_exit"), {})]


@pytest.mark.parametrize("probed", ["http://user:S3CRET_session-probe_x@h:1", None])
def test_the_reuse_log_names_only_the_event_and_only_when_reused(
    monkeypatch: pytest.MonkeyPatch, probed: str | None
):
    class Stop(Exception):
        pass

    def stop(url, proxy):
        raise Stop

    logged: list = []
    monkeypatch.setattr(ytdlp_client, "log_structured", lambda *a, **kw: logged.append((a, kw)))
    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", stop)
    ytdlp_client._attempt.probe_proxy = probed
    with pytest.raises(Stop):
        ytdlp_client.fetch_audio_file(URL)
    reused = [entry for entry in logged if "ytdlp_reused_probe_exit" in entry[0]]
    assert reused == ([(("INFO", "ytdlp_reused_probe_exit"), {})] if probed else [])
