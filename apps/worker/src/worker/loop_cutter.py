"""On-demand loop cutting: the second claim loop (migration 033).

Jon, 2026-11-11: "only do the processing work to create loops when the user asks
for the loops to be created." `pipeline.record_loops` now describes every loop
without cutting it; this module is what cuts them when someone asks.

WHY A SECOND CLAIM LOOP AND NOT A SECOND `jobs.status`
-----------------------------------------------------
`jobs.status` is CHECK (status IN ('queued','downloading','separating',
'extracting','uploading','done','failed')) — 001_jobs.sql — and `consumer.py`
claims fresh work with `WHERE status='queued'`. Putting "cutting loops" on that
column would mean a loop request got claimed as a separation. So requests live in
their own table and are claimed the same way: `SELECT … FOR UPDATE SKIP LOCKED`,
exactly the shape `consumer.claim_and_run` uses on `jobs`. No broker, per
consumer.py's header: "No Redis, no sidecar."

THE TWO CONCURRENCY GUARANTEES, AND WHICH MECHANISM PROVIDES EACH
-----------------------------------------------------------------
  1. Two workers never cut the same request. `FOR UPDATE SKIP LOCKED` inside the
     claiming UPDATE: the loser's subquery skips the row the winner has locked
     and returns no row, so the loser claims nothing rather than blocking.
  2. One job never has two live requests. `loop_requests_live_idx`, a UNIQUE
     index on (job_id) WHERE status IN ('queued','running'). This is a WRITE-side
     guarantee and belongs to the API route, not here: two simultaneous POSTs
     cannot both insert, and the loser gets 23505.
Both are pinned by tests/test_loop_cutter.py, under real contention, against a
real Postgres.

WHERE THE AUDIO COMES FROM
--------------------------
The full-length stem WAVs V3-J2 already retains: `{job_id}/_stems/dl/{stem}.wav`
(r2_uploader.stem_download_r2_key). Those are the same bytes `extract_loops` saw,
so a row cut here is byte-identical to what the eager cut used to produce — the
cut is a pure slice of a stored WAV at the row's own start/end, with no beat grid
re-fit and no re-extraction. If a stem is missing (a retention sweep got there
first, or V3-J2 stem retention was incomplete for that job), the rows for that
stem are skipped and the request still closes `done` with a lower count: a
partial cut is better than a failed one, and the count is reported.
"""

from __future__ import annotations

import asyncio
import contextvars
import os
from collections.abc import Callable

import psycopg
import sentry_sdk

from . import pipeline as _pipeline
from . import tmpdirs
from .logger import log_structured
from .pipeline import cut_recorded_loops
from .shutdown import drain
from .storage.r2_uploader import download_object, stem_download_r2_key

DATABASE_URL = os.environ.get("DATABASE_URL", "")

# A claimed request with no worker behind it any more. The cut has no heartbeat
# (it is one bounded pass over a known row set), so staleness is measured from
# `claimed_at`. 900 s is generous: 60 loops at the measured 27.9 ms of CPU plus
# six stem downloads is seconds, not minutes.
STALE_SECONDS = int(os.environ.get("LOOP_CUT_STALE_SECONDS", "900"))

# Wall-clock deadline for one cut (issue #670). The cut runs inline in `poll_loop`, so a hung
# R2 download (botocore's read timeout is per read; a trickling connection never trips it)
# would stall every claim, the reaper and the retention sweep. It MUST stay below
# STALE_SECONDS, otherwise the staleness reaper could close a request this worker is still
# legitimately cutting.
LOOP_CUT_WALL_DEFAULT = 600.0

# True while this task's cut is only waiting for pipeline._CPU_GATE (no thread of its own is
# running). claim_and_cut reads it when the wall deadline fires (#1023 R2).
_WAITING_FOR_GATE: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "loop_cut_waiting_for_gate", default=False
)


def _cut_wall_timeout() -> float:
    """LOOP_CUT_WALL_SECONDS, or the default when unset/invalid/<=0/inf/nan/>= STALE_SECONDS.

    Mirrors consumer._job_wall_timeout, plus the upper bound against STALE_SECONDS.
    """
    default = LOOP_CUT_WALL_DEFAULT
    if not default < STALE_SECONDS:  # STALE lowered by env: stay strictly below it
        default = STALE_SECONDS * 2 / 3
    raw = os.environ.get("LOOP_CUT_WALL_SECONDS", "").strip()
    try:
        value = float(raw) if raw else default
    except ValueError:
        value = 0.0
    if not 0 < value < STALE_SECONDS:  # also rejects nan and inf
        log_structured("WARN", "env_float_invalid", name="LOOP_CUT_WALL_SECONDS")
        return default
    return value


def _default_restart() -> None:
    # Imported lazily: consumer imports this module, so a top-level import would be circular.
    from .consumer import _restart_process

    _restart_process()


async def claim_and_cut(
    restart: Callable[[], None] | None = None, wall_seconds: float | None = None
) -> bool:
    """Claim one queued loop request and cut it. True if a request was claimed.

    Mirrors consumer.claim_and_run: a single UPDATE … WHERE id = (SELECT …
    FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING, committed before any slow work
    starts, so the row is marked 'running' and out of every other worker's reach
    for the whole of the cut rather than only for the claiming transaction.

    The cut has a wall-clock deadline (`_cut_wall_timeout`, issue #670). On expiry the request
    is closed 'failed'/INTERNAL_ERROR (only if still 'running') and `restart` ends the process:
    the hung worker thread cannot be killed. `restart` and `wall_seconds` are injection points
    for tests; by default consumer._restart_process and the env/default budget are used.
    Also bounded by the drain budget like jobs: once SIGTERM's budget runs out the request goes
    back to 'queued' (not failed) for the next worker.
    """
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        row = await (await conn.execute("""
                UPDATE loop_requests
                   SET status='running', claimed_at=now(), updated_at=now()
                 WHERE id = (
                     SELECT id FROM loop_requests WHERE status='queued'
                     ORDER BY created_at ASC
                     FOR UPDATE SKIP LOCKED
                     LIMIT 1
                 )
                RETURNING id, job_id
                """)).fetchone()
        await conn.commit()
    if not row:
        return False

    request_id, job_id = str(row[0]), str(row[1])
    log_structured("INFO", "loop_request_claimed", request_id=request_id, job_id=job_id)
    budget = _cut_wall_timeout() if wall_seconds is None else wall_seconds
    deadline = asyncio.timeout(budget)
    drain_cap = drain.budget()
    _WAITING_FOR_GATE.set(False)
    try:
        # Every scratch dir this creates is removed when the scope ends — the
        # retained stem WAVs are user audio and must not survive the cut.
        with tmpdirs.job_scope():
            async with deadline, drain_cap:
                cut = await _cut_request(job_id)
    except TimeoutError as exc:
        if drain_cap.expired():  # DRAIN (QA-63): out of drain budget, hand the request back
            log_structured("WARN", "loop_request_released_for_drain", request_id=request_id)
            await _close_if_running(request_id, "queued", 0)
            return True
        if not deadline.expired():  # raised BY the cut (e.g. socket.timeout): ordinary failure
            return await _fail_request(request_id, job_id, exc)
        if _WAITING_FOR_GATE.get():
            # No thread is hung: a job in another slot still holds the CPU gate, and a restart
            # would kill that live job. Hand the request back; the next pass tries again.
            log_structured(
                "WARN", "loop_cut_gate_wait_timeout", request_id=request_id, job_id=job_id
            )
            await _close_if_running(request_id, "queued", 0)
            return True
        log_structured(
            "ERROR", "loop_cut_wall_timeout", request_id=request_id, job_id=job_id, budget_s=budget
        )
        try:
            await _close_if_running(request_id, "failed", 0, error_code="INTERNAL_ERROR")
        finally:  # a DB blip must not skip the restart: the hung thread still holds a slot
            (restart or _default_restart)()
        return True
    except Exception as exc:  # noqa: BLE001 — isolate the failure, never crash the loop
        return await _fail_request(request_id, job_id, exc)

    await _close(request_id, "done", cut)
    log_structured("INFO", "loop_request_done", request_id=request_id, job_id=job_id, loops=cut)
    return True


async def _fail_request(request_id: str, job_id: str, exc: Exception) -> bool:
    log_structured(
        "ERROR",
        "loop_request_failed",
        request_id=request_id,
        job_id=job_id,
        error_type=type(exc).__name__,
        error=str(exc)[:200],
    )
    # Worth reporting: a request that fell through `cut_recorded_loops`'s own
    # per-loop skips is something nobody anticipated.
    sentry_sdk.capture_exception(exc)
    await _close(request_id, "failed", 0, error_code="INTERNAL_ERROR")
    return True


async def _cut_request(job_id: str) -> int:
    """Download the stems this job's uncut rows need, then cut them."""
    stems = await asyncio.to_thread(_uncut_stems, job_id)
    if not stems:
        return 0
    stem_paths = await asyncio.to_thread(_download_stems, job_id, stems)
    # Decoding up to six stems is the memory/CPU-heavy part: take the same gate as a job's
    # extraction, so a cut on the main loop never overlaps another slot's job (#1023 R1).
    # The wait counts against this cut's wall deadline and the drain cap.
    _WAITING_FOR_GATE.set(True)
    async with _pipeline._CPU_GATE:
        _WAITING_FOR_GATE.set(False)
        return await asyncio.to_thread(cut_recorded_loops, job_id, stem_paths)


def _uncut_stems(job_id: str) -> list[str]:
    """Which stems still have uncut rows. Only those WAVs need downloading."""
    with psycopg.connect(DATABASE_URL) as c:
        rows = c.execute(
            "SELECT DISTINCT stem FROM loops WHERE job_id=%s AND cut_at IS NULL",
            (job_id,),
        ).fetchall()
    return sorted(r[0] for r in rows)


def _download_stems(job_id: str, stems: list[str]) -> dict[str, str]:
    """Pull `{job_id}/_stems/dl/{stem}.wav` for each stem. Missing ones are omitted.

    A missing stem is not an error here. `cut_recorded_loops` logs and skips the
    rows it cannot serve, so a job whose stems were partly lost still yields the
    loops it can.
    """
    tmpdir = tmpdirs.mkdtemp(prefix="sl_cutstems_")
    paths: dict[str, str] = {}
    for stem in stems:
        local = os.path.join(tmpdir, f"{stem}.wav")
        try:
            download_object(stem_download_r2_key(job_id, stem), local)
            paths[stem] = local
        except Exception as exc:  # noqa: BLE001
            log_structured(
                "WARN",
                "loop_cut_stem_unavailable",
                job_id=job_id,
                stem=stem,
                error_type=type(exc).__name__,
                error=str(exc)[:200],
            )
    return paths


async def _close(
    request_id: str, status: str, loops_cut: int, error_code: str | None = None
) -> None:
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        await conn.execute(
            "UPDATE loop_requests SET status=%s, loops_cut=%s, error_code=%s, updated_at=now() "
            "WHERE id=%s",
            (status, loops_cut, error_code, request_id),
        )
        await conn.commit()


async def _close_if_running(
    request_id: str, status: str, loops_cut: int, error_code: str | None = None
) -> None:
    """As `_close`, but a no-op unless the row is still 'running' (the reaper may have got there)."""
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        await conn.execute(
            "UPDATE loop_requests SET status=%s, loops_cut=%s, error_code=%s, updated_at=now() "
            "WHERE id=%s AND status='running'",
            (status, loops_cut, error_code, request_id),
        )
        await conn.commit()


async def reap_stale_requests() -> int:
    """Close out requests whose worker died mid-cut. Returns how many.

    WHY THIS HAS TO EXIST. `loop_requests_live_idx` makes 'queued' and 'running'
    exclusive per job -- which is the guarantee that stops a double claim, and
    which also means a request stuck at 'running' blocks that job's loops from
    EVER being cut again. A worker killed by a Fly SIGTERM, a deploy or an OOM
    leaves exactly that. Nothing else re-claims it: `claim_and_cut` only takes
    'queued'. Same hole `reaper.py` exists to close for `jobs`.

    WHY 'failed' AND NOT BACK TO 'queued'. Re-queueing would need an attempt
    counter to stop a request that OOMs the worker every time from doing it
    forever -- reaper.py carries `jobs.attempts` for precisely that. A terminal
    'failed' needs no column: it leaves the partial index, so the user can simply
    ask again, and because `cut_at` is per ROW the retry only cuts what is still
    uncut. The work already done is kept, so a resumed cut is cheaper than the
    first one. Bounded by construction rather than by configuration.
    """
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        rows = await (
            await conn.execute(
                """
                UPDATE loop_requests
                   SET status='failed', error_code='INTERNAL_ERROR', updated_at=now()
                 WHERE status='running'
                   AND claimed_at < now() - make_interval(secs => %s)
                RETURNING id
                """,
                (STALE_SECONDS,),
            )
        ).fetchall()
        await conn.commit()
    if rows:
        log_structured("WARN", "loop_requests_reaped", count=len(rows), stale_s=STALE_SECONDS)
    return len(rows)
