"""#511: a >36-min video whose length probe times out failed DOWNLOAD_TIMEOUT.

Prod, 11-28, job 78941e02 (1 h 49 min, 48 chapters): gate 0c's ``probe_metadata`` hit its 15 s
timeout and returned UNKNOWN, so ``download_trim_sec`` returned None (no ``--download-sections``)
and ``attempt_timeout_s`` returned the flat TIMEOUT (30 s). Both yt-dlp attempts tried the FULL
fetch inside 30 s and timed out; Cobalt was then skipped (length unknown). No duration reading,
no ``input_trimmed``.

Fix: when the trim cap is set but the length is UNKNOWN, the download is cut to the cap as well
(harmless for a song under the cap: the section is the whole song), with the cut-at-download
bound (the ceiling). The user is told the song was trimmed, from a length we cannot state, when
the cut file reaches the cap.

Offline: subprocess and gates are faked at the seams the other fetch tests use.
"""

from __future__ import annotations

import asyncio
import math
import struct
import subprocess
import time
import wave
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from worker import downloader, job_failure, pipeline
from worker.downloader import ytdlp_client
from worker.errors import DownloadTimeoutError, FetchProxyFailedError, SeparationFailedError

URL = "https://www.youtube.com/watch?v=nPHIZw7HZq4"
JOB = "00000000-0000-4000-8000-0000000d0511"
PROXY = "http://someuser:s3cr3tpass@geo.iproyal.com:12321"


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    monkeypatch.setattr(ytdlp_client, "TIMEOUT", 30)
    ytdlp_client.set_declared_duration(None)
    yield
    ytdlp_client.set_declared_duration(None)
    ytdlp_client.begin_attempt(stall_cut=False)


def _wav(path: Path, secs: float, sr: int = 8000) -> Path:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(
            b"".join(struct.pack("<h", int(3000 * math.sin(i / 20))) for i in range(int(sr * secs)))
        )
    return path


def _section_args(cmd: list[str]) -> list[str] | None:
    if "--download-sections" not in cmd:
        return None
    i = cmd.index("--download-sections")
    return cmd[i : i + 2]


# ------------------------------------------------------------- when to cut


@pytest.mark.parametrize("declared", [None, float("nan"), 0, -1, "garbage"])
def test_an_unknown_length_with_a_cap_is_cut_to_the_cap(declared):
    assert ytdlp_client.download_trim_sec(declared, 300.0) == 300.0


@pytest.mark.parametrize("cap", [None, 0.0, -5.0, float("nan"), float("inf"), "garbage"])
def test_an_unknown_length_without_a_usable_cap_is_not_cut(cap):
    assert ytdlp_client.download_trim_sec(None, cap) is None


# ------------------------------------------------------------- fetch_audio_file


@pytest.fixture
def fake_download(monkeypatch, tmp_path):
    """yt-dlp stand-in that behaves like the prod run: a FULL fetch of the long video cannot
    finish inside its bound (TIMED_OUT, no progress); a section download succeeds."""
    box: dict = {"cmds": [], "timeouts": [], "deadlines": []}

    def fake_run(cmd, timeout_s, first_byte_deadline):
        box["cmds"].append(cmd)
        box["timeouts"].append(timeout_s)
        box["deadlines"].append(first_byte_deadline)
        if _section_args(cmd) is None:
            return ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", None)
        (tmp_path / "nPHIZw7HZq4.wav").write_bytes(b"RIFF")
        return ytdlp_client.DownloadRun(ytdlp_client.EXITED, 0, "", time.monotonic())

    monkeypatch.setattr(ytdlp_client, "_run_download", fake_run)
    monkeypatch.setattr(ytdlp_client, "_reject_if_live", lambda url, proxy: None)
    monkeypatch.setattr(ytdlp_client.tmpdirs, "mkdtemp", lambda prefix: str(tmp_path))
    monkeypatch.setattr(ytdlp_client, "PROXY_URL", PROXY)
    monkeypatch.delenv("FETCH_FIRST_BYTE_DEADLINE_SEC", raising=False)
    return box


def test_an_unknown_length_run_is_cut_with_the_ceiling_bound(fake_download):
    ytdlp_client.set_declared_duration(None, 300.0)
    ytdlp_client.begin_attempt(stall_cut=True)
    ytdlp_client.fetch_audio_file(URL)
    (cmd,) = fake_download["cmds"]
    assert _section_args(cmd) == ["--download-sections", "*0-300"]
    assert cmd.index("--download-sections") < cmd.index("--")
    assert "--proxy" in cmd and "_session-" in cmd[cmd.index("--proxy") + 1]
    # a section run shows no progress: never first-byte cut; the flat 30 s is not enough for it
    assert fake_download["deadlines"] == [None]
    assert fake_download["timeouts"] == [pytest.approx(ytdlp_client.TIMEOUT_CEILING_S)]


def test_without_a_cap_an_unknown_length_keeps_the_full_fetch(fake_download):
    """A direct fetch_audio_file call (no cap set) is unchanged: full fetch, flat TIMEOUT."""
    with pytest.raises(DownloadTimeoutError):
        ytdlp_client.fetch_audio_file(URL)
    (cmd,) = fake_download["cmds"]
    assert _section_args(cmd) is None
    assert fake_download["timeouts"] == [pytest.approx(30.0)]


def test_an_unknown_length_cut_that_times_out_stays_download_timeout(monkeypatch, fake_download):
    """No new refund route: unknown length, so the bound is not 'ours' (QK-1 F1)."""
    monkeypatch.setattr(
        ytdlp_client,
        "_run_download",
        lambda cmd, t, d: ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", None),
    )
    ytdlp_client.set_declared_duration(None, 300.0)
    ytdlp_client.begin_attempt(stall_cut=True)  # a non-final attempt: the cut one
    with pytest.raises(DownloadTimeoutError) as ei:
        ytdlp_client.fetch_audio_file(URL)
    assert not isinstance(ei.value, FetchProxyFailedError)
    assert ei.value.error_code not in job_failure.OUR_FAULT_CODES
    assert ei.value.failure_reason is None


# ------------------------------------------------------------- the prod repro, end to end


@pytest.fixture
def gates(monkeypatch):
    monkeypatch.setattr(downloader.fetch_gates, "is_blocklisted", lambda _v: False)
    monkeypatch.setattr(downloader.fetch_gates, "fetch_paused", lambda: None)
    monkeypatch.setattr(downloader.fetch_gates, "cobalt_allowed", lambda: True)
    monkeypatch.setattr(downloader.fetch_gates, "log_attempt", lambda **kw: None)
    monkeypatch.setattr(downloader.fetch_gates, "ytdlp_version", lambda: "test")
    monkeypatch.setattr(downloader, "YTDLP_RETRY_DELAY_S", 0)
    monkeypatch.setattr(
        downloader.cobalt_client,
        "fetch_audio_url",
        MagicMock(side_effect=AssertionError("cobalt cannot be trimmed")),
    )


def _probe_times_out(monkeypatch):
    """The REAL probe_metadata, with its yt-dlp subprocess hitting the 15 s timeout."""

    def boom(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))

    monkeypatch.setattr(ytdlp_client.subprocess, "run", boom)


def test_probe_timeout_on_a_long_video_still_converts_the_first_five_minutes(
    monkeypatch, gates, fake_download, tmp_path
):
    """#511 repro: probe times out -> length unknown. Before the fix no cut was made, both
    full-fetch attempts timed out and the job failed DOWNLOAD_TIMEOUT."""
    _probe_times_out(monkeypatch)
    meta: dict = {}
    path, source = downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert source == "ytdlp"
    assert path == str(tmp_path / "nPHIZw7HZq4.wav")
    assert len(fake_download["cmds"]) == 1  # the first attempt is the cut one
    assert _section_args(fake_download["cmds"][0]) == ["--download-sections", "*0-300"]
    # the pipeline is told the download was cut, from a length nobody could read
    assert meta["download_trimmed_from_sec"] is None
    assert meta["title"] is None
    assert ytdlp_client.download_trim_sec() is None  # never carried into the next job


def test_a_known_short_song_is_not_marked_as_cut(monkeypatch, gates, fake_download):
    monkeypatch.setattr(
        downloader.ytdlp_client,
        "probe_metadata",
        lambda _u: ytdlp_client.LinkMetadata(duration_sec=200.0, title="t"),
    )
    monkeypatch.setattr(downloader.ytdlp_client, "fetch_audio_file", lambda _u: "/tmp/a.wav")
    meta: dict = {}
    downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert "download_trimmed_from_sec" not in meta


# ------------------------------------------------------------- the trim detail


def test_an_unknown_length_cut_that_reached_the_cap_is_reported_as_trimmed(monkeypatch, tmp_path):
    monkeypatch.setenv("MAX_UPLOAD_DURATION_SEC", "3")
    src = str(_wav(tmp_path / "first_three.wav", 3.0))
    monkeypatch.setattr(pipeline, "_ffmpeg_bin", MagicMock(side_effect=AssertionError("re-cut")))
    path, trim = pipeline._trim_link_source(JOB, src, None, cut_at_download=True)
    assert path == src
    assert trim == {"trimmed": True, "source_sec": None, "used_sec": 3.0}


def test_an_unknown_length_cut_of_a_short_song_is_not_reported(monkeypatch, tmp_path):
    monkeypatch.setenv("MAX_UPLOAD_DURATION_SEC", "3")
    src = str(_wav(tmp_path / "short.wav", 2.0))
    assert pipeline._trim_link_source(JOB, src, None, cut_at_download=True) == (src, None)


def test_an_unknown_length_cut_that_overshot_is_recut_and_reported(monkeypatch, tmp_path):
    monkeypatch.setenv("MAX_UPLOAD_DURATION_SEC", "3")
    src = str(_wav(tmp_path / "overshot.wav", 3.5))
    path, trim = pipeline._trim_link_source(JOB, src, None, cut_at_download=True)
    assert path != src
    # R1 fable N3: 3.5 s is the CUT file's length, not the song's: the source stays unknown
    assert trim == {"trimmed": True, "source_sec": None, "used_sec": 3.0}


def test_a_cut_that_did_not_hold_reports_the_measured_length(monkeypatch, tmp_path):
    """A file far past the cap was evidently NOT cut (yt-dlp ignored the section, or a fake
    returned the full file, as in test_link_money_path_e2e case C): its own length IS the
    song's, so it is reported, as before #511. Only a small overshoot is the cut's own."""
    monkeypatch.setenv("MAX_UPLOAD_DURATION_SEC", "3")
    src = str(_wav(tmp_path / "uncut.wav", 5.0))
    path, trim = pipeline._trim_link_source(JOB, src, None, cut_at_download=True)
    assert path != src
    assert trim == {"trimmed": True, "source_sec": 5.0, "used_sec": 3.0}


def test_pipeline_reports_an_unknown_length_cut_as_trimmed(monkeypatch, tmp_path):
    monkeypatch.setenv("MAX_UPLOAD_DURATION_SEC", "3")
    src = str(_wav(tmp_path / "cut.wav", 3.0))

    def fake_dl(_url, _job, cap=None, meta=None):
        meta["download_trimmed_from_sec"] = None
        return src, "ytdlp"

    events: list = []
    monkeypatch.delenv("STUB_MODE", raising=False)
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    monkeypatch.setattr(pipeline, "download_audio", fake_dl)
    monkeypatch.setattr(pipeline, "upload_input", lambda _j, p: "https://presigned")
    monkeypatch.setattr(
        pipeline,
        "submit_or_reattach",
        MagicMock(side_effect=SeparationFailedError("sentinel: reached the billed call")),
    )
    monkeypatch.setattr(
        pipeline, "_fetch_job", lambda _j: (URL, ["drums"], 4, "youtube", None, None)
    )
    monkeypatch.setattr(pipeline, "_record_title", lambda *a: None)

    async def noop(*a, **k):
        return None

    async def record_event(job_id, stage, phase, pct=None, detail=None):
        events.append((stage, phase, detail))

    monkeypatch.setattr(pipeline, "set_status", noop)
    monkeypatch.setattr(pipeline, "emit_event", record_event)
    monkeypatch.setattr(pipeline, "_fail", noop)
    with pytest.raises(SeparationFailedError, match="sentinel"):
        asyncio.run(pipeline._run_pipeline(JOB))
    assert (
        "downloading",
        "completed",
        {"trimmed": True, "source_sec": None, "used_sec": 3.0},
    ) in events


# ------------------------------------------------------------- R1 B1: final attempt falls back


def test_the_final_unknown_length_attempt_is_the_old_full_fetch(fake_download, tmp_path):
    """R1 fable B1: the section path is unproven through the proxy, so the LAST attempt for an
    unknown length is the pre-#511 full fetch with the flat TIMEOUT (a normal song whose probe
    failed can never do worse than before)."""
    (tmp_path / "nPHIZw7HZq4.wav").write_bytes(b"RIFF")
    ytdlp_client.set_declared_duration(None, 300.0)
    ytdlp_client.begin_attempt(stall_cut=False)  # final attempt
    with pytest.raises(DownloadTimeoutError):  # the fake times a full fetch out
        ytdlp_client.fetch_audio_file(URL)
    (cmd,) = fake_download["cmds"]
    assert _section_args(cmd) is None
    assert fake_download["timeouts"] == [pytest.approx(30.0)]
    assert fake_download["deadlines"] == [None]  # the final attempt is never stall-cut (B-1)


def test_a_known_long_video_is_still_cut_on_its_final_attempt(fake_download):
    ytdlp_client.set_declared_duration(2400, 300.0)
    ytdlp_client.begin_attempt(stall_cut=False)
    ytdlp_client.fetch_audio_file(URL)
    (cmd,) = fake_download["cmds"]
    assert _section_args(cmd) == ["--download-sections", "*0-300"]
    assert fake_download["timeouts"] == [pytest.approx(ytdlp_client.TIMEOUT_CEILING_S)]


@pytest.fixture
def logged(monkeypatch):
    rows: list = []
    monkeypatch.setattr(downloader, "log_structured", lambda lvl, ev, **kw: rows.append((ev, kw)))
    return rows


def _path_log(rows):
    return [
        (kw["attempt"], kw["of"], kw["path"], kw["outcome"])
        for ev, kw in rows
        if ev == "ytdlp_unknown_length_cut"
    ]


def test_cut_fails_then_the_full_fetch_fallback_succeeds(
    monkeypatch, gates, fake_download, logged, tmp_path
):
    """Unknown length, 2 attempts: the cut run times out, the final full fetch converts the song
    (here a normal song: the fake full fetch succeeds)."""
    _probe_times_out(monkeypatch)
    monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", 2)
    runs: list = []

    def run(cmd, timeout_s, deadline):
        runs.append((_section_args(cmd), timeout_s, deadline))
        if _section_args(cmd) is not None:
            return ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", None)
        (tmp_path / "nPHIZw7HZq4.wav").write_bytes(b"RIFF")
        return ytdlp_client.DownloadRun(ytdlp_client.EXITED, 0, "", time.monotonic())

    monkeypatch.setattr(ytdlp_client, "_run_download", run)
    meta: dict = {}
    path, source = downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert (path, source) == (str(tmp_path / "nPHIZw7HZq4.wav"), "ytdlp")
    assert runs == [
        (["--download-sections", "*0-300"], pytest.approx(ytdlp_client.TIMEOUT_CEILING_S), None),
        (None, pytest.approx(30.0), None),
    ]
    # the full file is NOT marked as cut: the pipeline measures and trims it as before #511
    assert "download_trimmed_from_sec" not in meta
    assert _path_log(logged) == [
        (1, 2, "cut", "DOWNLOAD_TIMEOUT"),
        (2, 2, "full_fetch_fallback", "ok"),
    ]


def test_cut_succeeds_and_is_marked_trimmed(monkeypatch, gates, fake_download, logged):
    _probe_times_out(monkeypatch)
    monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", 2)
    meta: dict = {}
    downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert meta["download_trimmed_from_sec"] is None
    assert _path_log(logged) == [(1, 2, "cut", "ok")]


@pytest.mark.parametrize(
    ("attempts", "paths"),
    [
        (2, ["cut", "full_fetch_fallback"]),
        (3, ["cut", "cut", "full_fetch_fallback"]),
    ],
)
def test_worst_case_attempt_count_and_bounds(
    monkeypatch, gates, fake_download, logged, attempts, paths
):
    """Every run times out: exactly YTDLP_MAX_ATTEMPTS runs, the cut ones at the ceiling and the
    final one at the flat TIMEOUT; the job fails DOWNLOAD_TIMEOUT (not ours), Cobalt untried."""
    _probe_times_out(monkeypatch)
    monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", attempts)
    monkeypatch.setattr(
        ytdlp_client,
        "_run_download",
        lambda cmd, t, d: (
            fake_download["cmds"].append(cmd)
            or fake_download["timeouts"].append(t)
            or ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", None)
        ),
    )
    meta: dict = {}
    with pytest.raises(DownloadTimeoutError) as ei:
        downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert ei.value.error_code not in job_failure.OUR_FAULT_CODES
    assert len(fake_download["cmds"]) == attempts
    cut = [_section_args(c) is not None for c in fake_download["cmds"]]
    assert cut == [p == "cut" for p in paths]
    ceiling = ytdlp_client.TIMEOUT_CEILING_S
    assert fake_download["timeouts"] == [
        pytest.approx(ceiling if p == "cut" else 30.0) for p in paths
    ]
    # paper worst case of the yt-dlp runs alone: (N-1) x ceiling + TIMEOUT
    assert sum(fake_download["timeouts"]) == pytest.approx((attempts - 1) * ceiling + 30.0)
    assert [p for _a, _o, p, _r in _path_log(logged)] == paths
    assert "download_trimmed_from_sec" not in meta


def test_a_known_long_video_is_unchanged_and_not_logged_as_unknown(
    monkeypatch, gates, fake_download, logged
):
    monkeypatch.setattr(
        downloader.ytdlp_client,
        "probe_metadata",
        lambda _u: ytdlp_client.LinkMetadata(duration_sec=2400.0, title="t"),
    )
    monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", 2)
    monkeypatch.setattr(
        ytdlp_client,
        "_run_download",
        lambda cmd, t, d: (
            fake_download["cmds"].append(cmd)
            or ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", None)
        ),
    )
    meta: dict = {}
    with pytest.raises(DownloadTimeoutError):
        downloader.download_audio(URL, JOB, 300.0, meta=meta)
    assert [_section_args(c) for c in fake_download["cmds"]] == [
        ["--download-sections", "*0-300"]
    ] * 2  # both attempts cut, as since #504
    assert meta["download_trimmed_from_sec"] == 2400.0
    assert _path_log(logged) == []
