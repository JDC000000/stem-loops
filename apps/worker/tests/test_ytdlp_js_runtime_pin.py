"""Block rate (2026-12-19): YouTube needs yt-dlp's EJS challenge solver plus a JavaScript
runtime, or it answers "Sign in to confirm you're not a bot" (52 of 84 prod attempts that day).
These pins keep both in the worker image; dropping either silently brings the blocks back."""

import importlib
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[1]


def _lines(name: str) -> list[str]:
    return [
        ln.strip()
        for ln in (ROOT / name).read_text().splitlines()
        if ln.strip() and not ln.lstrip().startswith("#")
    ]


def test_requirements_bring_the_ejs_solver_and_a_js_runtime():
    req = _lines("requirements.txt")
    assert any(re.match(r"^yt-dlp\[default\]>=", ln) for ln in req), req
    assert any(re.match(r"^deno>=", ln) for ln in req), req


def test_constraints_pin_ytdlp_ejs_and_deno_exactly():
    pins = dict(ln.split("==", 1) for ln in _lines("constraints-prod.txt") if "==" in ln)
    for name in ("yt-dlp", "yt-dlp-ejs", "deno"):
        assert re.fullmatch(r"\d+(\.\d+)+", pins.get(name, "")), (name, pins.get(name))
    # never older than the release this fix was measured against
    assert tuple(int(x) for x in pins["yt-dlp"].split(".")) >= (2026, 12, 12)


def test_default_attempt_budget_is_four(monkeypatch):
    from worker import downloader

    monkeypatch.delenv("YTDLP_MAX_ATTEMPTS", raising=False)
    try:
        assert importlib.reload(downloader).YTDLP_MAX_ATTEMPTS == 4
    finally:
        importlib.reload(downloader)


def test_env_override_of_the_attempt_budget_is_honoured(monkeypatch):
    from worker import downloader

    monkeypatch.setenv("YTDLP_MAX_ATTEMPTS", "3")
    try:
        assert importlib.reload(downloader).YTDLP_MAX_ATTEMPTS == 3
    finally:
        monkeypatch.delenv("YTDLP_MAX_ATTEMPTS", raising=False)
        importlib.reload(downloader)


def test_constraints_pin_the_default_extras_of_ytdlp_exactly():
    pins = dict(ln.split("==", 1) for ln in _lines("constraints-prod.txt") if "==" in ln)
    for name in ("brotli", "mutagen", "pycryptodomex"):
        assert re.fullmatch(r"\d+(\.\d+)+", pins.get(name, "")), (name, pins.get(name))
