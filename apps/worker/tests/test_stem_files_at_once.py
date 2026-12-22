"""retain_stems with several stems in hand at once (STEM_FILES_AT_ONCE)."""

import json
import threading
import time

import pytest
from boto3.exceptions import S3UploadFailedError
from botocore.exceptions import EndpointConnectionError

from worker import pipeline

JOB = "550e8400-e29b-41d4-a716-446655440000"
NAMES = sorted(pipeline.ALL_STEMS)


class _Fake:
    """Stands in for the encoder and R2: records order and overlap, and can fail on demand."""

    def __init__(self, monkeypatch, *, hold=0.03):
        self.lock = threading.Lock()
        self.hold = hold
        self.log: list[tuple[str, str]] = []
        self.now = {"encode": 0, "put": 0}
        self.max_encode = self.max_all = 0
        self.fail: dict[tuple[str, str], BaseException] = {}
        self.slow: dict[tuple[str, str], float] = {}
        monkeypatch.setattr(
            pipeline,
            "_encode_stem_opus",
            lambda src, out, stem, job_id="": self._work("encode", stem, "encode")
            or f"{stem}.opus",
        )
        monkeypatch.setattr(
            pipeline, "upload_stem", lambda job, stem, path, kind: self._work("put", stem, kind)
        )
        monkeypatch.setattr(pipeline.sentry_sdk, "capture_message", lambda *a, **k: None)

    def _work(self, group, stem, kind):
        with self.lock:
            self.log.append((stem, kind))
            self.now[group] += 1
            self.max_encode = max(self.max_encode, self.now["encode"])
            self.max_all = max(self.max_all, sum(self.now.values()))
        try:
            time.sleep(self.slow.get((stem, kind), self.hold))
            if (stem, kind) in self.fail:
                raise self.fail[(stem, kind)]
        finally:
            with self.lock:
                self.now[group] -= 1

    def busy(self):
        return sum(self.now.values())


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.delenv("STEM_FILES_AT_ONCE", raising=False)
    return _Fake(monkeypatch)


@pytest.fixture
def stems(tmp_path):
    for name in NAMES:
        (tmp_path / f"{name}.wav").write_bytes(b"RIFF")
    return {name: str(tmp_path / f"{name}.wav") for name in NAMES}


def _events(capsys, event):
    rows = [json.loads(line) for line in capsys.readouterr().err.splitlines() if line[:1] == "{"]
    return [(r["level"], json.loads(r["detail"])) for r in rows if r["event"] == event]


@pytest.mark.parametrize(
    "raw,want", [(None, 3), ("", 3), (" 2 ", 2), ("1", 1), ("5", 5), ("0", 1), ("-4", 1)]
)
def test_the_switch(monkeypatch, capsys, raw, want):
    monkeypatch.delenv("STEM_FILES_AT_ONCE", raising=False)
    if raw is not None:
        monkeypatch.setenv("STEM_FILES_AT_ONCE", raw)
    assert pipeline._stem_files_at_once() == want
    assert _events(capsys, "env_int_invalid") == []


def test_a_typo_in_the_switch_is_logged_and_means_the_default(monkeypatch, capsys):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", "three")
    assert pipeline._stem_files_at_once() == 3
    assert _events(capsys, "env_int_invalid") == [("WARN", {"name": "STEM_FILES_AT_ONCE"})]


def test_three_files_in_hand_and_never_more_than_two_encoding(fake, stems):
    report = pipeline.retain_stems(JOB, stems)
    assert report["complete"] is True
    assert (fake.max_all, fake.max_encode) == (3, 2)


def test_the_encode_limit_holds_when_more_files_are_allowed(fake, stems, monkeypatch):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", "6")
    pipeline.retain_stems(JOB, stems)
    assert fake.max_encode == 2
    assert fake.max_all > 3


def test_a_stem_that_is_uploading_does_not_hold_an_encode_slot(fake, stems):
    """The third stem encodes while the first two are still sending their Opus files."""
    fake.slow[(NAMES[0], "play")] = fake.slow[(NAMES[1], "play")] = 0.3
    pipeline.retain_stems(JOB, stems)
    third = fake.log.index((NAMES[2], "encode"))
    assert third < fake.log.index((NAMES[0], "download"))
    assert third < fake.log.index((NAMES[1], "download"))


def test_one_at_a_time_is_the_old_order_exactly(fake, stems, monkeypatch):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", "1")
    pipeline.retain_stems(JOB, dict(reversed(stems.items())))
    assert fake.log == [(n, kind) for n in NAMES for kind in ("encode", "play", "download")]
    assert fake.max_all == 1


def test_the_report_keeps_the_sorted_order_whatever_finishes_first(fake, stems):
    fake.slow[(NAMES[0], "play")] = 0.3
    report = pipeline.retain_stems(JOB, stems)
    assert fake.log[-1] != (NAMES[0], "encode")
    assert report["play"] == NAMES and report["download"] == NAMES


def test_a_failed_put_costs_its_own_file_and_nothing_runs_on_after_the_return(fake, stems, capsys):
    first, second = NAMES[:2]
    fake.fail[(first, "play")] = RuntimeError("R2 503")
    fake.fail[(second, "download")] = ValueError("R2 403")
    fake.slow[(NAMES[-1], "download")] = 0.3
    before = threading.active_count()
    report = pipeline.retain_stems(JOB, stems)
    assert fake.busy() == 0 and threading.active_count() == before
    assert len(fake.log) == 18, "every other file is still tried, as before"
    assert report["play"] == NAMES[1:]
    assert report["download"] == [n for n in NAMES if n != second]
    assert report["complete"] is False
    failed = _events(capsys, "stem_retain_failed")
    assert sorted((lv, d["stem"], d["kind"], d["error_type"], d["error"]) for lv, d in failed) == [
        ("ERROR", first, "play", "RuntimeError", "R2 503"),
        ("ERROR", second, "download", "ValueError", "R2 403"),
    ]
    assert {d["job_id"] for _, d in failed} == {JOB}


def test_an_unexpected_error_comes_out_as_itself_after_the_running_files_ended(fake, stems):
    """Not an upload failure (those are caught): something nobody planned for. It used to end
    the loop at once. Now the files in hand end first and the stems still queued then are cancelled.
    """
    fake.fail[(NAMES[0], "encode")] = KeyError("unplanned")
    fake.slow[(NAMES[1], "encode")] = 0.3
    fake.slow[(NAMES[2], "encode")] = 0.3
    before = threading.active_count()
    with pytest.raises(KeyError, match="unplanned"):
        pipeline.retain_stems(JOB, stems)
    assert fake.busy() == 0 and threading.active_count() == before
    assert NAMES[-1] not in {stem for stem, _ in fake.log}


def test_a_drain_that_expires_while_stems_wait_starts_none_of_them(
    fake, stems, monkeypatch, capsys
):
    """The third stem is already waiting for an encode slot when the drain budget runs out."""
    gone = threading.Event()
    monkeypatch.setattr(pipeline, "_drain_abandoned", gone.is_set)
    real = pipeline._encode_stem_opus

    def encode(src, out, stem, job_id=""):
        opus = real(src, out, stem, job_id)
        gone.set()
        return opus

    monkeypatch.setattr(pipeline, "_encode_stem_opus", encode)
    fake.slow[(NAMES[0], "encode")] = fake.slow[(NAMES[1], "encode")] = 0.2
    before = threading.active_count()
    report = pipeline.retain_stems(JOB, stems)
    assert threading.active_count() == before
    assert {stem for stem, _ in fake.log} == set(NAMES[:2])
    assert report == {
        "play": NAMES[:2],
        "download": NAMES[:2],
        "expected": list(pipeline.ALL_STEMS),
        "complete": False,
        "abandoned": True,
    }
    err = capsys.readouterr().err
    assert err.count("stems_retain_abandoned_for_drain") == 1
    assert "stems_retain_timing" not in err and "stems_retained_incomplete" not in err


def test_the_timing_line_has_the_time_per_kind_and_no_names(fake, stems, capsys):
    for name in NAMES:
        fake.slow[(name, "encode")] = 0.05
        fake.slow[(name, "play")] = 0.02
        fake.slow[(name, "download")] = 0.1
    fake.fail[(NAMES[0], "download")] = RuntimeError("a slow failure is time spent too")
    pipeline.retain_stems(JOB, stems)
    ((level, d),) = _events(capsys, "stems_retain_timing")
    assert level == "INFO"
    assert set(d) == {"job_id", "at_once", "wall_s", "encode_s", "play_s", "download_s"}
    assert d["at_once"] == 3
    assert 0.3 <= d["encode_s"] < 1.0
    assert 0.12 <= d["play_s"] < 0.6
    assert 0.6 <= d["download_s"] < 1.5
    assert 0.3 <= d["wall_s"] < d["encode_s"] + d["play_s"] + d["download_s"]


def test_the_timing_line_sums_each_stem_s_own_time(fake, stems, capsys):
    fake.slow[(NAMES[0], "encode")] = 0.3
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stems_retain_timing")
    assert 0.45 <= d["encode_s"] < 1.5


@pytest.mark.parametrize("at_once", [1, 5])
def test_the_timing_line_names_the_switch_in_use(fake, stems, monkeypatch, capsys, at_once):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", str(at_once))
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stems_retain_timing")
    assert d["at_once"] == at_once


def test_encode_time_leaves_out_the_wait_for_a_slot(fake, stems, capsys, monkeypatch):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", "6")
    for n in NAMES:
        fake.slow[(n, "encode")] = 0.1
        fake.slow[(n, "play")] = fake.slow[(n, "download")] = 0.0
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stems_retain_timing")
    assert 0.6 <= d["encode_s"] < 1.1


@pytest.mark.parametrize("kind", ["play", "download"])
def test_the_error_boto_raises_costs_only_its_file(fake, stems, kind):
    """boto3's errors derive from Exception only, not from OSError or RuntimeError."""
    fake.fail[(NAMES[0], kind)] = S3UploadFailedError("An error occurred (503)")
    report = pipeline.retain_stems(JOB, stems)
    other = "play" if kind == "download" else "download"
    assert (report[kind], report[other]) == (NAMES[1:], NAMES)


def test_a_long_storage_error_is_cut_to_300_characters(fake, stems, capsys):
    fake.fail[(NAMES[0], "play")] = RuntimeError("x" * 1000)
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stem_retain_failed")
    assert d["error"] == "x" * 300


def test_the_storage_error_keeps_its_start(fake, stems, capsys):
    fake.fail[(NAMES[0], "play")] = RuntimeError("a" * 300 + "b" * 700)
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stem_retain_failed")
    assert d["error"] == "a" * 300


def test_a_dropped_connection_costs_only_its_file(fake, stems):
    """upload_file wraps only ClientError; a lost connection comes through as botocore raises it."""
    fake.fail[(NAMES[0], "play")] = EndpointConnectionError(endpoint_url="https://r2.invalid")
    report = pipeline.retain_stems(JOB, stems)
    assert (report["play"], report["download"]) == (NAMES[1:], NAMES)


def test_encode_time_leaves_out_the_upload_that_follows(fake, stems, capsys):
    fake.slow[(NAMES[0], "play")] = 0.5
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stems_retain_timing")
    assert d["encode_s"] < 0.6


def test_a_stem_whose_playback_file_failed_still_counts_in_the_timing_line(fake, stems, capsys):
    fake.slow[(NAMES[0], "play")] = 0.3
    fake.fail[(NAMES[0], "play")] = RuntimeError("R2 503")
    pipeline.retain_stems(JOB, stems)
    ((_, d),) = _events(capsys, "stems_retain_timing")
    assert d["play_s"] >= 0.4


def test_a_drain_that_expires_after_the_last_file_is_not_called_complete(fake, stems, monkeypatch):
    monkeypatch.setattr(pipeline, "_drain_abandoned", lambda: len(fake.log) == 18)
    report = pipeline.retain_stems(JOB, stems)
    assert report["play"] == NAMES
    assert (report["complete"], report["abandoned"]) == (False, True)


def test_a_blank_switch_is_not_a_typo(monkeypatch, capsys):
    monkeypatch.setenv("STEM_FILES_AT_ONCE", "   ")
    assert pipeline._stem_files_at_once() == 3
    assert _events(capsys, "env_int_invalid") == []
