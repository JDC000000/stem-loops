"""An expired song whose delete keeps failing raises one Sentry alert (30B)."""

from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError

from worker import cleanup

REFUSED = ClientError(
    {"Error": {"Code": "AccessDenied", "Message": "no: job-a/song title.wav"}}, "DeleteObject"
)
EVENT = "retention_r2_delete_failed"


@pytest.fixture
def sent(monkeypatch):
    cleanup._failed.clear()
    cleanup._stuck_alerted.clear()
    clock = SimpleNamespace(now=1000.0)
    calls = []
    monkeypatch.setattr(cleanup, "time", SimpleNamespace(monotonic=lambda: clock.now))
    monkeypatch.setattr(
        cleanup.sentry_sdk, "capture_message", lambda msg, **kw: calls.append((msg, kw))
    )
    yield SimpleNamespace(calls=calls, clock=clock)
    cleanup._failed.clear()
    cleanup._stuck_alerted.clear()


def _fail(job_id, times, exc=REFUSED, event=EVENT):
    for _ in range(times):
        cleanup._record_failure(job_id, event, exc)


def test_no_alert_before_the_third_failure(sent):
    _fail("job-a", 2)
    assert sent.calls == []


def test_the_third_failure_alerts_with_the_error_code_and_no_job_id(sent):
    _fail("job-a", 3)
    [(message, kwargs)] = sent.calls
    # The error's own text can name a file, so the whole event is pinned.
    assert message == f"Expired songs are not being deleted: {EVENT} (AccessDenied)"
    assert set(kwargs) == {"level", "fingerprint"}
    assert kwargs["level"] == "error"
    assert kwargs["fingerprint"] == [
        "retention",
        "delete-stuck",
        EVENT,
        "AccessDenied",
    ]


def test_many_stuck_songs_send_one_alert_until_the_window_passes(sent):
    for i in range(20):
        _fail(f"job-{i}", 3)
    assert len(sent.calls) == 1
    sent.clock.now += cleanup.MAX_BACKOFF_SECONDS - 1
    _fail("job-0", 1)
    assert len(sent.calls) == 1
    sent.clock.now += 1
    _fail("job-0", 1)
    assert len(sent.calls) == 2


def test_another_kind_of_failure_has_its_own_alert(sent):
    _fail("job-a", 3)
    _fail("job-b", 3, exc=RuntimeError("no code"), event="retention_db_delete_failed")
    assert len(sent.calls) == 2
    assert "retention_db_delete_failed (RuntimeError)" in sent.calls[1][0]


def test_another_error_code_is_not_hidden_by_the_first(sent):
    _fail("job-a", 3)
    _fail("job-b", 3, exc=ClientError({"Error": {"Code": "SlowDown"}}, "DeleteObject"))
    assert [m.rsplit("(", 1)[1] for m, _ in sent.calls] == ["AccessDenied)", "SlowDown)"]


def test_a_long_code_is_cut(sent):
    _fail("job-a", 3, exc=ClientError({"Error": {"Code": "x" * 500}}, "DeleteObject"))
    assert sent.calls[0][0].endswith(f"({'x' * 80})")


def test_a_broken_alert_never_stops_the_sweep(sent, monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("sentry down")

    monkeypatch.setattr(cleanup.sentry_sdk, "capture_message", boom)
    _fail("job-a", 3)
    assert cleanup._failed["job-a"][0] == 3
