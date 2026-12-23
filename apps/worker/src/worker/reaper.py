"""Reaper — recover jobs orphaned by a worker crash/restart, with bounded retries.

The consumer only ever claims `status='queued'` (FOR UPDATE SKIP LOCKED). A worker
that dies mid-job (Fly SIGTERM / OOM / deploy / the trial-machine cap) leaves its job
in a non-terminal, non-queued status ('downloading' … 'uploading') that *nothing*
re-claims — so it sticks forever. The reaper re-queues such a job once it goes stale
(no `updated_at` heartbeat) so a fresh worker re-runs it.

Re-running is SAFE and cheap by design: separation re-attaches the persisted Replicate
prediction_id (no second prediction, no double charge), and loop rows/uploads are
idempotent (ON CONFLICT + deterministic R2 keys).

RETRY POLICY (security re-verification BLOCKER #4). The operator requirement — "max N
attempts, exponential backoff" — was set as pg-boss options (queue.ts) but is DEAD
config: the Python worker consumes the `jobs` table via FOR UPDATE SKIP LOCKED and never
touches pg-boss's retry engine (the S2 pgboss-hybrid was never wired). So the real
bounded retry lives HERE:
  * a stale orphan is re-queued at most REAPER_MAX_ATTEMPTS times (then failed), and
  * the stale window GROWS exponentially per attempt — STALE_SECONDS * FACTOR**attempts —
    so successive retries back off instead of hammering a poison job every sweep.

Staleness must exceed the longest heartbeated gap so a LIVE job is never reaped:
separation, stem download, extraction, chords and stem retention heartbeat `updated_at`
every ~20s (pipeline._stage_heartbeat) and every other stage bumps it on entry. A stage that
hangs while heartbeating is not this module's job: the consumer's per-job wall-clock
deadline (JOB_WALL_TIMEOUT_SECONDS) fails it.

REFUNDS (QA C-05). A job failed here is OUR fault (INTERNAL_ERROR), so the credit the web
route debited for it is returned with the same idempotent SQL the pipeline uses
(job_failure.refund_if_owed). Each job is failed and refunded inside its OWN savepoint
(review SF-4): either both happen or neither does, and one job whose refund raises is rolled
back alone -- it stays non-terminal and the next reap retries it -- instead of rolling back
every other job in the batch. The same savepoint gives back a link job's monthly allowance
unit / trial song (QA-64, job_failure.restore_allowance_if_owed), so "the reaper failed it" and
"the song came back" commit together or not at all.

QUEUED PAST ITS EXPIRY (QA C-06). A job waiting in `queued` (behind the spend brake, or a long
queue) is not an orphan and is never re-queued or failed for being stale. But once it is past
its own `expires_at` (created_at + 24 h, migration 007) the retention sweep takes any
non-terminal Free job one INFLIGHT_GRACE (1 h) later, deleting or anonymising it with the
credit still spent. So the reaper fails such a job with a refund first. It runs at startup
before the first sweep and every REAPER_INTERVAL_SECONDS (60 s) after, far inside that hour.

The cutoff is the raw `expires_at`, NOT the paid-plan retention (cleanup.RETAINED_UNTIL_SQL),
deliberately (review L-1). Retention says how long a FINISHED result is kept; a job that has
not even started after 24 h has no result to keep. For a Pro/Studio owner the sweep would not
take it (so the money risk above is Free-only), but leaving it queued means it waits for as
long as the subscription lasts and then runs, unannounced, days late. Failing it at 24 h
tells the user the truth and lets them retry; those jobs are quota-funded, so no credit is at
stake, and a credit-funded one is refunded.
"""

from __future__ import annotations

import contextlib
import os
import time
from collections.abc import Callable

import psycopg
import sentry_sdk

from .job_failure import (
    LINK_GIVEBACK_CODES,
    NEVER_REFUNDED_CODES,
    OUR_FAULT_CODES,
    PRE_SEPARATION_UPLOAD_SQL,
    REFUND_PROVIDER,
    refund_if_owed,
    restore_allowance_if_owed,
    restore_allowance_isolated,
)
from .logger import log_structured

DATABASE_URL = os.environ.get("DATABASE_URL", "")
# Base stale window: no updated_at bump for this long ⇒ the worker is gone.
STALE_SECONDS = int(os.environ.get("REAPER_STALE_SECONDS", "300"))
# Bounded retries + exponential backoff (BLOCKER #4). `attempts` counts reaper re-queues
# (0 = original run only). Attempt N is only re-queued once it has been stale for
# STALE_SECONDS * BACKOFF_FACTOR**attempts, so retries space out; once attempts reach
# MAX_ATTEMPTS the job is failed terminally instead of looping forever.
# Default 2 ⇒ up to 2 reaper re-queues = 3 TOTAL tries including the initial run, matching
# the operator's "max 3 attempts" (per-deployment overridable via REAPER_MAX_ATTEMPTS).
MAX_ATTEMPTS = int(os.environ.get("REAPER_MAX_ATTEMPTS", "2"))
BACKOFF_FACTOR = float(os.environ.get("REAPER_BACKOFF_FACTOR", "2"))

_NON_TERMINAL = ["downloading", "separating", "extracting", "uploading"]
_POISON_MESSAGE = "Processing failed after repeated attempts. Please try again."
_EXPIRED_QUEUED_MESSAGE = (
    "We couldn't start processing this song in time. Please try again. "
    "If this used a credit, it has been returned."
)
_FAIL_CODE = "INTERNAL_ERROR"

# Refund retry sweep (#697). fail_job commits the failure first and refunds in a second
# transaction; if that errors once (DB blip) nothing revisits the job. Bounded: only jobs
# that failed within the window, at most the limit per sweep.
REFUND_RETRY_WINDOW = "7 days"
REFUND_RETRY_LIMIT = 50
# Same "who is owed" predicate as job_failure.REFUND_SQL (policy unchanged; REFUND_SQL still
# decides), repeated here only so the LIMIT is not used up by failed jobs that are never owed.
_REFUND_RETRY_SELECT = """
SELECT j.id
  FROM jobs j
  JOIN credit_consumption cc ON cc.job_id = j.id
 WHERE j.status = 'failed'
   AND j.updated_at > now() - %(window)s::interval
   AND (j.error_code = ANY(%(our_fault_codes)s) OR j.replicate_prediction_id IS NULL)
   AND COALESCE(j.error_code, '') <> ALL(%(never_refunded_codes)s)
   AND NOT EXISTS (
         SELECT 1 FROM credit_adjustments ca
          WHERE ca.provider = %(provider)s AND ca.provider_event_id = cc.job_id::text)
 ORDER BY j.id::text = ANY(%(reported)s), j.updated_at DESC, j.id
 LIMIT %(limit)s
"""

# Allowance restore retry sweep (#699). A failed LINK job spends no credit, so it has no
# credit_consumption row and the refund sweep above never sees it. If fail_job's restore errors
# in BOTH of its transactions (stage fail_job_retry), the user's monthly-song unit / trial song
# would stay spent. This sweep re-runs restore_job_allowance (migration 042, exactly once in the
# DB: it locks the debit row and re-checks restored_at) for recently failed jobs with an
# OUR_FAULT code whose job_allowance_debits row has not been restored yet. Same bounds as the
# refund sweep. The predicate repeats restore_job_allowance's own (the function still decides)
# only so the LIMIT is not used up by jobs the function would never restore. J-5 (all plans):
# that includes an allowance-funded upload rejected before separation
# (job_failure.PRE_SEPARATION_UPLOAD_SQL, the same fragment RESTORE_SQL uses), so a lost restore
# for one is retried too. Free uploads have a debit row since #643, Pro / Studio uploads since
# #905 (F-7). On the first sweep after the J-5 worker deploy this also gives back Free uploads
# rejected before separation in the last ALLOWANCE_RETRY_WINDOW, in their own period only
# (Pro / Studio uploads failed before #905 deployed have no debit row, so nothing for them).
# LINK GIVE-BACK (job_failure): a blocked / timed-out link whose give-back errored in both of
# fail_job's transactions is retried too, but only for LINK_GIVEBACK_RETRY_WINDOW. A link that
# failed before the give-back shipped looks exactly the same (an unclaimed debit row), and the
# short window is what keeps a deploy from paying a week of those. Over-cap failures are claimed
# by restore_allowance_if_owed, so they never come back here.
LINK_GIVEBACK_RETRY_WINDOW = "1 hour"
ALLOWANCE_RETRY_WINDOW = "7 days"
ALLOWANCE_RETRY_LIMIT = 50
_ALLOWANCE_RETRY_SELECT = f"""
SELECT j.id
  FROM jobs j
  JOIN job_allowance_debits d ON d.job_id = j.id
 WHERE j.status = 'failed'
   AND j.updated_at > now() - %(window)s::interval
   AND j.error_code IS NOT NULL
   AND (j.error_code = ANY(%(our_fault_codes)s) OR {PRE_SEPARATION_UPLOAD_SQL}
        OR (j.input_kind = 'youtube' AND NOT j.is_demo
            AND j.error_code = ANY(%(link_giveback_codes)s)
            AND j.updated_at > now() - %(link_giveback_window)s::interval))
   AND d.restored_at IS NULL
   AND j.user_id = d.user_id
 ORDER BY j.id::text = ANY(%(reported)s), j.updated_at DESC, j.id
 LIMIT %(limit)s
"""
# Both retry sweeps report each persistent error at most once per REPORT_EVERY_SECONDS per key,
# not every 60 s sweep (#784; J-6: re-reported daily, no longer once per process): a key is a
# job id, or "<select>" / "<commit>" for a batch-level error; the job is still retried silently
# on every sweep. Each map holds key -> _clock() time of its last report; a key whose report is
# REPORT_EVERY_SECONDS old counts as unreported (it is pruned, and the next error reports it
# again). A good SELECT forgets "<select>", a good commit forgets "<commit>". A SELECT that
# returned fewer rows than its LIMIT saw every candidate, so it also prunes the map to them: a
# job that left (refunded / restored / out of the window) and later errors again is reported
# again. A full batch does not prune (the jobs it left out are still candidates).
# Batch starvation: a recently reported job sorts after every unreported one (then newest first,
# id as a tie-break), so jobs that keep failing never hold slots a healthy candidate needs.
# Memory is bounded by expiry: expired keys are pruned on every sweep and every report, and one
# sweep reports at most its LIMIT job keys plus "<select>" / "<commit>", so a map holds at most
# LIMIT x (sweeps per REPORT_EVERY_SECONDS) + 2 = 50 x 1440 + 2 = 72,002 keys at the 60 s
# REAP_INTERVAL (+50 for the sweep at worker start). REPORTED_MAX_KEYS is only a backstop ABOVE
# that bound (J-6 review B1; checked against the configured REAPER_INTERVAL_SECONDS at import,
# see _check_report_cap). At the cap the oldest report is dropped; an evicted job that still
# fails loses sort-last and is re-reported early, so with more failing jobs than the cap the
# evicted jobs would refill every batch and starve an older healthy owed job (a memory bound).
# Overflow (#902): expiry has the same shape below the cap. When a map is at its bound (as many
# jobs keep failing as one report window re-reports), the keys that expire sort first again and
# refill every batch, so an older healthy owed job is never retried. A sweep whose batch was
# full and held no reported job left the sort-last group unread; a map whose every sweep was
# like that for a whole REPORT_EVERY_SECONDS is over its bound (measured, not derived from the
# interval: the consumer runs the reaper only between jobs, so sweeps can be further apart).
# While it is over, nothing expires (every failing job keeps sorting last, so the next batch
# reaches past them to the older owed jobs) and "<overflow>" is reported once per
# REPORT_EVERY_SECONDS. The first batch that is short or holds a reported job ends it. A batch of
# exactly LIMIT unreported jobs cannot tell whether one was left out, so it counts as full: near
# the bound the pause can start a sweep early, which only delays expiry by that sweep.
# While over the bound, a reported job that heals waits for the end of the pause (its key does
# not expire), so it can be retried up to (N - bound) / LIMIT sweeps later than before (#995).
REPORT_EVERY_SECONDS = 24 * 3600
REPORTED_MAX_KEYS = 100_000
_clock: Callable[[], float] = time.monotonic  # injectable: tests replace it
_SELECT_KEY = "<select>"
_COMMIT_KEY = "<commit>"
_OVERFLOW_KEY = "<overflow>"


class _ReportMap(dict[str, float]):
    """key -> _clock() time of its last report. `saturated_since` is the start of the current
    run of sweeps whose batch was full of unreported jobs (None: the last batch had room)."""

    saturated_since: float | None = None


class RetryReportOverflow(Exception):
    """#902: more jobs keep failing than one report window re-reports (sent to Sentry)."""


_allowance_retry_reported = _ReportMap()
_refund_retry_reported = _ReportMap()


def _over_bound(reported: _ReportMap, now: float) -> bool:
    since = reported.saturated_since
    return since is not None and now - since >= REPORT_EVERY_SECONDS


def _prune_reported(reported: _ReportMap, now: float) -> None:
    """Drop keys whose last report is REPORT_EVERY_SECONDS old (they count as unreported),
    unless the map is over its bound (#902): then every key keeps sorting last."""
    if _over_bound(reported, now):
        return
    for key in [k for k, at in reported.items() if now - at >= REPORT_EVERY_SECONDS]:
        del reported[key]


def _report_once(
    reported: _ReportMap, event: str, key: str, job_id: str | None, exc: Exception
) -> None:
    now = _clock()
    at = reported.get(key)
    if at is not None and now - at < REPORT_EVERY_SECONDS:
        return  # throttled: O(1), so a sweep of failing jobs never scans the map per job
    _prune_reported(reported, now)  # drops this key too if its report expired
    while len(reported) >= REPORTED_MAX_KEYS:
        del reported[min(reported, key=reported.__getitem__)]
    reported[key] = now
    log_structured("ERROR", event, job_id=job_id, error=str(exc)[:200])
    sentry_sdk.capture_exception(exc)


def _recently_reported(
    reported: _ReportMap, report: Callable[[str, str | None, Exception], None] | None = None
) -> list[str]:
    """Prune expired keys and return the rest, sorted, for the SELECT's `reported` param.
    Over the bound (#902) nothing is pruned and "<overflow>" is reported through `report`."""
    now = _clock()
    if report is not None and _over_bound(reported, now):
        report(
            _OVERFLOW_KEY,
            None,
            RetryReportOverflow(
                f"{len(reported)} reported keys: every batch was full of unreported jobs for "
                f"{REPORT_EVERY_SECONDS} s; expiry paused so older owed jobs are still retried"
            ),
        )
    _prune_reported(reported, now)
    return sorted(reported)


def _forget_after_good_select(reported: _ReportMap, ids: list[str], limit: int) -> None:
    reported.pop(_SELECT_KEY, None)
    if len(ids) < limit or any(i in reported for i in ids):
        reported.saturated_since = None  # the batch reached every unreported candidate
    elif reported.saturated_since is None:
        reported.saturated_since = _clock()
    if len(ids) < limit:
        keep = {*ids, _COMMIT_KEY}
        for key in [k for k in reported if k not in keep]:
            del reported[key]


def _check_report_cap(interval_text: str) -> bool:
    """#902: REPORTED_MAX_KEYS must sit above the most keys expiry alone lets a map hold at the
    configured REAPER_INTERVAL_SECONDS (LIMIT x (sweeps per REPORT_EVERY_SECONDS + 1) + 2), or
    eviction undoes sort-last below the overflow bound. Never raises: a value that breaks it
    (below 44 s, not a positive integer) is logged once at import, and the worker runs on with
    the cap as its memory bound (the overflow pause above still stops expiry starving a job)."""
    limit = max(REFUND_RETRY_LIMIT, ALLOWANCE_RETRY_LIMIT)
    try:
        interval = int(interval_text)
    except (TypeError, ValueError):
        interval = 0
    bound = limit * (-(-REPORT_EVERY_SECONDS // interval) + 1) + 2 if interval > 0 else None
    if bound is not None and bound < REPORTED_MAX_KEYS:
        return True
    log_structured(
        "ERROR",
        "reaper_report_cap_below_bound",
        interval=interval_text,
        bound=bound,
        cap=REPORTED_MAX_KEYS,
    )
    return False


# The consumer reads the same variable with the same default (consumer.REAP_INTERVAL).
_check_report_cap(os.environ.get("REAPER_INTERVAL_SECONDS", "60"))


def _report_allowance_retry_error_once(key: str, job_id: str | None, exc: Exception) -> None:
    _report_once(_allowance_retry_reported, "reaper_allowance_retry_error", key, job_id, exc)


def _report_refund_retry_error_once(key: str, job_id: str | None, exc: Exception) -> None:
    _report_once(_refund_retry_reported, "reaper_refund_retry_error", key, job_id, exc)


async def _fail_and_refund_each(
    conn: psycopg.AsyncConnection, job_ids: list, fail_sql: str, params: tuple, branch: str
) -> tuple[int, int]:
    """Fail and refund each candidate in its own savepoint (SF-4). The candidate rows are
    already locked by the caller's SELECT ... FOR UPDATE SKIP LOCKED; `fail_sql` re-checks the
    branch's condition on the one row. Returns (failed, refunded)."""
    failed = refunded = 0
    for (job_id,) in job_ids:
        try:
            async with conn.transaction():  # a SAVEPOINT inside the open transaction
                row = await (await conn.execute(fail_sql, (*params, job_id))).fetchone()
                if row is None:
                    continue
                refunded += await refund_if_owed(conn, str(job_id))
                # QA-64: INTERNAL_ERROR is ours, so a link job's allowance unit / trial song
                # comes back too, in a savepoint nested in this one (exactly once: migration
                # 042). Isolated (QA-66): a restore error rolls back only the restore and is
                # logged; it never undoes this job's failure or its credit refund.
                await restore_allowance_isolated(conn, str(job_id), stage="reaper")
                failed += 1
        except Exception as exc:  # noqa: BLE001 — one bad row must not roll back the batch
            log_structured(
                "ERROR",
                "reaper_fail_refund_error",
                job_id=str(job_id),
                branch=branch,
                error=str(exc)[:200],
            )
            sentry_sdk.capture_exception(exc)
    return failed, refunded


async def _retry_failed_refunds(conn: psycopg.AsyncConnection) -> tuple[int, int]:
    """Re-run refund_if_owed (and the isolated allowance restore) for recently failed jobs
    whose credit_consumption row has no refund row. Each job in its own savepoint. NEVER
    raises: an error is logged (``reaper_refund_retry_error``) and sent to Sentry at most once
    per REPORT_EVERY_SECONDS per job (#784, J-6; see _report_once), and the job is still
    retried on every sweep.
    Returns (candidates, refunded)."""
    candidates = refunded = 0
    try:
        rows = await (
            await conn.execute(
                _REFUND_RETRY_SELECT,
                {
                    "window": REFUND_RETRY_WINDOW,
                    "our_fault_codes": list(OUR_FAULT_CODES),
                    "never_refunded_codes": list(NEVER_REFUNDED_CODES),
                    "provider": REFUND_PROVIDER,
                    "limit": REFUND_RETRY_LIMIT,
                    "reported": _recently_reported(
                        _refund_retry_reported, _report_refund_retry_error_once
                    ),
                },
            )
        ).fetchall()
    except Exception as exc:  # noqa: BLE001 — the sweep must never break the reaper
        _report_refund_retry_error_once(_SELECT_KEY, None, exc)
        await _safe_rollback(conn)
        return 0, 0
    ids = [str(job_id) for (job_id,) in rows]
    _forget_after_good_select(_refund_retry_reported, ids, REFUND_RETRY_LIMIT)
    for job_id in ids:
        candidates += 1
        try:
            async with conn.transaction():
                refunded += await refund_if_owed(conn, job_id)
                await restore_allowance_isolated(conn, job_id, stage="reaper_refund_retry")
        except Exception as exc:  # noqa: BLE001 — one bad row must not stop the others
            _report_refund_retry_error_once(job_id, job_id, exc)
    try:
        await conn.commit()
    except Exception as exc:  # noqa: BLE001
        _report_refund_retry_error_once(_COMMIT_KEY, None, exc)
        return candidates, 0
    _refund_retry_reported.pop(_COMMIT_KEY, None)
    return candidates, refunded


async def _retry_failed_restores(conn: psycopg.AsyncConnection) -> tuple[int, int]:
    """Re-run the allowance / trial-song restore for recently failed our-fault jobs (and, J-5,
    allowance-funded uploads rejected before separation, and links that were blocked or timed out
    in the last LINK_GIVEBACK_RETRY_WINDOW) whose job_allowance_debits row is not
    restored yet (#699). Each restore runs in its own savepoint
    (restore_allowance_if_owed), so one bad row never rolls back another. NEVER raises: an
    error is logged (``reaper_allowance_retry_error``) and sent to Sentry at most once per
    REPORT_EVERY_SECONDS per job (see _report_once). Returns (candidates, restored)."""
    candidates = restored = 0
    try:
        rows = await (
            await conn.execute(
                _ALLOWANCE_RETRY_SELECT,
                {
                    "window": ALLOWANCE_RETRY_WINDOW,
                    "link_giveback_codes": list(LINK_GIVEBACK_CODES),
                    "link_giveback_window": LINK_GIVEBACK_RETRY_WINDOW,
                    "our_fault_codes": list(OUR_FAULT_CODES),
                    "never_refunded_codes": list(NEVER_REFUNDED_CODES),
                    "limit": ALLOWANCE_RETRY_LIMIT,
                    "reported": _recently_reported(
                        _allowance_retry_reported, _report_allowance_retry_error_once
                    ),
                },
            )
        ).fetchall()
    except Exception as exc:  # noqa: BLE001 — the sweep must never break the reaper
        _report_allowance_retry_error_once(_SELECT_KEY, None, exc)
        await _safe_rollback(conn)
        return 0, 0
    ids = [str(job_id) for (job_id,) in rows]
    _forget_after_good_select(_allowance_retry_reported, ids, ALLOWANCE_RETRY_LIMIT)
    for job_id in ids:
        candidates += 1
        try:
            if await restore_allowance_if_owed(conn, job_id) is not None:
                restored += 1
        except Exception as exc:  # noqa: BLE001 — one bad row must not stop the others
            _report_allowance_retry_error_once(job_id, job_id, exc)
    try:
        await conn.commit()
    except Exception as exc:  # noqa: BLE001
        _report_allowance_retry_error_once(_COMMIT_KEY, None, exc)
        return candidates, 0
    _allowance_retry_reported.pop(_COMMIT_KEY, None)
    return candidates, restored


async def _safe_rollback(conn: psycopg.AsyncConnection) -> None:
    with contextlib.suppress(Exception):
        await conn.rollback()


async def reap_stale_jobs() -> dict[str, int]:
    """Re-queue stale orphans with exponential backoff (bounded to MAX_ATTEMPTS), fail (and
    refund) those that have exhausted their attempts, and fail (and refund) jobs still queued
    past their expiry. Then retries refunds that
    errored after a job failed (#697), then link jobs' allowance restores (#699). Returns
    {'requeued','failed','expired_queued','refund_retried','allowance_restore_retried'}."""
    async with await psycopg.AsyncConnection.connect(DATABASE_URL) as conn:
        # Requeue: attempts left AND stale beyond this attempt's exponential backoff window.
        # Its own transaction, so a refund problem below can never hold up a requeue.
        requeued = await (
            await conn.execute(
                """
            UPDATE jobs SET status='queued', attempts = attempts + 1, updated_at=now()
            WHERE status = ANY(%s)
              AND attempts < %s
              AND updated_at < now()
                  - (interval '1 second' * (%s::numeric * power(%s::numeric, attempts)))
            RETURNING id
            """,
                (_NON_TERMINAL, MAX_ATTEMPTS, STALE_SECONDS, BACKOFF_FACTOR),
            )
        ).fetchall()
        await conn.commit()

        # Fail: attempts exhausted AND stale (base window). Mutually exclusive with the
        # requeue branch by `attempts`. Refunded with the failure, per job (C-05, SF-4).
        poison = await (
            await conn.execute(
                """
            SELECT id FROM jobs
             WHERE status = ANY(%s)
               AND attempts >= %s
               AND updated_at < now() - (%s * interval '1 second')
             FOR UPDATE SKIP LOCKED
            """,
                (_NON_TERMINAL, MAX_ATTEMPTS, STALE_SECONDS),
            )
        ).fetchall()
        failed, refunded = await _fail_and_refund_each(
            conn,
            poison,
            """
            UPDATE jobs SET status='failed', error_code=%s,
                   error_message_user=%s, updated_at=now()
             WHERE status = ANY(%s) AND id = %s
            RETURNING id
            """,
            (_FAIL_CODE, _POISON_MESSAGE, _NON_TERMINAL),
            "poison",
        )
        await conn.commit()

        # Queued past its expiry (C-06). SKIP LOCKED so a consumer claiming the row at this
        # instant wins and the job simply runs.
        stale_queued = await (await conn.execute("""
            SELECT id FROM jobs
             WHERE status = 'queued' AND expires_at < now()
             FOR UPDATE SKIP LOCKED
            """)).fetchall()
        expired, expired_refunded = await _fail_and_refund_each(
            conn,
            stale_queued,
            """
            UPDATE jobs SET status='failed', error_code=%s,
                   error_message_user=%s, updated_at=now()
             WHERE status = 'queued' AND id = %s
            RETURNING id
            """,
            (_FAIL_CODE, _EXPIRED_QUEUED_MESSAGE),
            "expired_queued",
        )
        refunded += expired_refunded
        await conn.commit()

        # Retry refunds that errored after their failure committed (#697). Never raises.
        _, retried = await _retry_failed_refunds(conn)
        # Retry link jobs' allowance / trial-song restores the same way (#699). Never raises.
        _, restore_retried = await _retry_failed_restores(conn)

    result = {
        "requeued": len(requeued),
        "failed": failed,
        "expired_queued": expired,
        "refund_retried": retried,
        "allowance_restore_retried": restore_retried,
    }
    if any(result.values()):
        log_structured(
            "WARN",
            "reaper_swept",
            stale_s=STALE_SECONDS,
            max_attempts=MAX_ATTEMPTS,
            refunded=refunded,
            **result,
        )
    return result
