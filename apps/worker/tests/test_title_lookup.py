"""30B item 1: a link song whose metadata probe was blocked still gets its name, and finished
songs that never had one are named in the background. No test here reaches the network."""

from __future__ import annotations

import asyncio
import os
import uuid
from datetime import timedelta

import httpx
import psycopg
import pytest

from tests.test_song_titles import JOB, URL, _rig
from worker import consumer, pipeline, title_lookup
from worker.downloader import ytdlp_client
from worker.errors import SeparationFailedError
from worker.title_lookup import FOUND, NO_TITLE, REFUSED, Lookup

VID = "dQw4w9WgXcQ"
LINK = f"https://www.youtube.com/watch?v={VID}"
PROXY = "http://user:s3cret@proxy.example:1"


@pytest.fixture
def youtube(monkeypatch: pytest.MonkeyPatch):
    """Answers for (direct, proxied) requests; records every request and the route it took."""

    class Fake:
        direct = staticmethod(lambda _r: httpx.Response(200, json={"title": "Lucky Ticket"}))
        proxied = staticmethod(lambda _r: httpx.Response(200, json={"title": "By proxy"}))
        seen: list = []

    fake = Fake()
    fake.seen = []

    def client(proxy):
        def handle(request):
            fake.seen.append((proxy, request))
            return (fake.proxied if proxy else fake.direct)(request)

        return httpx.Client(transport=httpx.MockTransport(handle), follow_redirects=False)

    monkeypatch.setattr(title_lookup, "_client", client)
    monkeypatch.setattr(ytdlp_client, "PROXY_URL", PROXY)
    return fake


def _answer(status: int, **kw):
    return lambda _r: httpx.Response(status, **kw)


# ------------------------------------------------------------------------------- the lookup


def test_a_title_is_asked_for_directly_and_costs_no_proxy_traffic(youtube):
    assert title_lookup.lookup_title(LINK) == Lookup(FOUND, "Lucky Ticket")
    [(proxy, request)] = youtube.seen
    assert proxy is None
    assert (request.method, request.url.scheme, request.url.host, request.url.path) == (
        "GET",
        "https",
        "www.youtube.com",
        "/oembed",
    )
    assert dict(request.url.params) == {"url": LINK, "format": "json"}


def test_the_title_is_cleaned_like_every_other_title(youtube):
    youtube.direct = _answer(200, json={"title": " Lucky\u202e\n Ticket\x00 "})
    assert title_lookup.lookup_title(LINK).title == "Lucky Ticket"


@pytest.mark.parametrize("status", [403, 429, 500, 503, 301, 302])
def test_a_refusal_is_asked_once_more_through_the_proxy(youtube, status):
    youtube.direct = _answer(status, headers={"location": "https://evil.example/"})
    assert title_lookup.lookup_title(LINK) == Lookup(FOUND, "By proxy")
    assert [p for p, _ in youtube.seen] == [None, PROXY]
    assert {r.url.host for _, r in youtube.seen} == {"www.youtube.com"}, "no redirect is followed"


def test_a_network_error_counts_as_a_refusal_and_never_raises(youtube):
    def boom(_r):
        raise httpx.ConnectError(f"cannot reach {PROXY}")

    youtube.direct = youtube.proxied = boom
    assert title_lookup.lookup_title(LINK) == Lookup(REFUSED)
    assert len(youtube.seen) == 2


def test_without_a_proxy_a_refusal_is_final(youtube, monkeypatch):
    monkeypatch.setattr(ytdlp_client, "PROXY_URL", "")
    youtube.direct = _answer(429)
    assert title_lookup.lookup_title(LINK) == Lookup(REFUSED)
    assert len(youtube.seen) == 1


@pytest.mark.parametrize("status", [400, 401, 404])
def test_a_video_with_no_public_title_is_not_asked_again_by_proxy(youtube, status):
    youtube.direct = _answer(status)
    assert title_lookup.lookup_title(LINK) == Lookup(NO_TITLE)
    assert len(youtube.seen) == 1


@pytest.mark.parametrize("body", [{"title": ""}, {"title": 7}, {}, ["title"], {"title": "\u200b"}])
def test_an_answer_without_a_usable_title_is_no_title(youtube, body):
    youtube.direct = _answer(200, json=body)
    assert title_lookup.lookup_title(LINK) == Lookup(NO_TITLE)


def test_a_body_that_is_not_json_or_is_too_big_is_refused(youtube):
    youtube.proxied = _answer(200, content=b"<html>")
    youtube.direct = _answer(
        200, content=b'{"title":"' + b"a" * title_lookup.MAX_BODY_BYTES + b'"}'
    )
    assert title_lookup.lookup_title(LINK) == Lookup(REFUSED)
    assert len(youtube.seen) == 2


def test_a_dripping_body_is_cut_at_the_budget(youtube, monkeypatch):
    clock = iter([0.0, title_lookup.CALL_BUDGET_S + 1, 0.0, 0.1, 0.2, 0.3])
    monkeypatch.setattr(title_lookup.time, "monotonic", lambda: next(clock))
    assert title_lookup.lookup_title(LINK) == Lookup(FOUND, "By proxy")


@pytest.mark.parametrize(
    "url",
    [None, "", "https://evil.example/", "https://www.youtube.com/watch?v=short", LINK + "extra"],
)
def test_a_link_without_a_real_video_id_makes_no_request(youtube, url):
    assert title_lookup.lookup_title(url) == Lookup(NO_TITLE)
    assert youtube.seen == []


def test_the_real_client_follows_no_redirect_ignores_the_environment_and_is_bounded():
    # conftest replaces _client for every test, so read the real one from a fresh import.
    import importlib.util

    spec = importlib.util.find_spec("worker.title_lookup")
    fresh = importlib.util.module_from_spec(spec)
    import sys

    sys.modules["_fresh_title_lookup"] = fresh
    try:
        spec.loader.exec_module(fresh)
        with fresh._client(None) as c:
            assert c.follow_redirects is False
            assert c.trust_env is False
            assert c.timeout == httpx.Timeout(fresh.REQUEST_TIMEOUT_S)
    finally:
        del sys.modules["_fresh_title_lookup"]


# --------------------------------------------------------------------------- the song in hand


def _run_link_job(monkeypatch, title):
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    written: list = []
    _rig(monkeypatch, (URL, ["drums"], 4, "youtube", None, None), written)

    def fake_download(_url, _job, cap=None, meta=None):
        if title:
            meta["title"] = title
        return "https://tunnel.example/a.mp3", "cobalt"

    monkeypatch.setattr(pipeline, "download_audio", fake_download)
    asked: list = []
    monkeypatch.setattr(
        pipeline, "lookup_title", lambda u: asked.append(u) or Lookup(FOUND, "Looked up")
    )
    with pytest.raises(SeparationFailedError, match="sentinel"):
        asyncio.run(pipeline._run_pipeline(JOB))
    return written, asked


def test_a_song_whose_probe_was_blocked_is_named_by_the_lookup(monkeypatch):
    assert _run_link_job(monkeypatch, None) == ([(JOB, "Looked up")], [URL])


def test_a_song_the_probe_named_is_not_looked_up(monkeypatch):
    assert _run_link_job(monkeypatch, "Lucky Ticket") == ([(JOB, "Lucky Ticket")], [])


# ------------------------------------------------------------------------------- the thread


def test_poll_loop_survives_a_naming_thread_that_cannot_start(monkeypatch):
    starts: list = []

    def start():
        starts.append(1)
        raise RuntimeError("cannot start thread")

    monkeypatch.setattr(consumer, "start_title_backfill", start)
    consumer._safe_start_title_backfill()
    assert starts == [1]


def test_poll_loop_starts_the_naming_thread_once(monkeypatch):
    class Stop(Exception):
        pass

    starts: list = []

    async def reap():
        raise Stop

    monkeypatch.setattr(consumer.tmpdirs, "sweep_stale", lambda: 0)
    monkeypatch.setattr(consumer, "_safe_lifecycle_check", lambda: None)
    monkeypatch.setattr(consumer, "_safe_start_fetch_canary", lambda: None)
    monkeypatch.setattr(consumer, "start_title_backfill", lambda: starts.append(1))
    monkeypatch.setattr(consumer, "_safe_reap", reap)
    with pytest.raises(Stop):
        asyncio.run(consumer.poll_loop())
    assert starts == [1]


@pytest.mark.parametrize(
    "links, switch, stub, database, want",
    [
        ("true", "", "", True, True),
        ("true", "off", "", True, False),
        ("true", "0", "", True, False),
        ("false", "", "", True, False),
        ("true", "", "true", True, False),
        ("true", "", "", False, False),
    ],
)
def test_the_pass_runs_only_on_a_real_worker_with_links_on(
    monkeypatch, links, switch, stub, database, want
):
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", links)
    monkeypatch.setenv("TITLE_BACKFILL", switch)
    monkeypatch.setenv("STUB_MODE", stub)
    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/x" if database else "")
    assert title_lookup.enabled() is want


def test_the_thread_starts_once_as_a_daemon(monkeypatch):
    import threading

    gate = threading.Event()
    monkeypatch.setattr(title_lookup, "enabled", lambda: True)
    monkeypatch.setattr(title_lookup, "_thread", None)
    monkeypatch.setattr(title_lookup, "_loop", lambda: gate.wait(5))
    try:
        first, second = title_lookup.start_title_backfill(), title_lookup.start_title_backfill()
        assert first is second and first.daemon
    finally:
        gate.set()
        first.join(5)


def test_a_failing_pass_does_not_end_the_thread(monkeypatch):
    passes: list = []

    class Stop(Exception):
        pass

    def sleep(_s):
        if len(passes) == 2:
            raise Stop

    def one_pass():
        passes.append(1)
        raise psycopg.OperationalError("blip")

    monkeypatch.setattr(title_lookup.time, "sleep", sleep)
    monkeypatch.setattr(title_lookup, "name_finished_songs", one_pass)
    with pytest.raises(Stop):
        title_lookup._loop()
    assert len(passes) == 2


# ------------------------------------------------------------- finished songs, real Postgres

DB = os.environ.get("DATABASE_URL")
needs_db = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")
TAG = "title-backfill-test"


@pytest.fixture
def conn(monkeypatch):
    monkeypatch.setattr(title_lookup, "_no_title", set())
    monkeypatch.setattr(title_lookup, "_refused", set())
    # Other test files leave finished link rows behind (tests/test_consumer.py leaves 34); the
    # pass under test must read only this file's rows, or its exact counts depend on file order.
    monkeypatch.setattr(
        title_lookup,
        "_SELECT_SQL",
        title_lookup._SELECT_SQL.replace(
            " ORDER BY", f" AND client_fingerprint = '{TAG}' ORDER BY"
        ),
    )
    with psycopg.connect(DB, autocommit=True) as c:
        c.execute("DELETE FROM public.jobs WHERE client_fingerprint = %s", (TAG,))
        yield c
        c.execute("DELETE FROM public.jobs WHERE client_fingerprint = %s", (TAG,))


def _song(c, *, status="done", kind="youtube", url=LINK, title=None, ip="h", age_h=1.0) -> str:
    jid = str(uuid.uuid4())
    age = timedelta(hours=age_h)
    c.execute(
        "INSERT INTO public.jobs (id, input_kind, youtube_url, upload_r2_key, status, title, "
        "requested_stems, loop_length_bars, client_ip_hash, client_fingerprint, created_at, "
        "expires_at) VALUES (%s, %s, %s, %s, %s, %s, '{vocals}', 4, %s, %s, now() - %s, "
        "now() - %s + interval '24 hours')",
        (jid, kind, url, "k" if kind == "upload" else None, status, title, ip, TAG, age, age),
    )
    return jid


def _titles(c) -> dict:
    rows = c.execute(
        "SELECT id::text, title FROM public.jobs WHERE client_fingerprint = %s", (TAG,)
    )
    return dict(rows.fetchall())


@needs_db
def test_only_finished_unnamed_live_link_songs_are_named(conn, monkeypatch):
    unnamed = _song(conn)
    others = {
        _song(conn, title="Mine"): "Mine",
        _song(conn, status="failed"): None,
        _song(conn, status="downloading"): None,
        _song(conn, kind="upload", url=None): None,
        _song(conn, kind="upload"): None,
        _song(conn, url=""): None,
        _song(conn, ip="purged"): None,
        _song(conn, age_h=30): None,
    }
    monkeypatch.setattr(title_lookup, "lookup_title", lambda _u: Lookup(FOUND, "Lucky Ticket"))
    waits: list = []
    counts = title_lookup.name_finished_songs(sleep=waits.append)
    assert _titles(conn) == {unnamed: "Lucky Ticket", **others}
    assert counts == {"unnamed": 1, "named": 1, "no_title": 0, "refused": 0}
    assert waits == [title_lookup.PACE_S]


@needs_db
@pytest.mark.parametrize(
    "change, want",
    [
        ("title = 'Named meanwhile'", "Named meanwhile"),
        ("client_ip_hash = 'purged'", None),
        ("status = 'queued'", None),
        ("youtube_url = ''", None),
        ("created_at = now() - interval '30 hours', expires_at = now() - interval '6 hours'", None),
    ],
)
def test_a_song_that_changes_during_the_lookup_is_left_alone(conn, monkeypatch, change, want):
    jid = _song(conn)

    def lookup(_u):
        conn.execute(f"UPDATE public.jobs SET {change} WHERE id = %s", (jid,))
        return Lookup(FOUND, "Too late")

    monkeypatch.setattr(title_lookup, "lookup_title", lookup)
    counts = title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert _titles(conn) == {jid: want}
    assert counts["named"] == 0


@needs_db
def test_a_video_with_no_title_is_asked_once_per_process_and_a_refused_one_again(conn, monkeypatch):
    gone, busy = _song(conn, age_h=1), _song(conn, age_h=2, url=LINK.replace("dQw", "abc"))
    asked: list = []

    def lookup(url):
        asked.append(url)
        return Lookup(NO_TITLE if url == LINK else REFUSED)

    monkeypatch.setattr(title_lookup, "lookup_title", lookup)
    for _ in range(2):
        title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert [u == LINK for u in asked] == [True, False, False], "newest first, the refused one twice"
    assert _titles(conn) == {gone: None, busy: None}


@needs_db
def test_a_pass_stops_when_youtube_keeps_refusing(conn, monkeypatch):
    for _ in range(title_lookup.MAX_REFUSED_IN_A_ROW + 2):
        _song(conn)
    asked: list = []
    monkeypatch.setattr(title_lookup, "lookup_title", lambda u: asked.append(u) or Lookup(REFUSED))
    title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert len(asked) == title_lookup.MAX_REFUSED_IN_A_ROW


@needs_db
def test_a_pass_stops_when_the_worker_is_told_to_stop(conn, monkeypatch):
    _song(conn), _song(conn)

    class Draining:
        requested = False

    monkeypatch.setattr(title_lookup, "drain", Draining)

    def lookup(_u):
        Draining.requested = True
        return Lookup(FOUND, "One")

    monkeypatch.setattr(title_lookup, "lookup_title", lookup)
    title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert sorted(_titles(conn).values(), key=str) == [None, "One"]


# ------------------------------------------------------------------ waits, stops, logs and paid songs


def test_the_loop_waits_a_minute_then_six_hours_and_ends_on_drain(monkeypatch):
    class Draining:
        requested = False

    naps: list = []
    passes: list = []

    def nap(seconds):
        naps.append(seconds)
        assert len(naps) < 4, "the loop did not end when the worker was told to stop"

    def one_pass():
        passes.append(len(naps))
        Draining.requested = True

    monkeypatch.setattr(title_lookup, "drain", Draining)
    monkeypatch.setattr(title_lookup.time, "sleep", nap)
    monkeypatch.setattr(title_lookup, "name_finished_songs", one_pass)
    title_lookup._loop()
    assert naps == [title_lookup.FIRST_PASS_DELAY_S, title_lookup.PASS_INTERVAL_S]
    assert passes == [1], "the first pass runs after the first wait, and only once"


def test_a_failed_pass_logs_the_error_class_only(monkeypatch):
    logs: list = []

    class Stop(Exception):
        pass

    def sleep(_s):
        if logs:
            raise Stop

    def one_pass():
        raise psycopg.OperationalError(f"connection to {PROXY} failed")

    monkeypatch.setattr(title_lookup.time, "sleep", sleep)
    monkeypatch.setattr(title_lookup, "name_finished_songs", one_pass)
    monkeypatch.setattr(title_lookup, "log_structured", lambda *a, **k: logs.append((a, k)))
    with pytest.raises(Stop):
        title_lookup._loop()
    assert logs == [(("WARN", "title_backfill_failed"), {"error": "OperationalError"})]


def test_the_pipeline_log_line_carries_no_title_and_no_link(monkeypatch):
    logs: list = []
    real = pipeline.log_structured

    def record(level, event, **kw):
        logs.append((level, event, kw))
        real(level, event, **kw)

    monkeypatch.setattr(pipeline, "log_structured", record)
    _run_link_job(monkeypatch, None)
    assert [x for x in logs if x[1] == "title_lookup"] == [
        ("INFO", "title_lookup", {"job_id": JOB, "found": True})
    ]


def test_the_budget_also_cuts_a_dripping_body_on_the_proxy_route(youtube, monkeypatch):
    late = title_lookup.CALL_BUDGET_S + 1
    clock = iter([0.0, late, 0.0, late])
    monkeypatch.setattr(title_lookup.time, "monotonic", lambda: next(clock))
    assert title_lookup.lookup_title(LINK) == Lookup(REFUSED)
    assert [p for p, _ in youtube.seen] == [None, PROXY]


@needs_db
def test_a_pass_logs_its_counts_and_nothing_else(conn, monkeypatch):
    _song(conn)
    logs: list = []
    monkeypatch.setattr(title_lookup, "lookup_title", lambda _u: Lookup(FOUND, "Lucky Ticket"))
    monkeypatch.setattr(title_lookup, "log_structured", lambda *a, **k: logs.append((a, k)))
    title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert logs == [
        (
            ("INFO", "title_backfill_pass"),
            {"unnamed": 1, "named": 1, "no_title": 0, "refused": 0},
        )
    ]


@needs_db
def test_refusals_that_are_not_in_a_row_do_not_stop_the_pass(conn, monkeypatch):
    n = title_lookup.MAX_REFUSED_IN_A_ROW
    for _ in range(2 * n - 1):
        _song(conn)
    asked: list = []

    def lookup(url):
        asked.append(url)
        return Lookup(NO_TITLE) if len(asked) == n else Lookup(REFUSED)

    monkeypatch.setattr(title_lookup, "lookup_title", lookup)
    counts = title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert len(asked) == 2 * n - 1
    assert counts == {"unnamed": 2 * n - 1, "named": 0, "no_title": 1, "refused": 2 * n - 2}


@needs_db
def test_a_paying_owners_song_older_than_a_day_is_still_named(conn, monkeypatch):
    from tests.test_paid_retention import _cleanup_rows, _sub, _user

    with psycopg.connect(DB) as paid:
        _cleanup_rows(paid)
        try:
            owner = _user(paid, "titles")
            _sub(paid, owner, "active", timedelta(days=-10), timedelta(days=20))
            paid.commit()
            kept, gone = _song(conn, age_h=30), _song(conn, age_h=30)
            conn.execute("UPDATE public.jobs SET user_id = %s WHERE id = %s", (owner, kept))
            monkeypatch.setattr(
                title_lookup, "lookup_title", lambda _u: Lookup(FOUND, "Lucky Ticket")
            )
            title_lookup.name_finished_songs(sleep=lambda _s: None)
            assert _titles(conn) == {kept: "Lucky Ticket", gone: None}
        finally:
            conn.execute("DELETE FROM public.jobs WHERE client_fingerprint = %s", (TAG,))
            _cleanup_rows(paid)


@needs_db
def test_songs_youtube_keeps_refusing_do_not_block_older_ones(conn, monkeypatch):
    bad = LINK.replace("dQw", "abc")
    for n in range(title_lookup.MAX_REFUSED_IN_A_ROW):
        _song(conn, url=bad, age_h=1 + n / 100)
    old = _song(conn, age_h=3)
    monkeypatch.setattr(
        title_lookup,
        "lookup_title",
        lambda u: Lookup(REFUSED) if u == bad else Lookup(FOUND, "Old one"),
    )
    for _ in range(2):
        title_lookup.name_finished_songs(sleep=lambda _s: None)
    assert _titles(conn)[old] == "Old one"


def test_a_lookup_that_hangs_does_not_hold_the_song(monkeypatch):
    import threading

    gate = threading.Event()
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    written: list = []
    _rig(monkeypatch, (URL, ["drums"], 4, "youtube", None, None), written)
    monkeypatch.setattr(
        pipeline, "download_audio", lambda *_a, **_k: ("https://tunnel.example/a.mp3", "cobalt")
    )
    monkeypatch.setattr(pipeline, "LOOKUP_WALL_S", 0.05)
    monkeypatch.setattr(
        pipeline, "lookup_title", lambda _u: gate.wait(5) and Lookup(FOUND, "Too late")
    )

    async def run():
        try:
            await pipeline._run_pipeline(JOB)
        finally:
            gate.set()

    with pytest.raises(SeparationFailedError, match="sentinel"):
        asyncio.run(run())
    assert written == [(JOB, None)]


def test_a_broken_proxy_setting_costs_the_name_not_the_song(monkeypatch):
    def broken():
        raise ValueError("bad proxy setting")

    monkeypatch.setattr(title_lookup, "_ask", lambda _v, _p: Lookup(REFUSED))
    monkeypatch.setattr(title_lookup.ytdlp_client, "_sticky_proxy_url", broken)
    assert title_lookup.lookup_title(LINK) == Lookup(REFUSED)


def test_the_pipeline_waits_twenty_seconds_at_most():
    assert pipeline.LOOKUP_WALL_S == 20.0


@needs_db
def test_a_refused_song_is_paced_like_any_other(conn, monkeypatch):
    _song(conn)
    _song(conn)
    naps: list = []
    monkeypatch.setattr(title_lookup, "lookup_title", lambda _u: Lookup(REFUSED))
    title_lookup.name_finished_songs(sleep=naps.append)
    assert naps == [title_lookup.PACE_S, title_lookup.PACE_S]
