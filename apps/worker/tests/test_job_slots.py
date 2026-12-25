"""Jon 2026-12-19: several users must convert at the same time on the one worker machine.

consumer: WORKER_JOB_SLOTS jobs run at once (default 2, clamped 1..4).
pipeline: the YouTube download and the CPU/memory-heavy stages (extracting -> done) stay one
at a time per process (stage gates), so job B's download/separation overlaps job A's
extraction without raising the YouTube fetch rate or the memory peak.

No DB: every DB/network seam is replaced with a fake.
"""

import asyncio
import threading
import time

import pytest

from worker import consumer, loop_cutter, pipeline
from worker.job_failure import JobNoLongerActive
from worker.shutdown import drain


@pytest.fixture(autouse=True)
def _fresh_drain(monkeypatch):
    monkeypatch.delenv("WORKER_DRAIN_SECONDS", raising=False)
    monkeypatch.delenv("JOB_WALL_TIMEOUT_SECONDS", raising=False)
    drain.reset()
    yield
    drain.reset()


@pytest.mark.parametrize(
    ("raw", "want"),
    [(None, 2), ("", 2), ("1", 1), ("3", 3), ("4", 4), ("9", 4), ("0", 1), ("-2", 1), ("x", 2)],
)
def test_job_slots_default_and_clamp(monkeypatch, raw, want):
    if raw is None:
        monkeypatch.delenv("WORKER_JOB_SLOTS", raising=False)
    else:
        monkeypatch.setenv("WORKER_JOB_SLOTS", raw)
    assert consumer._job_slots() == want


def _quiet_startup(monkeypatch):
    async def nothing():
        return 0

    async def no_cut():
        return False

    monkeypatch.setattr(consumer.tmpdirs, "sweep_stale", lambda: 0)
    monkeypatch.setattr(consumer, "reap_stale_jobs", nothing)
    monkeypatch.setattr(consumer, "reap_stale_requests", nothing)
    monkeypatch.setattr(consumer, "sweep_expired", nothing)
    monkeypatch.setattr(consumer, "start_r2_lifecycle_check", lambda: None)
    monkeypatch.setattr(consumer, "start_artifact_audit", lambda: None)
    monkeypatch.setattr(consumer, "start_fetch_canary", lambda: None)
    monkeypatch.setattr(consumer, "claim_and_cut", no_cut)
    monkeypatch.setattr(consumer, "POLL_INTERVAL", 0.01)


def _max_jobs_in_flight(monkeypatch, slots: str) -> int:
    """poll_loop with fake jobs that each wait (briefly) for a second job to be in flight."""
    _quiet_startup(monkeypatch)
    monkeypatch.setenv("WORKER_JOB_SLOTS", slots)
    state = {"now": 0, "max": 0, "done": 0}

    async def fake_claim_and_run():
        state["now"] += 1
        state["max"] = max(state["max"], state["now"])
        for _ in range(30):  # up to 0.3 s for a sibling slot to start a job too
            if state["now"] >= 2:
                break
            await asyncio.sleep(0.01)
        state["now"] -= 1
        state["done"] += 1
        if state["done"] >= 4:
            drain.request("SIGTERM")
        return True

    monkeypatch.setattr(consumer, "claim_and_run", fake_claim_and_run)

    async def bounded():
        await asyncio.wait_for(consumer.poll_loop(), timeout=10)

    asyncio.run(bounded())
    assert state["now"] == 0  # poll_loop returned only after every slot's job finished
    return state["max"]


def test_two_slots_run_two_jobs_at_once(monkeypatch):
    assert _max_jobs_in_flight(monkeypatch, "2") == 2


def test_one_slot_keeps_one_job_at_a_time(monkeypatch):
    assert _max_jobs_in_flight(monkeypatch, "1") == 1


def test_extra_slots_stop_claiming_after_a_drain(monkeypatch):
    """After the drain no slot claims again, and poll_loop waits for the slots to return."""
    _quiet_startup(monkeypatch)
    monkeypatch.setenv("WORKER_JOB_SLOTS", "3")
    calls = {"n": 0, "after": 0}

    async def claim():
        if drain.requested:
            calls["after"] += 1
        calls["n"] += 1
        if calls["n"] == 3:
            drain.request("SIGTERM")
        await asyncio.sleep(0.02)
        return True

    monkeypatch.setattr(consumer, "claim_and_run", claim)
    asyncio.run(asyncio.wait_for(consumer.poll_loop(), timeout=10))
    assert calls["after"] == 0


class _Overlap:
    """Counts how many threads are inside a stage at once."""

    def __init__(self):
        self.lock = threading.Lock()
        self.now = 0
        self.max = 0

    def enter_and_stop(self, *_a, **_k):
        with self.lock:
            self.now += 1
            self.max = max(self.max, self.now)
        time.sleep(0.2)
        with self.lock:
            self.now -= 1
        raise JobNoLongerActive("stop here")


def _fake_pipeline_seams(monkeypatch):
    async def nothing(*_a, **_k):
        return None

    monkeypatch.setattr(pipeline, "set_status", nothing)
    monkeypatch.setattr(pipeline, "emit_event", nothing)
    monkeypatch.delenv("STUB_MODE", raising=False)
    monkeypatch.delenv("STEMLOOPS_AUDIO_FILE", raising=False)


async def _two_runs():
    async def one(job_id):
        await pipeline.run_pipeline(job_id)

    return await asyncio.gather(one("job-a"), one("job-b"), return_exceptions=True)


def test_download_gate_keeps_youtube_fetches_one_at_a_time(monkeypatch):
    _fake_pipeline_seams(monkeypatch)
    monkeypatch.delenv("STEMLOOPS_AUDIO_URL", raising=False)
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    monkeypatch.setattr(
        pipeline,
        "_fetch_job",
        lambda job_id: (
            "https://www.youtube.com/watch?v=aaaaaaaaaaa",
            ["drums"],
            4,
            "link",
            None,
            None,
        ),
    )
    seen = _Overlap()
    monkeypatch.setattr(pipeline, "download_audio", seen.enter_and_stop)
    results = asyncio.run(_two_runs())
    assert all(isinstance(r, JobNoLongerActive) for r in results), results
    assert seen.max == 1


def test_cpu_gate_keeps_extraction_one_at_a_time_and_is_released(monkeypatch):
    _fake_pipeline_seams(monkeypatch)
    monkeypatch.setenv("STEMLOOPS_AUDIO_URL", "https://example.test/a.wav")
    monkeypatch.setattr(
        pipeline, "_fetch_job", lambda job_id: (None, ["drums"], 4, "link", None, None)
    )
    monkeypatch.setattr(pipeline, "submit_or_reattach", lambda job_id, src: "pred")
    monkeypatch.setattr(pipeline, "poll_until_done", lambda job_id, pred: ({}, 0.0))
    monkeypatch.setattr(pipeline, "_fetch_stems", lambda *_a, **_k: {})
    seen = _Overlap()
    monkeypatch.setattr(pipeline, "extract_and_tag", seen.enter_and_stop)
    results = asyncio.run(_two_runs())
    assert all(isinstance(r, JobNoLongerActive) for r in results), results
    assert seen.max == 1
    # released whatever way the job ended: a third run can take it at once
    assert pipeline._CPU_GATE._value == 1
    assert pipeline._DOWNLOAD_GATE._value == 1


def test_poll_loop_waits_for_every_slot_job_before_returning(monkeypatch):
    """A drain must not leave a slot's job running after poll_loop returns (main.py exits the
    process right after it): the slot's job is finished or released first."""
    _quiet_startup(monkeypatch)
    monkeypatch.setenv("WORKER_JOB_SLOTS", "2")
    state = {"calls": 0, "slow_running": False}

    async def claim():
        state["calls"] += 1
        if state["calls"] == 1:  # the main loop: let the slot start, then drain
            await asyncio.sleep(0.05)
            drain.request("SIGTERM")
            return True
        state["slow_running"] = True
        await asyncio.sleep(0.3)
        state["slow_running"] = False
        return True

    monkeypatch.setattr(consumer, "claim_and_run", claim)

    async def scenario():
        await asyncio.wait_for(consumer.poll_loop(), timeout=10)
        return state["slow_running"], state["calls"]

    still_running, calls = asyncio.run(scenario())
    assert calls == 2 and still_running is False


# ---- R1 (fable) additions: kill m01, m02, m03, m04 ----
@pytest.fixture(autouse=True)
def _fresh_gates(monkeypatch):
    """An asyncio.Semaphore binds to the first loop it is contended on; every test here uses
    its own asyncio.run loop, so each test gets its own gates."""
    monkeypatch.setattr(pipeline, "_DOWNLOAD_GATE", asyncio.Semaphore(1))
    monkeypatch.setattr(pipeline, "_CPU_GATE", asyncio.Semaphore(1))


def _fast_heartbeat(monkeypatch) -> list[str]:
    from worker import replicate_client

    beats: list[str] = []
    monkeypatch.setattr(replicate_client, "HEARTBEAT_SECONDS", 0.01)
    monkeypatch.setattr(replicate_client, "_heartbeat", beats.append)
    return beats


def _stop(*_a, **_k):
    raise JobNoLongerActive("stop here")


def test_waiting_for_the_cpu_gate_is_heartbeated(monkeypatch):
    """A job waiting its turn for extraction must keep bumping updated_at, or the reaper
    (300 s stale window) re-queues a live job and it runs twice."""
    _fake_pipeline_seams(monkeypatch)
    monkeypatch.setenv("STEMLOOPS_AUDIO_URL", "https://example.test/a.wav")
    monkeypatch.setattr(
        pipeline, "_fetch_job", lambda job_id: (None, ["drums"], 4, "link", None, None)
    )
    monkeypatch.setattr(pipeline, "submit_or_reattach", lambda job_id, src: "pred")
    monkeypatch.setattr(pipeline, "poll_until_done", lambda job_id, pred: ({}, 0.0))
    monkeypatch.setattr(pipeline, "_fetch_stems", lambda *_a, **_k: {})
    monkeypatch.setattr(pipeline, "extract_and_tag", _stop)
    beats = _fast_heartbeat(monkeypatch)
    at_gate = asyncio.Event()

    async def emit(job_id, stage, phase, **_k):
        if (stage, phase) == ("separating", "completed"):
            at_gate.set()

    monkeypatch.setattr(pipeline, "emit_event", emit)

    async def scenario():
        await pipeline._CPU_GATE.acquire()  # another job is extracting
        run = asyncio.create_task(pipeline.run_pipeline("job-b"))
        await asyncio.wait_for(at_gate.wait(), timeout=5)
        await asyncio.sleep(0.05)
        before = len(beats)
        await asyncio.sleep(0.3)
        waited = len(beats) - before
        assert not run.done()  # still waiting for the gate
        pipeline._CPU_GATE.release()
        with pytest.raises(JobNoLongerActive):
            await asyncio.wait_for(run, timeout=5)
        return waited

    assert asyncio.run(scenario()) >= 3


def test_waiting_for_the_download_gate_is_heartbeated(monkeypatch):
    _fake_pipeline_seams(monkeypatch)
    monkeypatch.delenv("STEMLOOPS_AUDIO_URL", raising=False)
    monkeypatch.setenv("ALLOW_YOUTUBE_INPUT", "true")
    monkeypatch.setattr(
        pipeline,
        "_fetch_job",
        lambda job_id: (
            "https://www.youtube.com/watch?v=aaaaaaaaaaa",
            ["drums"],
            4,
            "link",
            None,
            None,
        ),
    )
    monkeypatch.setattr(pipeline, "download_audio", _stop)
    beats = _fast_heartbeat(monkeypatch)

    async def scenario():
        await pipeline._DOWNLOAD_GATE.acquire()  # another job is fetching
        run = asyncio.create_task(pipeline.run_pipeline("job-b"))
        await asyncio.sleep(0.4)
        waited = len(beats)
        assert not run.done()
        pipeline._DOWNLOAD_GATE.release()
        with pytest.raises(JobNoLongerActive):
            await asyncio.wait_for(run, timeout=5)
        return waited

    assert asyncio.run(scenario()) >= 3


def test_cpu_gate_is_held_through_stem_retention(monkeypatch):
    """The gate covers extracting -> done: job B must not start extracting while job A is
    still encoding and uploading its stems (that is the memory peak the gate exists for).
    One step after the other here, so one counter serves both stages; the same rule with a
    job's own two stages side by side is in tests/test_song_overlap.py."""
    monkeypatch.setenv("SONG_OVERLAP", "0")
    _fake_pipeline_seams(monkeypatch)
    monkeypatch.setenv("STEMLOOPS_AUDIO_URL", "https://example.test/a.wav")
    monkeypatch.setattr(
        pipeline, "_fetch_job", lambda job_id: (None, ["drums"], 4, "link", None, None)
    )
    monkeypatch.setattr(pipeline, "submit_or_reattach", lambda job_id, src: "pred")
    monkeypatch.setattr(pipeline, "poll_until_done", lambda job_id, pred: ({}, 0.0))
    monkeypatch.setattr(pipeline, "_fetch_stems", lambda *_a, **_k: {})
    monkeypatch.setattr(pipeline, "_chords_shadow_enabled", lambda: False)
    monkeypatch.setattr(pipeline, "_maybe_run_chord_recognition", lambda *_a, **_k: None)
    monkeypatch.setattr(pipeline, "_with_chords_marker", lambda job_id, detail, outcome: detail)
    monkeypatch.setattr(pipeline, "record_loops", lambda *_a, **_k: 0)
    heavy = _Overlap()  # one counter for both heavy stages: they must never overlap

    def extract(*_a, **_k):
        with heavy.lock:
            heavy.now += 1
            heavy.max = max(heavy.max, heavy.now)
        time.sleep(0.05)
        with heavy.lock:
            heavy.now -= 1
        return [], {}, None, None

    monkeypatch.setattr(pipeline, "extract_and_tag", extract)
    monkeypatch.setattr(pipeline, "retain_stems", heavy.enter_and_stop)
    results = asyncio.run(_two_runs())
    assert all(isinstance(r, JobNoLongerActive) for r in results), results
    assert heavy.max == 1
    assert pipeline._CPU_GATE._value == 1


def test_a_claim_error_does_not_kill_an_extra_slot(monkeypatch):
    """A DB blip in claim_and_run must not end the slot: the worker would silently fall back
    to one job at a time until the next deploy."""
    monkeypatch.setattr(consumer, "POLL_INTERVAL", 0.01)
    calls = {"n": 0}

    async def claim():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("connection refused")
        drain.request("SIGTERM")
        return False

    monkeypatch.setattr(consumer, "claim_and_run", claim)
    asyncio.run(asyncio.wait_for(consumer._job_slot_loop(1), timeout=5))
    assert calls["n"] == 2


def test_loop_cut_runs_under_the_cpu_gate(monkeypatch):
    """A loop cut decodes up to six stems: it must hold the same gate as a job's extraction,
    so the main loop's cut never overlaps another slot's job (#1023 R1, sonnet B1)."""
    seen = {}

    def fake_cut(job_id, paths):
        seen["locked"] = pipeline._CPU_GATE.locked()
        return 1

    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda j, s: {"drums": "x.wav"})
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", fake_cut)
    assert asyncio.run(loop_cutter._cut_request("job-1")) == 1
    assert seen["locked"] is True
    assert pipeline._CPU_GATE._value == 1


# ---- R2 (fable) additions: kill m09, m10 (again), L5, L6 ----
# Captured at import, before the autouse _fresh_gates fixture swaps them: the fixture would
# otherwise hide a production gate that admits two jobs.
_PRODUCTION_GATES = (pipeline._DOWNLOAD_GATE, pipeline._CPU_GATE)


def test_production_gates_admit_one_job_each():
    assert [gate._value for gate in _PRODUCTION_GATES] == [1, 1]


def test_loop_cut_frees_the_cpu_gate_when_the_cut_raises(monkeypatch):
    """A failing cut must not keep the gate: every later job would wait at extracting."""

    def boom(job_id, paths):
        raise RuntimeError("bad stem")

    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", lambda j, s: {"drums": "x.wav"})
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", boom)
    with pytest.raises(RuntimeError):
        asyncio.run(loop_cutter._cut_request("job-1"))
    assert pipeline._CPU_GATE._value == 1


def test_loop_cut_downloads_its_stems_outside_the_cpu_gate(monkeypatch):
    """Only the decode holds the gate: a slow R2 download must not stall a job's extraction."""
    seen = {}

    def download(job_id, stems):
        seen["locked"] = pipeline._CPU_GATE.locked()
        return {"drums": "x.wav"}

    monkeypatch.setattr(loop_cutter, "_uncut_stems", lambda j: ["drums"])
    monkeypatch.setattr(loop_cutter, "_download_stems", download)
    monkeypatch.setattr(loop_cutter, "cut_recorded_loops", lambda j, p: 1)
    assert asyncio.run(loop_cutter._cut_request("job-1")) == 1
    assert seen["locked"] is False
