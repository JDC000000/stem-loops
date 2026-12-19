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

from worker import consumer, pipeline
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
