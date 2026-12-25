"""A link fetches only the part of the video we use, holds the one-at-a-time download step for a
bounded time, and the proxy data it uses is estimated with one alert.

Offline: yt-dlp, the gates and the clock are faked at the seams the other fetch tests use.
"""

from __future__ import annotations

import asyncio
import os
import sys
import types
from datetime import UTC, datetime, timedelta

import psycopg
import pytest

from worker import downloader, job_failure, pipeline
from worker.downloader import fetch_gates, proxy_data, ytdlp_client
from worker.errors import (
    DownloadBlockedError,
    DownloadTimeoutError,
    FetchProxyFailedError,
    SeparationFailedError,
)

URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
JOB = "00000000-0000-4000-8000-0000000d3008"
PROXY = "http://someuser:s3cr3tpass@geo.iproyal.com:12321"
SETTINGS = [
    ytdlp_client.CUT_LONG_VIDEOS_ENV,
    ytdlp_client.SONG_BUDGET_ENV,
    "FETCH_FIRST_BYTE_DEADLINE_SEC",
    proxy_data.START_MB_ENV,
    proxy_data.START_AT_ENV,
    proxy_data.ALERT_MB_ENV,
]


class Rig:
    """yt-dlp stand-in on a fake clock. ``script``: one entry per media run, as
    (seconds it wants, how it ends). ``live_s``: what each live check costs."""

    def __init__(self, monkeypatch, tmp_path):
        self.now = 1000.0
        self.script: list[tuple[float, str]] = []
        self.runs: list[types.SimpleNamespace] = []
        self.declared: float | None = 1200.0
        self.probe_s = 5.0
        self.live_s = 4.0
        self.rows: list[dict] = []
        clock = types.SimpleNamespace(monotonic=lambda: self.now, sleep=self.sleep)
        monkeypatch.setattr(ytdlp_client, "time", clock)
        monkeypatch.setattr(downloader, "time", clock)
        monkeypatch.setattr(ytdlp_client, "TIMEOUT", 30)
        monkeypatch.setattr(ytdlp_client, "PROXY_URL", PROXY)
        monkeypatch.setattr(ytdlp_client, "_run_download", self.run)
        monkeypatch.setattr(ytdlp_client, "_reject_if_live", lambda *_a: self.sleep(self.live_s))
        monkeypatch.setattr(ytdlp_client.tmpdirs, "mkdtemp", lambda prefix: str(tmp_path))
        monkeypatch.setattr(ytdlp_client, "probe_metadata", self.probe)
        monkeypatch.setattr(downloader, "YTDLP_MAX_ATTEMPTS", 4)
        monkeypatch.setattr(downloader, "YTDLP_RETRY_DELAY_S", 2)
        monkeypatch.setattr(fetch_gates, "is_blocklisted", lambda _v: False)
        monkeypatch.setattr(fetch_gates, "fetch_paused", lambda: None)
        monkeypatch.setattr(fetch_gates, "cobalt_allowed", lambda: False)
        monkeypatch.setattr(fetch_gates, "log_attempt", lambda **kw: self.rows.append(kw))
        monkeypatch.setattr(downloader.fetch_canary, "outage_confirmed", lambda: None)
        self.tmp = tmp_path

    def sleep(self, s):
        self.now += s

    def probe(self, _url, proxy=None):
        self.sleep(self.probe_s)
        return ytdlp_client.LinkMetadata(duration_sec=self.declared, title="t")

    def run(self, cmd, timeout_s, deadline):
        wants, end = self.script.pop(0)
        cut = "--download-sections" in cmd
        self.runs.append(types.SimpleNamespace(cut=cut, timeout_s=timeout_s, deadline=deadline))
        if end == "dead" and deadline is not None:
            self.sleep(deadline)
            return ytdlp_client.DownloadRun(ytdlp_client.STALLED, None, "", None)
        if end == "dead" or wants > timeout_s:
            self.sleep(timeout_s)
            first = None if cut or end == "dead" else self.now - timeout_s + 1
            return ytdlp_client.DownloadRun(ytdlp_client.TIMED_OUT, None, "", first)
        self.sleep(wants)
        if end == "ok":
            (self.tmp / "dQw4w9WgXcQ.wav").write_bytes(b"RIFF")
            return ytdlp_client.DownloadRun(ytdlp_client.EXITED, 0, "", self.now)
        if end == "no_file":
            return ytdlp_client.DownloadRun(ytdlp_client.EXITED, 0, "", None)
        err = {
            "blocked": "ERROR: [youtube] x: Sign in to confirm you're not a bot",
            "cut_error": "ERROR: ffmpeg exited with code 8",
        }[end]
        return ytdlp_client.DownloadRun(ytdlp_client.EXITED, 1, err, None)

    def fetch(self, meta=None):
        """Returns (result or error, seconds the song spent in the downloader)."""
        t0 = self.now
        try:
            out = downloader.download_audio(URL, JOB, 300.0, meta=meta)
        except Exception as e:  # noqa: BLE001 — the tests read the error
            out = e
        return out, self.now - t0


@pytest.fixture
def rig(monkeypatch, tmp_path):
    for name in SETTINGS:
        monkeypatch.delenv(name, raising=False)
    ytdlp_client.set_declared_duration(None)
    ytdlp_client.clear_song_clock()
    proxy_data.reset_state()
    yield Rig(monkeypatch, tmp_path)
    ytdlp_client.set_declared_duration(None)
    ytdlp_client.clear_song_clock()
    ytdlp_client.begin_attempt(stall_cut=False)


# ---------------------------------------------------------------- only the part we use


@pytest.mark.parametrize("declared", [301.0, 600.0, 1200.0, 2160.0, 6000.0])
def test_a_video_over_the_cap_fetches_only_the_first_part(rig, declared):
    rig.declared = declared
    rig.script = [(10, "ok")]
    meta: dict = {}
    out, _ = rig.fetch(meta)
    assert out[1] == "ytdlp"
    assert [r.cut for r in rig.runs] == [True]
    assert meta["download_trimmed_from_sec"] == declared  # the user is told the true length


@pytest.mark.parametrize("declared", [30.0, 200.0, 300.0])
def test_a_song_within_the_cap_is_fetched_as_before(rig, declared):
    rig.declared = declared
    rig.script = [(10, "ok")]
    meta: dict = {}
    rig.fetch(meta)
    (run,) = rig.runs
    assert not run.cut
    assert run.timeout_s == pytest.approx(30 + 2.5 * declared / 60)
    assert run.deadline == ytdlp_client.FIRST_BYTE_DEADLINE_DEFAULT_S
    assert "download_trimmed_from_sec" not in meta


def test_the_setting_puts_the_full_fetch_back(rig, monkeypatch):
    monkeypatch.setenv(ytdlp_client.CUT_LONG_VIDEOS_ENV, "0")
    rig.script = [(30, "ok")]
    rig.fetch()
    assert [r.cut for r in rig.runs] == [False]


# ---------------------------------------------------------------- the full fetch as a fallback


@pytest.mark.parametrize("failure", [(5, "cut_error"), (5, "no_file"), (999, "ok")])
def test_when_the_cut_itself_fails_the_song_is_fetched_in_full(rig, failure):
    rig.script = [failure, (25, "ok")]
    out, took = rig.fetch()
    assert out[1] == "ytdlp"
    assert [r.cut for r in rig.runs] == [True, False]
    assert took <= ytdlp_client.SONG_BUDGET_DEFAULT_S


def test_after_a_failed_cut_no_later_attempt_goes_back_to_it(rig):
    rig.script = [(5, "cut_error"), (0, "dead"), (0, "dead"), (20, "ok")]
    out, _ = rig.fetch()
    assert [r.cut for r in rig.runs] == [True, False, False, False]
    assert out[1] == "ytdlp"


def test_a_block_is_not_a_failed_cut(rig):
    """A blocked exit says nothing about the cut, so the retries still fetch only the part we use."""
    rig.script = [(9, "blocked")] * 3 + [(10, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"
    assert [r.cut for r in rig.runs] == [True] * 4


def test_a_video_too_long_for_a_full_fetch_has_no_fallback(rig):
    rig.declared = 6000.0
    rig.script = [(5, "cut_error"), (10, "ok")]
    rig.fetch()
    assert [r.cut for r in rig.runs] == [True, True]


def test_the_fallback_is_not_carried_into_the_next_song(rig):
    rig.script = [(5, "cut_error"), (25, "ok"), (10, "ok")]
    rig.fetch()
    rig.fetch()
    assert [r.cut for r in rig.runs] == [True, False, True]


# ---------------------------------------------------------------- one song's time


@pytest.mark.parametrize("declared", [200.0, 600.0, 1200.0, 2160.0, 6000.0, None])
@pytest.mark.parametrize("end", ["slow", "dead"])
def test_one_song_never_holds_the_download_step_past_its_time(rig, declared, end):
    rig.declared, rig.probe_s, rig.live_s = declared, 15.0, 15.0
    rig.script = [(9999, "ok") if end == "slow" else (0, "dead")] * 4
    out, took = rig.fetch()
    assert isinstance(out, DownloadTimeoutError | FetchProxyFailedError)
    assert len(rig.runs) >= 2  # one bad exit is never the song's only chance
    assert took <= ytdlp_client.SONG_BUDGET_DEFAULT_S + 1
    assert ytdlp_client.song_time_left() is None  # never carried into the next song


def test_a_short_song_blocked_three_times_still_gets_its_fourth_attempt(rig):
    """~20 s is what a blocked attempt costs in production; the time limit must not eat a try."""
    rig.declared = 200.0
    rig.script = [(16, "blocked")] * 3 + [(12, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp" and len(rig.runs) == 4


def test_a_stall_is_never_the_last_error_of_a_song(rig, monkeypatch):
    monkeypatch.setenv("FETCH_FIRST_BYTE_DEADLINE_SEC", "60")
    rig.declared, rig.live_s = 200.0, 15.0
    rig.script = [(0, "dead")] * 4
    out, _ = rig.fetch()
    assert isinstance(out, DownloadTimeoutError)
    assert rig.runs[-1].deadline is None


@pytest.mark.parametrize("cut_on", ["1", "0"])
@pytest.mark.parametrize("declared", [1200.0, 1800.0, 2160.0])
def test_a_run_we_shortened_while_bytes_flowed_is_ours(rig, monkeypatch, declared, cut_on):
    """The song's fetch time is our limit, so the song is given back."""
    monkeypatch.setenv(ytdlp_client.CUT_LONG_VIDEOS_ENV, cut_on)
    monkeypatch.setenv(ytdlp_client.SONG_BUDGET_ENV, "180")
    rig.declared, rig.live_s = declared, 15.0
    rig.script = [(9999, "ok")] * 4
    out, _ = rig.fetch()
    last = rig.runs[-1]
    assert not last.cut and last.timeout_s < 30 + 2.5 * declared / 60
    assert out.error_code == "FETCH_PROXY_FAILED"
    assert out.error_code in job_failure.OUR_FAULT_CODES


@pytest.mark.parametrize("declared", [2161.0, 6000.0, None])
def test_a_video_no_full_fetch_was_sized_for_keeps_the_capped_give_back(rig, declared):
    rig.declared, rig.live_s = declared, 15.0
    rig.script = [(9999, "ok")] * 4
    out, _ = rig.fetch()
    assert out.error_code == "DOWNLOAD_TIMEOUT"
    assert out.error_code not in job_failure.OUR_FAULT_CODES
    assert out.error_code in job_failure.LINK_GIVEBACK_CODES


def test_a_cut_run_that_times_out_is_a_timeout_not_a_proxy_failure(rig):
    rig.declared = 600.0
    rig.script = [(3, "blocked"), (3, "blocked"), (3, "blocked"), (999, "ok")]
    out, _ = rig.fetch()
    assert rig.runs[-1].cut and out.error_code == "DOWNLOAD_TIMEOUT"


def test_a_slow_cut_that_works_is_not_stopped(rig):
    rig.declared = 2100.0
    rig.script = [(75, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"
    assert rig.runs[0].cut and rig.runs[0].timeout_s == ytdlp_client.CUT_TIMEOUT_S


@pytest.mark.parametrize("declared", [360.0, 600.0, 1200.0, 2100.0])
@pytest.mark.parametrize(
    "script",
    [
        [(0, "dead"), (40, "ok")],
        [(0, "dead"), (0, "dead"), (40, "ok")],
        [(0, "dead"), (16, "blocked"), (40, "ok")],
        [(0, "dead"), (70, "ok")],
    ],
)
def test_an_exit_that_gives_no_media_does_not_cost_the_song_its_other_tries(rig, declared, script):
    if script[-1][0] == 70 and declared < 1200:
        pytest.skip("a full fetch of so short a video is not given 70 s, before or now")
    rig.declared, rig.script = declared, list(script)
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"


def test_two_more_tries_do_not_need_a_fast_length_check(rig):
    rig.declared, rig.probe_s, rig.live_s = 1200.0, 10.0, 8.0
    rig.script = [(0, "dead"), (0, "dead"), (40, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"


@pytest.mark.parametrize("declared", [2400.0, None])
def test_a_longer_or_unknown_video_keeps_two_tries_after_an_exit_that_gives_no_media(rig, declared):
    rig.declared, rig.script = declared, [(0, "dead"), (16, "blocked"), (20, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"


def test_a_long_video_still_gets_a_third_try_after_two_dead_exits(rig):
    rig.declared = 2400.0
    rig.script = [(0, "dead"), (0, "dead"), (40, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"


def test_a_dead_cut_leaves_two_tries_when_the_checks_are_slow(rig):
    rig.declared, rig.probe_s, rig.live_s = 600.0, 15.0, 15.0
    rig.script = [(0, "dead"), (0, "dead"), (40, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"


def test_the_last_attempt_the_time_allows_gets_all_the_time_left(rig, monkeypatch):
    """Second of four attempts, but there is no room for a third: nothing is kept for one.
    A video past ~36 min: its cut runs keep the ceiling."""
    monkeypatch.setenv(ytdlp_client.SONG_BUDGET_ENV, "180")
    rig.declared = 2400.0
    rig.script = [(95, "blocked"), (30, "ok")]
    out, _ = rig.fetch()
    assert out[1] == "ytdlp"
    assert rig.runs[1].cut and rig.runs[1].timeout_s == pytest.approx(180 - 5 - 4 - 95 - 2 - 4)


def test_no_attempt_starts_without_time_for_one(rig, monkeypatch):
    monkeypatch.setenv(ytdlp_client.SONG_BUDGET_ENV, "180")
    rig.declared = 2400.0
    rig.script = [(100, "blocked"), (35, "blocked"), (1, "ok")]  # 30 s left after the second
    out, _ = rig.fetch()
    assert isinstance(out, DownloadBlockedError) and len(rig.runs) == 2


@pytest.mark.parametrize(("blocked_s", "tried"), [(10, True), (39, False)])
def test_cobalt_is_tried_only_while_the_song_has_time_for_it(rig, monkeypatch, blocked_s, tried):
    calls: list[str] = []
    monkeypatch.setenv(ytdlp_client.SONG_BUDGET_ENV, "180")
    monkeypatch.setattr(fetch_gates, "cobalt_allowed", lambda: True)
    monkeypatch.setattr(
        downloader.cobalt_client, "fetch_audio_url", lambda u: calls.append(u) or "https://c/a"
    )
    rig.declared = 240.0
    rig.script = [(blocked_s, "blocked")] * 4
    rig.fetch()
    assert len(calls) == tried


def test_a_short_song_cut_while_bytes_flowed_is_still_ours(rig):
    rig.declared = 200.0
    rig.script = [(9999, "ok")] * 4
    out, _ = rig.fetch()
    assert out.error_code == "FETCH_PROXY_FAILED"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("", 240), ("180", 180), ("5", 120), ("9999", 900), ("0", None), ("-1", 240), ("x", 240)]
    + [("nan", 240)],
)
def test_the_song_time_setting(monkeypatch, raw, expected):
    monkeypatch.setenv(ytdlp_client.SONG_BUDGET_ENV, raw)
    assert ytdlp_client.song_budget_s() == expected


def test_the_live_check_is_held_to_the_songs_time(monkeypatch):
    seen: list[float] = []

    def run(cmd, **kw):
        seen.append(kw["timeout"])
        raise ytdlp_client.subprocess.TimeoutExpired(cmd, kw["timeout"])

    monkeypatch.setattr(ytdlp_client.subprocess, "run", run)
    ytdlp_client.clear_song_clock()
    ytdlp_client._reject_if_live(URL, "")
    ytdlp_client._attempt.song_deadline = ytdlp_client.time.monotonic() + 6
    try:
        ytdlp_client._reject_if_live(URL, "")
    finally:
        ytdlp_client.clear_song_clock()
    assert seen[0] == 15 and 5 < seen[1] <= 6


def test_the_run_reports_the_last_byte_count():
    code = "print('__sl_fb__ 0'); print('__sl_fb__ 1024'); print('__sl_fb__ 4096', flush=True)"
    r = ytdlp_client._run_download([sys.executable, "-c", code], 30, None)
    assert r.media_bytes == 4096 and r.first_byte_at is not None


def test_the_download_step_is_free_while_a_song_is_trimmed_and_stored(monkeypatch):
    gate = asyncio.Semaphore(1)
    monkeypatch.setattr(pipeline, "_DOWNLOAD_GATE", gate)
    monkeypatch.delenv("STUB_MODE", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_URL", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_FILE", raising=False)
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    held: dict[str, bool] = {}

    def record(name, value):
        def f(*_a, **_k):
            held[name] = gate.locked()
            return value

        return f

    monkeypatch.setattr(pipeline, "_fetch_job", lambda _j: (URL, ["drums"], 4, "youtube", None, ""))
    monkeypatch.setattr(pipeline, "download_audio", record("fetch", ("/tmp/a.wav", "ytdlp")))
    monkeypatch.setattr(pipeline, "_trim_link_source", record("trim", ("/tmp/a.wav", None)))
    monkeypatch.setattr(pipeline, "upload_input", record("store", "https://presigned"))
    monkeypatch.setattr(
        pipeline, "lookup_title", lambda _u: types.SimpleNamespace(title=None), raising=True
    )
    monkeypatch.setattr(pipeline, "_record_title", lambda *_a: None)

    def stop(*_a):
        raise SeparationFailedError("sentinel")

    async def noop(*_a, **_k):
        return None

    monkeypatch.setattr(pipeline, "submit_or_reattach", stop)
    for name in ("set_status", "emit_event", "_fail"):
        monkeypatch.setattr(pipeline, name, noop)
    with pytest.raises(SeparationFailedError, match="sentinel"):
        asyncio.run(pipeline._run_pipeline(JOB))
    assert held == {"fetch": True, "trim": False, "store": False}


# ---------------------------------------------------------------- the proxy data estimate


@pytest.fixture
def alerts(monkeypatch):
    for name in SETTINGS:
        monkeypatch.delenv(name, raising=False)
    proxy_data.reset_state()
    sent: list[str] = []
    monkeypatch.setattr(
        proxy_data.sentry_sdk, "capture_message", lambda msg, **_k: sent.append(msg)
    )
    yield sent
    proxy_data.reset_state()


def _set(monkeypatch, start="1000", at="2026-12-24T18:00:00Z", alert=None):
    monkeypatch.setenv(proxy_data.START_MB_ENV, start)
    monkeypatch.setenv(proxy_data.START_AT_ENV, at)
    if alert is not None:
        monkeypatch.setenv(proxy_data.ALERT_MB_ENV, alert)


def test_one_alert_when_the_estimate_reaches_the_threshold(monkeypatch, alerts):
    _set(monkeypatch)
    used = [700.0, 799.9, 800.0, 900.0, 1200.0]
    monkeypatch.setattr(proxy_data, "used_mb", lambda _s: used.pop(0))
    assert proxy_data.check() == 300.0
    proxy_data.check()
    assert alerts == []
    assert proxy_data.check() == 200.0
    assert len(alerts) == 1  # at the threshold, not only under it
    for _ in range(2):
        proxy_data.check()
    assert len(alerts) == 1


def test_a_top_up_arms_the_alert_again(monkeypatch, alerts):
    _set(monkeypatch)
    monkeypatch.setattr(proxy_data, "used_mb", lambda _s: 990.0)
    proxy_data.check()
    _set(monkeypatch, at="2026-12-26T09:00:00Z")
    proxy_data.check()
    proxy_data.check()
    assert len(alerts) == 2


@pytest.mark.parametrize(
    ("start", "at"),
    [("", ""), ("1000", ""), ("", "2026-12-24T18:00:00Z"), ("x", "2026-12-24"), ("1000", "soon")],
)
def test_without_both_settings_nothing_is_read_or_sent(monkeypatch, alerts, start, at):
    _set(monkeypatch, start=start, at=at)
    monkeypatch.setattr(proxy_data, "used_mb", lambda _s: pytest.fail("no read"))
    assert proxy_data.check() is None
    assert alerts == []


def test_an_estimate_that_cannot_be_read_never_fails_the_song(rig, monkeypatch, alerts):
    _set(monkeypatch)

    def down():
        raise OSError("no database")

    monkeypatch.setattr(fetch_gates, "_connect", down)
    rig.script = [(10, "ok")]
    assert rig.fetch()[0][1] == "ytdlp"
    assert alerts == []


@pytest.mark.parametrize("fails", [False, True])
def test_every_proxied_song_updates_the_estimate(rig, monkeypatch, alerts, fails):
    _set(monkeypatch)
    monkeypatch.setattr(proxy_data, "used_mb", lambda _s: 950.0)
    rig.script = [(9, "blocked")] * 4 if fails else [(10, "ok")]
    out, _ = rig.fetch()
    assert isinstance(out, DownloadBlockedError) is fails
    assert len(alerts) == 1


DB = os.environ.get("DATABASE_URL")


@pytest.mark.skipif(not DB, reason="DATABASE_URL not set")
def test_the_estimate_is_read_from_the_attempts_already_logged(monkeypatch):
    # conftest refuses a DATABASE_URL that is not local.
    since = datetime.now(UTC) + timedelta(days=400)  # rows of no other test
    rows = [
        # attempt, path, outcome, first byte, bytes, hours after `since`
        (1, "ytdlp_proxy", "ok", 900, 50_000_000, 1),  # 5 MB of media
        (1, "ytdlp_proxy", "DOWNLOAD_BLOCKED", None, None, 2),  # pages only
        (2, "ytdlp_proxy", "FETCH_PROXY_FAILED", 800, None, 3),  # media had begun: 5 MB
        (3, "ytdlp_proxy", "DOWNLOAD_TIMEOUT", None, None, 4),  # may have fetched: 5 MB
        (1, "ytdlp_direct", "ok", 900, 50_000_000, 5),  # not the proxy
        (1, "ytdlp_proxy", "ok", 900, 50_000_000, -1),  # before the balance was read
    ]
    with psycopg.connect(DB) as c:
        for attempt, path, outcome, first, nbytes, hours in rows:
            c.execute(
                "INSERT INTO public.fetch_attempts (attempt, path, outcome_class, ms_first_byte, "
                "bytes, created_at) VALUES (%s,%s,%s,%s,%s,%s)",
                (attempt, path, outcome, first, nbytes, since + timedelta(hours=hours)),
            )
        c.commit()
    try:
        used = proxy_data.used_mb(since, now=since + timedelta(days=2))
    finally:
        with psycopg.connect(DB) as c:
            c.execute("DELETE FROM public.fetch_attempts WHERE created_at >= %s", (since,))
            c.execute(
                "DELETE FROM public.fetch_attempts WHERE created_at = %s",
                (since - timedelta(hours=1),),
            )
            c.commit()
    assert used == pytest.approx(5 + 5 + 5 + 4 * 1.2 + 2 * 0.6 + 2 * 1.5)


class _Conn:
    def __init__(self, seen):
        self.seen = seen

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, *a):
        self.seen.append(sql)
        return self

    def fetchone(self):
        return (0, 0, 0, 0)


def test_the_estimate_counts_the_canary_and_bounds_its_query(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(proxy_data.fetch_gates, "_connect", lambda: _Conn(seen))
    since = datetime(2026, 12, 1, tzinfo=UTC)
    assert proxy_data.used_mb(since, since + timedelta(days=2)) == 3.0
    assert seen[0] == "SET LOCAL statement_timeout = '3s'"


def test_a_time_with_no_zone_is_read_as_utc(monkeypatch):
    monkeypatch.setenv(proxy_data.START_MB_ENV, "1000")
    monkeypatch.setenv(proxy_data.START_AT_ENV, "2026-12-24T18:00:00")
    assert proxy_data._start() == (1000.0, datetime(2026, 12, 24, 18, tzinfo=UTC))


def test_without_a_proxy_no_estimate_is_read(rig, monkeypatch):
    calls: list[int] = []
    monkeypatch.setattr(proxy_data, "check", lambda: calls.append(1))
    monkeypatch.setattr(ytdlp_client, "PROXY_URL", "")
    rig.declared, rig.script = 200.0, [(5, "ok")]
    rig.fetch()
    assert calls == []
