"""P1-15: a poison job fails in isolation without blocking healthy jobs.

Integration test: runs against DATABASE_URL when set (skips cleanly otherwise, so
CI without a DB stays green). Uses asyncio.run inside sync tests so no
pytest-asyncio plugin is required.
"""

import asyncio
import os
import uuid

import psycopg
import pytest

from worker import consumer

DB = os.environ.get("DATABASE_URL")
pytestmark = pytest.mark.skipif(not DB, reason="DATABASE_URL not set")


@pytest.fixture(autouse=True)
def _spend_brake_released():
    """`claim_and_run` refuses to claim unless the `spend_global` row EXISTS and is released
    (migration 035, fail-closed). Other suites DELETE rows from kill_switches
    (test_fetch_gates_db.py clears every scope but fetch_cobalt), so this test must not depend
    on the order the files run in."""
    with psycopg.connect(DB) as c:
        c.execute(
            "INSERT INTO kill_switches(scope, enabled) VALUES ('spend_global', false) "
            "ON CONFLICT (scope) DO UPDATE SET enabled = false"
        )


async def _insert_queued(url: str) -> str:
    job_id = str(uuid.uuid4())
    async with await psycopg.AsyncConnection.connect(DB) as conn:
        await conn.execute(
            """
            INSERT INTO jobs(id, youtube_url, requested_stems, loop_length_bars,
                             status, client_ip_hash, client_fingerprint)
            VALUES(%s,%s,%s,%s,'queued','test','test')
            """,
            (job_id, url, ["drums"], 4),
        )
        await conn.commit()
    return job_id


async def _status(job_id: str) -> tuple[str, str | None]:
    async with await psycopg.AsyncConnection.connect(DB) as conn:
        row = await (
            await conn.execute("SELECT status, error_code FROM jobs WHERE id=%s", (job_id,))
        ).fetchone()
    return row[0], row[1]


def test_poison_job_isolated(monkeypatch):
    async def scenario():
        # Stale queued rows from other tests would be claimed first: clear them.
        async with await psycopg.AsyncConnection.connect(DB) as conn:
            await conn.execute("UPDATE jobs SET status='failed' WHERE status='queued'")
            await conn.commit()
        # Poison inserted first (older) so it is claimed first.
        poison_id = await _insert_queued("https://www.youtube.com/watch?v=poison00000")
        healthy_id = await _insert_queued("https://www.youtube.com/watch?v=healthy0000")

        async def fake_pipeline(job_id: str):
            if job_id == poison_id:
                raise RuntimeError("deliberate poison failure")
            # healthy success path: mark done, mirroring the real pipeline's final step
            async with await psycopg.AsyncConnection.connect(DB) as conn:
                await conn.execute("UPDATE jobs SET status='done' WHERE id=%s", (job_id,))
                await conn.commit()

        monkeypatch.setattr(consumer, "run_pipeline", fake_pipeline, raising=True)

        # Claim #1: poison — must NOT raise, must mark failed.
        claimed1 = await consumer.claim_and_run()
        # Claim #2: healthy — must complete.
        claimed2 = await consumer.claim_and_run()

        assert claimed1 is True and claimed2 is True
        p_status, p_err = await _status(poison_id)
        h_status, _ = await _status(healthy_id)
        assert p_status == "failed", f"poison not failed: {p_status}"
        assert p_err == "INTERNAL_ERROR", f"poison error_code wrong: {p_err}"
        assert h_status == "done", f"healthy blocked by poison: {h_status}"

    asyncio.run(scenario())


async def _insert_queued_as(owner_ip: str, n: int) -> list[str]:
    ids = []
    for _ in range(n):
        job_id = str(uuid.uuid4())
        async with await psycopg.AsyncConnection.connect(DB) as conn:
            await conn.execute(
                """
                INSERT INTO jobs(id, youtube_url, requested_stems, loop_length_bars,
                                 status, client_ip_hash, client_fingerprint)
                VALUES(%s,%s,%s,%s,'queued',%s,'test')
                """,
                (job_id, "https://www.youtube.com/watch?v=fairqueue00", ["drums"], 4, owner_ip),
            )
            await conn.commit()
        ids.append(job_id)
    return ids


def test_fair_claim_order_owners_take_turns(monkeypatch):
    """Jon 2026-12-19: one account's 25-song burst held a new song for 33 minutes. Owners now
    take turns: A's burst of 3 queued first, then B's 1 song; B's song is claimed second, not
    fourth. Within one owner the order stays oldest first."""

    async def scenario():
        async with await psycopg.AsyncConnection.connect(DB) as conn:
            await conn.execute("UPDATE jobs SET status='failed' WHERE status='queued'")
            await conn.commit()
        run = uuid.uuid4().hex[:8]  # fresh owners: earlier claims in the last hour count
        a = await _insert_queued_as(f"fair-a-{run}", 3)
        b = await _insert_queued_as(f"fair-b-{run}", 1)

        order: list[str] = []

        async def fake_pipeline(job_id: str):
            order.append(job_id)
            async with await psycopg.AsyncConnection.connect(DB) as conn:
                await conn.execute("UPDATE jobs SET status='done' WHERE id=%s", (job_id,))
                await conn.commit()

        monkeypatch.setattr(consumer, "run_pipeline", fake_pipeline, raising=True)
        for _ in range(4):
            assert await consumer.claim_and_run() is True
        assert await consumer.claim_and_run() is False
        assert order == [a[0], b[0], a[1], a[2]], order

    asyncio.run(scenario())


def _seed(owner: str, n: int, status: str, age_min: int, user_id=None) -> list[str]:
    ids = []
    with psycopg.connect(DB) as c:
        for k in range(n):
            job_id = str(uuid.uuid4())
            c.execute(
                """
                INSERT INTO jobs(id, youtube_url, requested_stems, loop_length_bars, status,
                                 client_ip_hash, client_fingerprint, user_id, created_at,
                                 updated_at)
                VALUES(%s,'https://www.youtube.com/watch?v=fairqueue00',%s,4,%s,%s,'test',%s,
                       now() - %s * interval '1 minute' + %s * interval '1 millisecond',
                       now() - %s * interval '1 minute' + %s * interval '1 millisecond')
                """,
                (job_id, ["drums"], status, owner, user_id, age_min, k, age_min, k),
            )
            ids.append(job_id)
    return ids


def _drain_claims() -> list[str]:
    out = []
    with psycopg.connect(DB) as c:
        while (row := c.execute(consumer.CLAIM_SQL).fetchone()) is not None:
            out.append(str(row[0]))
            c.execute("UPDATE jobs SET status='done' WHERE id=%s", (row[0],))
            c.commit()
    return out


def _clear_queue() -> None:
    with psycopg.connect(DB) as c:
        c.execute("UPDATE jobs SET status='failed' WHERE status IN ('queued','downloading')")


def test_fair_claim_counts_recent_claims_of_every_status_for_one_hour():
    """Claims touched within the hour count (done AND failed); older ones do not."""
    _clear_queue()
    run = uuid.uuid4().hex[:8]
    # A: one done + one failed job from 20 min ago -> A's queued jobs start at turn 3.
    _seed(f"a-{run}", 1, "done", 20)
    _seed(f"a-{run}", 1, "failed", 20)
    a = _seed(f"a-{run}", 2, "queued", 10)
    b = _seed(f"b-{run}", 2, "queued", 5)  # newer, but turns 1 and 2
    assert _drain_claims() == [b[0], b[1], a[0], a[1]]
    # C: 5 jobs from 3 h ago must NOT count, so C's older job beats D's newer one.
    _clear_queue()
    _seed(f"c-{run}", 5, "done", 180)
    c1 = _seed(f"c-{run}", 1, "queued", 10)
    d1 = _seed(f"d-{run}", 1, "queued", 5)
    assert _drain_claims() == [c1[0], d1[0]]


def test_fair_claim_owner_is_the_account_not_the_ip():
    """Two accounts behind one IP hash are two owners; each takes its own turn."""
    _clear_queue()
    run = uuid.uuid4().hex[:8]
    u1, u2 = uuid.uuid4(), uuid.uuid4()
    with psycopg.connect(DB) as c:
        for u in (u1, u2):
            c.execute(
                "INSERT INTO auth.users (id, email) VALUES (%s, %s)", (u, f"{u.hex}@example.test")
            )
    try:
        x = _seed(f"ip-{run}", 3, "queued", 10, user_id=u1)
        y = _seed(f"ip-{run}", 1, "queued", 5, user_id=u2)
        assert _drain_claims() == [x[0], y[0], x[1], x[2]]
    finally:
        with psycopg.connect(DB) as c:
            c.execute("UPDATE jobs SET user_id=NULL WHERE user_id IN (%s,%s)", (u1, u2))
            c.execute("DELETE FROM auth.users WHERE id IN (%s,%s)", (u1, u2))


def test_fair_claim_two_workers_never_claim_the_same_job_and_never_wait():
    """SKIP LOCKED: B must get another job at once while A's claim is still uncommitted;
    and 12 racing claimers over 60 jobs claim each exactly once."""
    import threading

    _clear_queue()
    run = uuid.uuid4().hex[:8]
    a_ids = _seed(f"a-{run}", 2, "queued", 10)
    b_ids = _seed(f"b-{run}", 2, "queued", 5)
    with psycopg.connect(DB) as a, psycopg.connect(DB) as b:
        b.execute("SET statement_timeout='300ms'")  # blocking on A's row-lock = test failure
        ra = a.execute(consumer.CLAIM_SQL).fetchone()
        rb = b.execute(consumer.CLAIM_SQL).fetchone()
        assert ra is not None and rb is not None and ra[0] != rb[0]
        # the skipped row's owner keeps its turn: B gets the NEXT owner's job, not A's 2nd
        assert (str(ra[0]), str(rb[0])) == (a_ids[0], b_ids[0])
        a.commit()
        b.commit()
    _clear_queue()
    ids = set()
    for k in range(6):
        ids |= set(_seed(f"o{k}-{run}", 10, "queued", 10))
    got: list[str] = []
    lock = threading.Lock()

    def worker():
        with psycopg.connect(DB) as c:
            while (row := c.execute(consumer.CLAIM_SQL).fetchone()) is not None:
                c.commit()
                with lock:
                    got.append(str(row[0]))

    threads = [threading.Thread(target=worker) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(got) == sorted(ids), (len(got), len(set(got)), len(ids))


def test_fair_claim_backlog_older_than_one_hour_still_takes_turns():
    """A burst queued 2 h ago: once A's first job is claimed (updated now), B's newer job
    goes next, not after A's whole backlog."""
    _clear_queue()
    run = uuid.uuid4().hex[:8]
    a = _seed(f"a-{run}", 3, "queued", 120)
    b = _seed(f"b-{run}", 1, "queued", 5)
    assert _drain_claims() == [a[0], b[0], a[1], a[2]]


def test_fair_claim_counts_in_flight_jobs_and_the_window_is_one_hour():
    """A job still running is a turn taken (matters with 2+ workers); 50 min counts, 70 does not."""
    _clear_queue()
    run = uuid.uuid4().hex[:8]
    flying = _seed(f"a-{run}", 1, "separating", 1)
    try:
        a = _seed(f"a-{run}", 1, "queued", 10)
        b = _seed(f"b-{run}", 2, "queued", 5)
        assert _drain_claims() == [b[0], a[0], b[1]]
    finally:
        with psycopg.connect(DB) as c:
            c.execute("UPDATE jobs SET status='failed' WHERE id=%s", (flying[0],))
    _seed(f"c-{run}", 1, "done", 50)
    c1 = _seed(f"c-{run}", 1, "queued", 10)
    d1 = _seed(f"d-{run}", 1, "queued", 5)
    assert _drain_claims() == [d1[0], c1[0]]
    _seed(f"e-{run}", 1, "done", 70)
    e1 = _seed(f"e-{run}", 1, "queued", 10)
    f1 = _seed(f"f-{run}", 1, "queued", 5)
    assert _drain_claims() == [e1[0], f1[0]]
