"""ffmpeg / ffprobe on an uploaded file run with limits and without the worker's credentials.

The limits are checked with a stand-in tool that asks for more than it may have, and the real
ffmpeg is run on one ordinary file of every accepted type.
"""

from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path

import pytest

from worker import job_failure, media_tool, pipeline
from worker.errors import InternalError, UploadInvalidError

pytestmark = pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="limits are applied on Linux only"
)


def _ffmpeg_or_none() -> str | None:
    try:
        return pipeline._ffmpeg_bin()
    except Exception:  # noqa: BLE001
        return None


FFMPEG = _ffmpeg_or_none()
needs_ffmpeg = pytest.mark.skipif(
    FFMPEG is None and not os.environ.get("CI"), reason="no ffmpeg (system or imageio)"
)


@pytest.fixture(autouse=True)
def _default_limits(monkeypatch):
    monkeypatch.delenv(media_tool.MEMORY_ENV, raising=False)
    monkeypatch.delenv("FFMPEG_DECODE_TIMEOUT_SEC", raising=False)
    monkeypatch.delenv("MAX_UPLOAD_DURATION_SEC", raising=False)


@pytest.fixture
def staged(monkeypatch):
    uploaded: list[str] = []
    source: dict = {}
    monkeypatch.setattr(
        pipeline, "download_object", lambda _k, dest: shutil.copy(source["path"], dest)
    )
    monkeypatch.setattr(
        pipeline, "upload_input", lambda _j, p: uploaded.append(p) or "https://presigned"
    )
    return source, uploaded


def _tool(path: Path, python: str) -> str:
    """An executable stand-in for ffmpeg: a Python script run by this interpreter."""
    path.write_text(f"#!{sys.executable}\n{python}")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


_WRITE_WAV = """
import math, struct, sys, wave
with wave.open(sys.argv[-1], "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(8000)
    w.writeframes(b"".join(struct.pack("<hh", int(9000*math.sin(i/9)), 0) for i in range(80000)))
"""


# ---------------------------------------------------------------- the limits


def _stand_in_upload(monkeypatch, tmp_path, staged, tool_source: str):
    source, _ = staged
    (tmp_path / "song").write_bytes(b"any bytes")
    source["path"] = str(tmp_path / "song")
    tool = _tool(tmp_path / "ffmpeg", tool_source)
    monkeypatch.setattr(pipeline, "_ffmpeg_bin", lambda: tool)
    monkeypatch.setattr(pipeline, "_probe_duration_sec", lambda _p: 10.0)


def test_a_decode_inside_the_memory_limit_is_staged(monkeypatch, tmp_path, staged):
    _stand_in_upload(monkeypatch, tmp_path, staged, "x = bytearray(64 << 20)\n" + _WRITE_WAV)
    assert pipeline._prepare_upload_source("job", "k") == ("https://presigned", None)


def test_a_decode_over_the_memory_limit_ends_as_an_invalid_upload(monkeypatch, tmp_path, staged):
    _stand_in_upload(monkeypatch, tmp_path, staged, "x = bytearray(3 << 30)\n" + _WRITE_WAV)
    with pytest.raises(UploadInvalidError) as ei:
        pipeline._prepare_upload_source("job", "k")
    assert ei.value.error_code == "UPLOAD_INVALID"
    assert "couldn't read that file" in ei.value.user_message
    assert "UPLOAD_INVALID" not in job_failure.NEVER_REFUNDED_CODES  # the song comes back
    assert staged[1] == []  # nothing staged, so nothing billed


def test_a_decode_that_leaves_an_empty_wav_ends_as_an_invalid_upload(monkeypatch, tmp_path, staged):
    empty = "import sys, wave\nw = wave.open(sys.argv[-1], 'wb')\n"
    empty += "w.setnchannels(2); w.setsampwidth(2); w.setframerate(44100); w.close()\n"
    _stand_in_upload(monkeypatch, tmp_path, staged, empty)
    monkeypatch.setattr(pipeline, "_probe_duration_sec", lambda _p: 0.0)
    with pytest.raises(UploadInvalidError):
        pipeline._prepare_upload_source("job", "k")
    assert staged[1] == []


def test_the_limits_in_force_inside_the_tool(monkeypatch):
    show = ["/bin/sh", "-c", "ulimit -v; ulimit -t"]
    r = media_tool.run_media_tool(show, timeout_s=29.5)
    assert r.stdout.split() == [str(1024 * 1024), "30"]
    monkeypatch.setenv(media_tool.MEMORY_ENV, "2048")
    r = media_tool.run_media_tool(show, timeout_s=30)
    assert r.stdout.split() == [str(2048 * 1024), "30"]
    monkeypatch.setenv(media_tool.MEMORY_ENV, "0")  # the off switch leaves the CPU limit on
    r = media_tool.run_media_tool(show, timeout_s=30)
    assert r.stdout.split()[1] == "30" and r.stdout.split()[0] != str(1024 * 1024)


@pytest.mark.parametrize("bad", ["", "abc", "-1", "100", "1.5"])
def test_a_bad_memory_setting_is_the_default(monkeypatch, bad):
    monkeypatch.setenv(media_tool.MEMORY_ENV, bad)
    assert media_tool.memory_limit_mb() == media_tool.MEMORY_DEFAULT_MB


def test_a_tool_that_uses_its_cpu_seconds_up_is_stopped(monkeypatch):
    monkeypatch.setattr(media_tool, "_within_hard", lambda limit, which: min(limit, 1 << 40))
    limited = media_tool._limited([sys.executable, "-c", "while True: pass"], 1.0)
    r = subprocess.run(limited, timeout=60)
    assert r.returncode < 0  # killed by the kernel, long before the 60 s here


def test_a_timeout_kills_the_tool_itself(tmp_path):
    pid_file = tmp_path / "pid"
    code = f"import os,time; open({str(pid_file)!r},'w').write(str(os.getpid())); time.sleep(60)"
    with pytest.raises(subprocess.TimeoutExpired):
        media_tool.run_media_tool([sys.executable, "-c", code], timeout_s=3)
    pid = int(pid_file.read_text())
    time.sleep(0.1)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_limits_that_cannot_be_set_are_our_fault_not_the_files(monkeypatch):
    monkeypatch.setattr(media_tool, "_within_hard", lambda *_a: "not-a-number")
    monkeypatch.setattr(media_tool, "memory_limit_mb", lambda: None)
    with pytest.raises(InternalError):
        media_tool.run_media_tool(["/bin/true"], timeout_s=5)


def test_with_the_memory_limit_off_a_hard_limit_in_force_does_not_stop_the_tool(monkeypatch):
    monkeypatch.setenv(media_tool.MEMORY_ENV, "0")
    show = media_tool._limited(["/bin/sh", "-c", "ulimit -v"], 5.0)
    hard = ["/bin/sh", "-c", 'ulimit -v 4194304; exec "$@"', "sh", *show]
    r = subprocess.run(hard, capture_output=True, text=True, timeout=20)
    assert (r.returncode, r.stdout.strip()) == (0, "4194304")


def test_a_limit_above_the_hard_limit_in_force_is_lowered_to_it(monkeypatch):
    monkeypatch.setattr(media_tool.resource, "getrlimit", lambda _w: (0, 600 << 20))
    assert media_tool._limited(["x"], 5.0)[4] == str(600 * 1024)


def test_a_tool_that_is_not_there_or_cannot_run_is_our_fault_not_the_files(tmp_path):
    plain = tmp_path / "ffmpeg"
    plain.write_text("not a program")
    for tool in (str(tmp_path / "missing"), str(plain)):
        with pytest.raises(InternalError):
            media_tool.run_media_tool([tool], timeout_s=5)


def test_bytes_that_are_not_text_in_the_tool_output_do_not_fail_the_run():
    r = media_tool.run_media_tool(["/bin/sh", "-c", "printf '\\377\\376' >&2"], timeout_s=10)
    assert r.returncode == 0 and r.stderr


def test_the_tool_cannot_read_the_workers_input():
    """Run in a child of its own whose input has text waiting, as pytest replaces stdin."""
    code = (
        "from worker import media_tool\n"
        "r = media_tool.run_media_tool(['/bin/cat'], timeout_s=10)\n"
        "print(repr(r.stdout))"
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)}
    r = subprocess.run(
        [sys.executable, "-c", code], input="typed", capture_output=True, text=True, env=env
    )
    assert r.stdout.strip() == "''", r.stderr


def test_arguments_reach_the_tool_unchanged():
    odd = ["$HOME", "`id`", "a b", "; exit 3", '"', "*", "-t"]
    code = "import sys; print(sys.argv[1:])"
    r = media_tool.run_media_tool([sys.executable, "-c", code, *odd], timeout_s=20)
    assert r.returncode == 0 and r.stdout.strip() == repr(odd)


# ---------------------------------------------------------------- the environment


def test_the_decode_gets_no_credential_in_its_environment(monkeypatch, tmp_path, staged):
    secret_names = [
        "DATABASE_URL",
        "DATABASE_POOL_URL",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "REPLICATE_API_TOKEN",
        "PROXY_URL",
        "SENTRY_DSN",
        "KLANGIO_API_KEY",
    ]
    for name in secret_names:
        monkeypatch.setenv(name, "value-for-this-test")
    monkeypatch.setenv("LC_ALL", "C.UTF-8")
    seen = tmp_path / "env"
    dump = f"import os; open({str(seen)!r}, 'w').write('\\n'.join(os.environ))\n"
    _stand_in_upload(monkeypatch, tmp_path, staged, dump + _WRITE_WAV)
    pipeline._prepare_upload_source("job", "k")
    names = seen.read_text().split("\n")
    assert not set(names) & set(secret_names)
    assert {"PATH", "HOME", "LC_ALL"} <= set(names)


# ---------------------------------------------------------------- what opens the raw file


@needs_ffmpeg
def test_the_raw_upload_is_never_opened_inside_the_worker_process(monkeypatch, tmp_path, staged):
    import soundfile as sf

    source, uploaded = staged
    source["path"] = str(tmp_path / "s.wav")
    _tone(source["path"])
    opened: list[str] = []
    real = sf.info
    monkeypatch.setattr(sf, "info", lambda p, *a, **k: (opened.append(str(p)), real(p, *a, **k))[1])
    pipeline._prepare_upload_source("job", "k")
    assert uploaded and opened  # our own decoded WAV is still measured
    assert not [p for p in opened if p.endswith("raw_input")]


def test_the_raw_length_probe_carries_the_upload_guard(monkeypatch, tmp_path):
    seen: list[list[str]] = []

    def fake(cmd, *, timeout_s):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, "12.5\n", "")

    monkeypatch.setattr(pipeline.shutil, "which", lambda name: "/usr/bin/" + name)
    monkeypatch.setattr(pipeline, "run_media_tool", fake)
    assert pipeline._probe_raw_upload_sec("/x/raw_input") == 12.5
    (cmd,) = seen
    assert cmd[0].endswith("ffprobe") and cmd[-1] == "/x/raw_input"
    assert cmd[cmd.index("-protocol_whitelist") + 1] == "file,pipe"
    assert "hls" not in cmd[cmd.index("-format_whitelist") + 1].split(",")
    assert cmd[cmd.index("-max_streams") + 1] == str(pipeline.UPLOAD_MAX_TRACKS)


@pytest.mark.parametrize("out", ["", "N/A\n", "nan\n", "inf\n", "0\n", "-3\n"])
def test_a_raw_length_that_says_nothing_is_unknown(monkeypatch, out):
    monkeypatch.setattr(pipeline.shutil, "which", lambda name: "/usr/bin/" + name)
    monkeypatch.setattr(
        pipeline,
        "run_media_tool",
        lambda cmd, **_k: subprocess.CompletedProcess(cmd, 0, out, ""),
    )
    assert pipeline._probe_raw_upload_sec("/x/raw_input") is None


@pytest.mark.skipif(shutil.which("ffprobe") is None, reason="no ffprobe on PATH (CI runners)")
def test_the_real_ffprobe_reads_a_length_under_the_limits(tmp_path):
    _tone(tmp_path / "s.wav", secs=9)
    assert pipeline._probe_raw_upload_sec(str(tmp_path / "s.wav")) == pytest.approx(9.0, abs=0.05)


# ---------------------------------------------------------------- real files


def _tone(path, *extra: str, secs: int = 9) -> None:
    subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi"]
        + ["-i", f"sine=d={secs}:r=48000", *extra, str(path)],
        check=True,
        timeout=60,
    )


@needs_ffmpeg
@pytest.mark.parametrize(
    "ext", ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff", "mp4", "mov", "webm"]
)
def test_an_ordinary_file_of_every_accepted_type_is_staged(tmp_path, staged, ext):
    source, uploaded = staged
    src = tmp_path / f"song.{ext}"
    _tone(src)
    source["path"] = str(src)
    assert pipeline._prepare_upload_source("job", "k") == ("https://presigned", None)
    with wave.open(uploaded[0]) as w:
        assert w.getnframes() / w.getframerate() == pytest.approx(9.0, abs=0.1)


@needs_ffmpeg
def test_a_video_file_with_sound_is_staged(tmp_path, staged):
    source, uploaded = staged
    src = tmp_path / "clip.mov"
    video = ["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=5:d=9", "-c:v", "mpeg4"]
    _tone(src, *video, "-c:a", "aac")
    source["path"] = str(src)
    assert pipeline._prepare_upload_source("job", "k") == ("https://presigned", None)
    assert len(uploaded) == 1


@needs_ffmpeg
@pytest.mark.parametrize(("tracks", "accepted"), [(20, True), (128, True), (129, False)])
def test_the_track_limit(tmp_path, staged, tracks, accepted):
    source, uploaded = staged
    src = tmp_path / "multi.mov"
    _tone(src, *(["-map", "0:a"] * tracks), "-c:a", "pcm_s16le")
    source["path"] = str(src)
    if accepted:
        assert pipeline._prepare_upload_source("job", "k") == ("https://presigned", None)
        assert len(uploaded) == 1
        return
    with pytest.raises(UploadInvalidError):
        pipeline._prepare_upload_source("job", "k")
    assert uploaded == []


@needs_ffmpeg
def test_a_song_with_forty_cover_pictures_is_staged(tmp_path, staged):
    source, uploaded = staged
    pic = tmp_path / "p.jpg"
    subprocess.run(
        [FFMPEG, "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=s=64x64:d=1"]
        + ["-frames:v", "1", str(pic)],
        check=True,
    )
    extra = [x for _ in range(40) for x in ("-i", str(pic))]
    maps = ["-map", "0:a"] + [x for i in range(1, 41) for x in ("-map", f"{i}:v")]
    src = tmp_path / "pics.mp3"
    picture = ["-c:v", "copy", "-id3v2_version", "3", "-disposition:v", "attached_pic"]
    _tone(src, *extra, *maps, *picture)
    source["path"] = str(src)
    assert pipeline._prepare_upload_source("job", "k") == ("https://presigned", None)
    assert len(uploaded) == 1


def _printing(tmp_path, mb: int, then: str = "") -> list[str]:
    tool = tmp_path / "chatty.py"
    tool.write_text(
        "import sys\n"
        "for f in (sys.stderr, sys.stdout):\n"
        "    f.write('first ')\n"
        f"    for _ in range({mb} * 16): f.write('x' * 65536)\n" + then
    )
    return [sys.executable, str(tool)]


def test_what_a_tool_prints_does_not_fill_the_workers_memory(tmp_path):
    import tracemalloc

    tracemalloc.start()
    try:
        r = media_tool.run_media_tool(_printing(tmp_path, 100), timeout_s=60)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert r.returncode == 0
    for kept in (r.stdout, r.stderr):
        assert kept.startswith("first xxx")
        assert len(kept) == media_tool.OUTPUT_KEPT_BYTES
    assert peak < 4 * 1024 * 1024, f"{peak} bytes held for 200 MB of output"


def test_a_tool_that_prints_until_its_time_is_up_is_stopped(tmp_path):
    before = threading.active_count()
    t0 = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        media_tool.run_media_tool(
            _printing(tmp_path, 1, "while True: sys.stderr.write('x' * 65536)\n"), timeout_s=2
        )
    assert time.monotonic() - t0 < 10
    assert threading.active_count() == before


def test_a_failing_tool_keeps_its_exit_status_and_its_first_error(tmp_path):
    r = media_tool.run_media_tool(_printing(tmp_path, 1, "sys.exit(3)\n"), timeout_s=30)
    assert (r.returncode, r.stderr[:9]) == (3, "first xxx")
