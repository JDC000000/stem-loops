"""Runs ffmpeg / ffprobe on a file a user uploaded, with limits and a small environment.

One child process may use at most ``MEDIA_TOOL_MEMORY_MB`` of address space and as many CPU
seconds as its wall-clock timeout. When an allocation is refused, ffmpeg exits non-zero or writes
no audio; the pipeline ends both as UPLOAD_INVALID, like any file it cannot decode.

HOW THE LIMITS ARE SET. ``/bin/sh`` sets them on itself with ``ulimit`` and then ``exec``s the
tool, so the tool keeps the same pid (a timeout kills the tool, not a parent shell) and never runs
unlimited, not even for a moment. Not ``preexec_fn``: that runs Python between fork and exec, which
can deadlock in a process with threads, and this worker has many. The tool and its arguments are
passed as positional parameters (``"$@"``), never pasted into the script, so no file name can be
read as shell.

NOT for yt-dlp: it starts a JavaScript runtime that reserves many GB of address space up front, and
an address-space limit would break links.
"""

from __future__ import annotations

import math
import os
import resource
import subprocess
import sys
import threading
from typing import BinaryIO

from .errors import InternalError
from .logger import log_structured

MEMORY_ENV = "MEDIA_TOOL_MEMORY_MB"
# Measured on ffmpeg 6.1.1 and 7.0.2 (lowest limit at which the decode still works): 218 to 406 MB
# for mp3, m4a, aac, flac, wav, aiff, ogg, opus, webm, 1080p to 8K mp4 / mov, 3-hour and 5-hour files
# and 200 MB WAVs. Most of that is the program and its libraries, not the song. 1024 is 2.5 times the
# highest, and two uploads at the limit still fit the 4 GB machine beside the worker.
MEMORY_DEFAULT_MB = 1024
# A typo must not refuse every upload: anything below this is treated as invalid.
MEMORY_MIN_MB = 512

# How much of the tool's stdout and of its stderr is kept, from the start. ffprobe answers with one
# number and we log 200 characters of an error; the rest is read and thrown away, so the tool never
# blocks on a full pipe and its messages never fill this process's memory.
OUTPUT_KEPT_BYTES = 64 * 1024

# What ffmpeg needs, and nothing else: no database, storage or provider credential.
_ENV_ALLOWED = frozenset(
    {"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LANGUAGE", "TZ", "LD_LIBRARY_PATH"}
)

# Exit status of the wrapper when a limit could not be set. ffmpeg / ffprobe never use it.
_LIMIT_NOT_SET = 125
# The shell's own: the tool is not there or cannot be started (126, 127).
_NOT_STARTED = (126, 127)
# With no memory limit `ulimit -v` is not called at all: asking for "unlimited" is refused when a
# hard limit is already in force.
_NO_MEMORY_LIMIT = "none"
_SCRIPT = (
    f'[ "$1" = {_NO_MEMORY_LIMIT} ] || ulimit -v "$1" || exit {_LIMIT_NOT_SET}; '
    f'ulimit -t "$2" || exit {_LIMIT_NOT_SET}; '
    'shift 2; exec "$@"'
)


def memory_limit_mb() -> int | None:
    """``MEDIA_TOOL_MEMORY_MB``: default 1024; ``0`` = no memory limit; anything unparseable or
    under 512 = the default, with a WARN."""
    raw = os.environ.get(MEMORY_ENV, "").strip()
    if not raw:
        return MEMORY_DEFAULT_MB
    try:
        value = int(raw)
    except ValueError:
        value = -1
    if value == 0:
        return None
    if value < MEMORY_MIN_MB:
        log_structured("WARN", "env_int_invalid", name=MEMORY_ENV, using=MEMORY_DEFAULT_MB)
        return MEMORY_DEFAULT_MB
    return value


def media_tool_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k in _ENV_ALLOWED or k.startswith("LC_")}


def _within_hard(limit: int, which: int) -> int:
    """Never above the hard limit already in force: only root may raise that."""
    hard = resource.getrlimit(which)[1]
    return limit if hard == resource.RLIM_INFINITY else min(limit, hard)


def _limited(cmd: list[str], timeout_s: float) -> list[str]:
    if not sys.platform.startswith("linux"):
        return cmd  # a developer's Mac has no working `ulimit -v`; production is Linux
    mb = memory_limit_mb()
    kib = _NO_MEMORY_LIMIT
    if mb is not None:
        kib = str(_within_hard(mb * 1024 * 1024, resource.RLIMIT_AS) // 1024)
    cpu_s = _within_hard(max(1, math.ceil(timeout_s)), resource.RLIMIT_CPU)
    return ["/bin/sh", "-c", _SCRIPT, "media-tool", kib, str(cpu_s), *cmd]


def _keep_start(pipe: BinaryIO, kept: bytearray) -> None:
    """Read ``pipe`` to its end and keep only the first ``OUTPUT_KEPT_BYTES``."""
    with pipe:
        while chunk := pipe.read1(OUTPUT_KEPT_BYTES):
            kept += chunk[: OUTPUT_KEPT_BYTES - len(kept)]


def run_media_tool(cmd: list[str], *, timeout_s: float) -> subprocess.CompletedProcess:
    """``subprocess.run`` for one ffmpeg / ffprobe call on an upload, keeping only the start of
    what the tool prints. Raises ``subprocess.TimeoutExpired`` like it, and ``InternalError`` (ours,
    not the file's) when the limits could not be set or the tool could not be started."""
    out, err = bytearray(), bytearray()
    with subprocess.Popen(
        _limited(cmd, timeout_s),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=media_tool_env(),
    ) as child:
        readers = [
            threading.Thread(target=_keep_start, args=pair, daemon=True)
            for pair in ((child.stdout, out), (child.stderr, err))
        ]
        try:
            for reader in readers:
                reader.start()
            code = child.wait(timeout=timeout_s)
        except BaseException:
            child.kill()
            raise
        finally:
            for reader in readers:
                if reader.ident is not None:
                    reader.join()  # ends with the tool: it has no children to hold the pipe
    # tags in the file can hold any bytes
    stdout, stderr = (bytes(b).decode("utf-8", "replace") for b in (out, err))
    if code == _LIMIT_NOT_SET:
        raise InternalError("media tool limits could not be set")
    if code in _NOT_STARTED:
        raise InternalError(f"media tool did not start: {stderr[:200]}")
    return subprocess.CompletedProcess(cmd, code, stdout, stderr)
