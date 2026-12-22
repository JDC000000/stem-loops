"""PR 1031 R1 (Sonnet) tests: probe-exit handoff and live-check fast fail, mutant kills."""

from __future__ import annotations

import json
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


@pytest.mark.parametrize("max_sec", [None, 300])
def test_fetch_drops_a_stale_exit_before_its_first_attempt(
    monkeypatch: pytest.MonkeyPatch, max_sec: float | None
):
    from worker import downloader

    seen: list[str | None] = []

    def attempt(url):
        seen.append(ytdlp_client._take_probe_proxy())
        raise LiveStreamNotSupportedError("stop")

    monkeypatch.setattr(ytdlp_client, "probe_metadata", lambda url: ytdlp_client.UNKNOWN)
    monkeypatch.setattr(ytdlp_client, "fetch_audio_file", attempt)
    monkeypatch.setattr(downloader.fetch_gates, "log_attempt", lambda **kw: None)
    ytdlp_client._attempt.probe_proxy = "http://u:p_session-stale_x@h:1"
    with pytest.raises(LiveStreamNotSupportedError):
        downloader._fetch(URL, "dQw4w9WgXcQ", None, max_sec, None)
    assert seen == [None]


def test_fetch_hands_the_probed_exit_to_attempt_one(monkeypatch: pytest.MonkeyPatch):
    from worker import downloader

    seen: list[str | None] = []

    def attempt(url):
        seen.append(ytdlp_client._take_probe_proxy())
        raise LiveStreamNotSupportedError("stop")

    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-pppp_x@h:1")
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "200\nSong\n"))
    monkeypatch.setattr(ytdlp_client, "fetch_audio_file", attempt)
    monkeypatch.setattr(downloader.fetch_gates, "log_attempt", lambda **kw: None)
    with pytest.raises(LiveStreamNotSupportedError):
        downloader._fetch(URL, "dQw4w9WgXcQ", None, 300, None)
    assert seen == ["http://u:p_session-pppp_x@h:1"]


def test_the_reused_exit_is_the_one_recorded(monkeypatch: pytest.MonkeyPatch):
    import hashlib

    class Stop(Exception):
        pass

    def stop(url, proxy):
        raise Stop

    monkeypatch.setattr(ytdlp_client, "_sticky_proxy_url", lambda: "http://u:p_session-fresh_x@h:1")
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", stop)
    ytdlp_client._attempt.probe_proxy = "http://u:p_session-probe_x@h:1"
    with pytest.raises(Stop):
        ytdlp_client.fetch_audio_file(URL)
    assert ytdlp_client.last_session_hash() == hashlib.sha256(b"probe").hexdigest()[:16]


@pytest.mark.parametrize("has_next_attempt", [True, False])
def test_only_a_non_final_attempt_fails_fast(
    monkeypatch: pytest.MonkeyPatch, has_next_attempt: bool
):
    class Downloading(Exception):
        pass

    def download(*a, **kw):
        raise Downloading

    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    monkeypatch.setattr(ytdlp_client, "_run_download", download)
    ytdlp_client.begin_attempt(stall_cut=has_next_attempt)
    with pytest.raises(DownloadBlockedError if has_next_attempt else Downloading):
        ytdlp_client.fetch_audio_file(URL)


def test_a_proxy_failure_that_also_says_bot_is_not_a_bot_check(monkeypatch: pytest.MonkeyPatch):
    err = BOT + "\nERROR: Unable to connect to proxy"
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", err))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_bot_words_on_stderr_of_a_successful_live_check_are_ignored(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(0, "False\n", BOT))
    ytdlp_client._reject_if_live(URL, "http://u:p@h:1")


def test_the_live_check_bot_failure_never_carries_the_proxy(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    monkeypatch.setattr(ytdlp_client.subprocess, "run", _run(1, "", BOT))
    with pytest.raises(DownloadBlockedError) as e:
        ytdlp_client._reject_if_live(URL, "http://user:S3CRET@h:1")
    err = capsys.readouterr().err
    (line,) = [ln for ln in err.splitlines() if "ytdlp_live_check_bot_check" in ln]
    assert json.loads(json.loads(line)["detail"]) == {"proxied": True}
    assert "S3CRET" not in str(e.value) + err
