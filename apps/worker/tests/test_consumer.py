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
