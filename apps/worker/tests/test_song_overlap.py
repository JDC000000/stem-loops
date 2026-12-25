"""SONG_OVERLAP: the stem files are encoded and uploaded while the song is analysed.

The real _run_pipeline and the real retain_stems, with every edge (database, Replicate, R2,
ffmpeg, the analysis) replaced by a fake that writes what happened, in order, to one log.
"""

import asyncio
import contextlib
import gc
import os
import threading
import time

import pytest

from worker import consumer, pipeline, replicate_client, tmpdirs
from worker.errors import ExtractionFailedError, UploadFailedError
from worker.job_failure import JobNoLongerActive
from worker.shutdown import drain

JOB = "550e8400-e29b-41d4-a716-446655440000"
SIX = pipeline.ALL_STEMS


class _Song:
    """One song and its log. ``put_s`` is how long one upload takes; ``analysis`` runs inside
    extract_and_tag (raise there to fail the song)."""

    def __init__(self, monkeypatch, tmp_path):
        self.mp = monkeypatch
        self.log: list[str] = []
        self.rows: list[tuple] = []
        self.sentry: list = []
        self.beats: list[float] = []
        self.put_s = 0.02
        self.broken_puts: set[tuple[str, str]] = set()
        self.analysis = lambda: None
        self.first_put = threading.Event()
        self.marks = True
        self.scratch: str | None = None
        for var in ("STUB_MODE", "STEMLOOPS_AUDIO_FILE", "SONG_OVERLAP", "STEM_FILES_AT_ONCE"):
            monkeypatch.delenv(var, raising=False)
        monkeypatch.setenv("STEMLOOPS_AUDIO_URL", "https://example.test/a.wav")
        monkeypatch.setattr(tmpdirs, "WORK_ROOT", str(tmp_path / "work"))
        monkeypatch.setattr(pipeline, "_CPU_GATE", asyncio.Semaphore(1))
        for name, fake in {
            "_fetch_job": lambda _j: (None, list(SIX), 4, "upload", None, None),
            "_record_title": lambda *_a: None,
            "submit_or_reattach": lambda *_a: "pred",
            "poll_until_done": lambda *_a: ({}, 0.1),
            "_fetch_stems": self._fetch,
            "extract_and_tag": self._extract,
            "_maybe_run_chord_recognition": self._chords,
            "record_loops": lambda *_a, **_k: self.log.append("loops") or 1,
            "_encode_stem_opus": lambda path, *_a, **_k: path,
            "upload_stem": self._put,
            "delete_objects": lambda keys: self.log.extend(f"delete {k}" for k in keys),
            "set_status": self._status,
            "emit_event": self._event,
            "_fail": self._failed,
        }.items():
            monkeypatch.setattr(pipeline, name, fake)
        monkeypatch.setattr(pipeline.sentry_sdk, "capture_exception", self._capture)
        monkeypatch.setattr(pipeline.sentry_sdk, "capture_message", self._capture)
        monkeypatch.setattr(replicate_client, "_heartbeat", lambda _j: self.beats.append(1))

    def _capture(self, what=None, **_k):
        self.sentry.append(what)

    def _fetch(self, *_a):
        self.scratch = tmpdirs.mkdtemp()
        for name in SIX:
            with open(os.path.join(self.scratch, f"{name}.wav"), "wb") as f:
                f.write(b"RIFF")
        return {name: os.path.join(self.scratch, f"{name}.wav") for name in SIX}

    def _extract(self, *_a, **_k):
        self.log.append("extract")
        self.analysis()
        self.log.append("extracted")
        return [{"a": "loop"}], {"bpm": 120.0, "musical_key": "C major"}, {}, {}

    def _chords(self, *_a):
        self.log.append("chords")
        return {"chords": "ok", "reason": None}

    def _put(self, _job, stem, path, kind):
        self.log.append(f"start {stem} {kind}")
        self.first_put.set()
        time.sleep(self.put_s)
        if not os.path.exists(path):
            raise FileNotFoundError(path)
        if (stem, kind) in self.broken_puts:
            raise RuntimeError("R2 503")
        self.log.append(f"put {stem} {kind}")

    async def _status(self, _job, status):
        self.rows.append((status,))

    async def _event(self, _job, stage, phase, pct=None, detail=None):
        self.rows.append((stage, phase, pct, detail))

    async def _failed(self, _job, code, _message):
        self.log.append(f"failed {code}")
        return self.marks

    def run(self):
        asyncio.run(pipeline.run_pipeline(JOB))

    def fail_while_uploading(self, exc):
        def boom():
            assert self.first_put.wait(5), "the upload runs beside the analysis"
            raise exc

        self.analysis = boom

    def keys(self, word):
        """The files named in the log lines that start with ``word``, as R2 keys."""
        named = [line.split()[1:] for line in self.log if line.startswith(word + " ")]
        if word == "delete":
            return sorted(k for (k,) in named)
        key = {"play": pipeline.stem_play_r2_key, "download": pipeline.stem_download_r2_key}
        return sorted(key[kind](JOB, stem) for stem, kind in named)


@pytest.fixture
def song(monkeypatch, tmp_path):
    drain.reset()
    before = set(threading.enumerate())
    yield _Song(monkeypatch, tmp_path)
    drain.reset()
    for t in set(threading.enumerate()) - before:
        t.join(5)


def _no_upload_after(log, line):
    at = log.index(line)
    return not [x for x in log[at:] if x.startswith(("start ", "put "))]


# ------------------------------------------------------------------ the two orders


def test_the_files_go_up_while_the_song_is_analysed(song):
    song.analysis = lambda: song.first_put.wait(5) or pytest.fail("no upload yet")
    song.run()
    assert song.log.index("extract") < song.log.index("extracted")
    assert len(song.keys("put")) == 12
    assert song.rows[-1] == ("done",)
    assert song.keys("delete") == [] and song.sentry == []


def test_the_song_is_done_only_after_the_last_file(song):
    song.put_s = 0.2
    seen = []

    async def status(_job, status):
        seen.append((status, len(song.keys("put"))))

    song.mp.setattr(pipeline, "set_status", status)
    song.run()
    assert seen[-1] == ("done", 12)


def test_switched_off_is_the_old_order(song):
    song.mp.setenv("SONG_OVERLAP", "0")
    song.analysis = lambda: song.first_put.wait(0.2)
    song.run()
    assert song.log[:4] == ["extract", "extracted", "chords", "loops"]
    assert len(song.log) == 4 + 24


def test_the_job_page_reads_the_same_rows_either_way(song):
    song.run()
    side_by_side = list(song.rows)
    song.rows.clear()
    song.mp.setenv("SONG_OVERLAP", "0")
    song.run()
    assert side_by_side == song.rows
    assert [r[0] for r in song.rows if len(r) == 1] == [
        "downloading",
        "separating",
        "extracting",
        "uploading",
        "done",
    ]
    assert song.rows[-2][3]["stems"]["complete"] is True


@pytest.mark.parametrize("fails", [False, True])
def test_every_song_logs_the_memory_in_use_once_its_files_are_gone(song, fails):
    said = []

    def log(_level, event, **detail):
        if event == "song_memory":
            said.append((detail["job_id"], detail["rss_mb"], os.path.exists(song.scratch)))

    song.mp.setattr(pipeline, "log_structured", log)
    song.mp.setattr(pipeline, "_rss_mb", lambda: 321.0)
    if fails:
        song.fail_while_uploading(ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError) if fails else contextlib.nullcontext():
        song.run()
    assert said == [(JOB, 321.0, False)]


def test_the_memory_in_use_is_read_from_proc():
    assert os.path.exists("/proc/self/statm") is (pipeline._rss_mb() is not None)
    assert (pipeline._rss_mb() or 1) > 0


def test_two_songs_never_share_the_cpu_gate(song):
    """Each song's own two steps overlap; two songs' steps do not."""
    now: set[str] = set()
    most = []

    def step(kind, out):
        def f(job, *_a, **_k):
            now.add(job)
            most.append(len(now))
            time.sleep(0.1 if kind == "analyse" else 0.2)
            most.append(len(now))
            return out

        return f

    six = {"play": list(SIX), "download": list(SIX)}
    song.mp.setattr(pipeline, "extract_and_tag", step("analyse", ([], {"bpm": None}, {}, {})))
    song.mp.setattr(pipeline, "retain_stems", step("upload", six))

    async def status(job, status):
        if status == "done":
            now.discard(job)

    song.mp.setattr(pipeline, "set_status", status)

    async def both():
        await asyncio.gather(pipeline.run_pipeline("a"), pipeline.run_pipeline("b"))

    asyncio.run(both())
    assert set(most) == {1}


# ------------------------------------------------------------------ the analysis fails


@pytest.mark.parametrize(
    "exc,code",
    [
        (ExtractionFailedError("too short"), "EXTRACTION_FAILED"),
        (RuntimeError("unplanned"), "INTERNAL_ERROR"),
    ],
)
def test_a_failed_analysis_ends_the_upload_first_and_then_deletes_its_files(song, exc, code):
    song.put_s = 0.2
    song.fail_while_uploading(exc)
    with pytest.raises(type(exc)):
        song.run()
    failed = f"failed {code}"
    assert _no_upload_after(song.log, failed), song.log
    assert song.keys("put") and song.keys("put") == song.keys("start")
    assert song.keys("delete") == song.keys("put")
    assert all(song.log.index(x) > song.log.index(failed) for x in song.log if x[:6] == "delete")
    assert "chords" not in song.log, "the paid chord request needs a song that was analysed"


def test_a_failed_song_does_not_send_the_files_that_had_not_begun(song):
    song.put_s = 0.2
    song.fail_while_uploading(ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError):
        song.run()
    # three stems in hand (STEM_FILES_AT_ONCE), one file each
    assert len(song.keys("start")) <= 3, song.log


def test_the_files_left_out_of_a_failed_song_are_not_reported_as_a_defect(song):
    song.fail_while_uploading(ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError):
        song.run()
    assert song.sentry == []


@pytest.mark.parametrize("exc", [ExtractionFailedError("too short"), RuntimeError("unplanned")])
def test_a_job_somebody_else_ended_keeps_its_files(song, exc):
    """Review B-1: the files may belong to the run that ended the job as 'done'."""
    song.marks = False
    song.fail_while_uploading(exc)
    with pytest.raises(type(exc)):
        song.run()
    assert song.keys("put") and song.keys("delete") == []


def test_a_zombie_run_ends_its_upload_and_deletes_nothing(song):
    song.put_s = 0.2
    song.fail_while_uploading(JobNoLongerActive(JOB))
    gone = []
    real = pipeline.shutil.rmtree
    song.mp.setattr(
        tmpdirs.shutil,
        "rmtree",
        lambda d, **k: gone.append(len(song.keys("start")) - len(song.keys("put"))) or real(d, **k),
    )
    with pytest.raises(JobNoLongerActive):
        song.run()
    assert gone and set(gone) == {0}, "no scratch dir goes while a file is going up"
    assert song.keys("delete") == []
    assert not [x for x in song.log if x.startswith("failed")]


def test_the_upload_ends_before_the_song_can_go_back_in_the_queue(song):
    """After the requeue another slot may claim it and write the same files."""

    async def retry(_job, _code):
        song.log.append("requeued")
        return True

    song.put_s = 0.2
    song.mp.setattr(pipeline, "_schedule_auto_retry", retry)
    song.fail_while_uploading(ExtractionFailedError("any code"))
    song.run()
    assert _no_upload_after(song.log, "requeued"), song.log
    assert song.keys("put") == song.keys("start"), "every file in hand had ended"
    assert song.keys("delete") == []


def test_the_wait_for_the_last_files_is_heartbeated(song):
    song.put_s = 0.5
    song.mp.setattr(replicate_client, "HEARTBEAT_SECONDS", 0.02)
    song.fail_while_uploading(ExtractionFailedError("too short"))
    counted = []
    real = pipeline._EarlyUpload.end

    async def end(self):
        before = len(song.beats)
        report = await real(self)
        counted.append(len(song.beats) - before)
        return report

    song.mp.setattr(pipeline._EarlyUpload, "end", end)
    with pytest.raises(ExtractionFailedError):
        song.run()
    assert counted[0] >= 3


@pytest.mark.parametrize("stopped_in", ["encode", "play"])
def test_a_stopped_upload_begins_no_further_step(song, stopped_in):
    """Two stems encode, four wait: a stop during the encode sends nothing and encodes no more."""
    stop = threading.Event()
    encoded = []

    def encode(path, _out, stem, **_k):
        encoded.append(stem)
        time.sleep(0.1)
        if stopped_in == "encode":
            stop.set()
        return path

    put = song._put

    def upload(job, stem, path, kind):
        put(job, stem, path, kind)
        stop.set()

    song.mp.setattr(pipeline, "_encode_stem_opus", encode)
    song.mp.setattr(pipeline, "upload_stem", upload)
    paths = song._fetch()

    async def early():
        pipeline._upload_stop.set(stop)
        return await asyncio.to_thread(pipeline.retain_stems, JOB, paths)

    report = asyncio.run(early())
    assert report["stopped"] is True and report["complete"] is False
    if stopped_in == "encode":
        assert len(encoded) == 2 and song.log == []
    else:
        assert report["play"] and report["download"] == []


# ------------------------------------------------------------------ the upload fails


def test_a_short_stem_set_fails_after_the_analysis_as_before(song):
    song.broken_puts = {("bass", "play")}
    song.analysis = lambda: time.sleep(0.4)
    with pytest.raises(UploadFailedError) as ei:
        song.run()
    assert ei.value.failure_reason == "partial_stem_set"
    failed = song.log.index("failed UPLOAD_FAILED")
    assert song.log.index("loops") < failed
    assert song.keys("delete") == song.keys("put") and len(song.keys("put")) == 11
    assert ("uploading", "started", 90, None) in song.rows
    assert not [r for r in song.rows if r[:2] == ("uploading", "completed")]


def test_an_unplanned_upload_error_fails_the_job_after_the_analysis(song):
    song.mp.setattr(pipeline, "_encode_stem_opus", lambda *_a, **_k: {}["unplanned"])
    with pytest.raises(KeyError, match="unplanned"):
        song.run()
    assert song.log[-1] == "failed INTERNAL_ERROR" and "loops" in song.log


def test_when_both_fail_the_job_gets_the_analysis_error(song):
    """The code decides the refund: a song that is too short stays the song's fault."""
    song.mp.setattr(pipeline, "retain_stems", lambda *_a: {}["unplanned"])
    song.analysis = lambda: (_ for _ in ()).throw(ExtractionFailedError("too short"))
    with pytest.raises(ExtractionFailedError):
        song.run()
    assert [x for x in song.log if x.startswith("failed")] == ["failed EXTRACTION_FAILED"]


def test_a_failure_after_the_files_were_handed_over_deletes_nothing(song):
    async def event(_job, stage, phase, **_k):
        if (stage, phase) == ("uploading", "completed"):
            raise RuntimeError("database gone")

    song.mp.setattr(pipeline, "emit_event", event)
    with pytest.raises(RuntimeError, match="database gone"):
        song.run()
    assert "failed INTERNAL_ERROR" in song.log and song.keys("delete") == []


# ------------------------------------------------------------------ the run is cancelled


def _cancel_while_uploading(song, *, during=None):
    """Cancel a run as the drain and the wall-clock deadline do. Returns how long it took to
    let go; the loop's threads have ended when this returns."""
    hold = threading.Event()
    if during == "end":
        song.fail_while_uploading(ExtractionFailedError("too short"))
    elif during is None:  # still analysing; "result": the analysis is done, the files are not
        song.analysis = lambda: hold.wait(5)
    unread = []

    async def scenario():
        asyncio.get_running_loop().set_exception_handler(lambda _l, c: unread.append(c))
        run = asyncio.create_task(pipeline.run_pipeline(JOB))
        assert await asyncio.to_thread(song.first_put.wait, 5)
        await asyncio.sleep(0.05)
        began = time.monotonic()
        run.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await run
        assert run.cancelled()
        took = time.monotonic() - began
        assert not os.path.exists(song.scratch)
        hold.set()
        return took

    took = asyncio.run(scenario())
    gc.collect()  # asyncio reports an unread error when its task goes
    assert unread == []
    return took


@pytest.mark.parametrize("during", [None, "result", "end"])
def test_a_cancelled_run_lets_go_at_once_and_reports_no_defect(song, during):
    song.put_s = 0.6
    took = _cancel_while_uploading(song, during=during)
    assert took < 0.4, "the drain has 30 s for everything after its budget"
    assert len(song.keys("start")) <= 3, "nothing new begins"
    assert song.sentry == []
    assert not [x for x in song.log if x.startswith(("failed", "delete"))]


def test_a_cancelled_upload_that_broke_is_not_reported_later(song):
    song.put_s = 0.2

    def broken(*_a):
        song.first_put.set()
        raise KeyError("unplanned")

    song.mp.setattr(pipeline, "retain_stems", broken)
    _cancel_while_uploading(song)
    assert song.sentry == []


def test_a_drained_song_is_released_and_its_rerun_finishes(song):
    """Through the consumer: the budget runs out while both threads are busy."""
    released = []
    hold = threading.Event()
    song.put_s = 0.3
    song.analysis = lambda: hold.wait(5)
    song.mp.setenv("WORKER_DRAIN_SECONDS", "0.05")

    class _Conn:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def execute(self, *_a):
            return self

        async def fetchone(self):
            return (JOB,)

        async def commit(self):
            return None

    async def connect(*_a, **_k):
        return _Conn()

    async def brake(_url):
        return type("B", (), {"engaged": False})()

    async def release(job):
        released.append(job)
        return True

    song.mp.setattr(consumer.psycopg.AsyncConnection, "connect", connect)
    song.mp.setattr(consumer, "brake_state", brake)
    song.mp.setattr(consumer, "release_for_drain", release)

    async def scenario():
        run = asyncio.create_task(consumer.claim_and_run())
        assert await asyncio.to_thread(song.first_put.wait, 5)
        drain.request("SIGTERM")
        assert await run is True
        hold.set()

    asyncio.run(scenario())
    assert released == [JOB]
    assert song.sentry == [] and len(song.keys("start")) <= 3
    assert not [x for x in song.log if x.startswith(("failed", "delete"))]

    drain.reset()
    song.log.clear()
    song.analysis = lambda: None
    song.run()
    assert len(song.keys("put")) == 12 and song.rows[-1] == ("done",)
