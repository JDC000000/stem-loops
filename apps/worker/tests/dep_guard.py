"""#888: tell a test run on the wrong dependency set apart from a real regression.

`requirements.txt` carries FLOORS (`sentry-sdk>=2.66.0`); the versions production runs, and
CI installs, come from `constraints-prod.txt` (`pip install -r requirements.txt -c
constraints-prod.txt`). A local `pip install -r requirements.txt` without `-c` resolves
sentry-sdk 3.x, which no longer accepts the `send_default_pii` option `sentry_options()`
passes, so seven Sentry tests failed locally with a TypeError / a harness that never
started, while CI (pinned) stayed green. The tests assert the right thing for the pinned SDK;
what was missing was a way to say "this is not the SDK the worker ships with".
"""

from __future__ import annotations

import re
from importlib import metadata
from pathlib import Path

import pytest

from tests.db_guard import skip_or_fail

CONSTRAINTS = Path(__file__).resolve().parents[1] / "constraints-prod.txt"


def pinned_version(package: str, constraints: Path = CONSTRAINTS) -> str | None:
    """The `package==X` line of the constraints file, or None if it has none."""
    for line in constraints.read_text().splitlines():
        m = re.fullmatch(rf"\s*{re.escape(package)}\s*==\s*(\S+?)\s*(#.*)?", line, re.IGNORECASE)
        if m:
            return m.group(1)
    return None


def pin_problem(package: str, constraints: Path = CONSTRAINTS) -> str | None:
    """Why the installed `package` is not the version production pins, or None if it is."""
    want = pinned_version(package, constraints)
    if want is None:
        return f"{constraints.name} has no `{package}==` pin to compare against"
    try:
        have = metadata.version(package)
    except metadata.PackageNotFoundError:
        return f"{package} is not installed (production pins {want})"
    if have != want:
        return (
            f"installed {package} {have} is not the {want} that {constraints.name} pins "
            "(production and CI run the pin). Reinstall the way CI does: "
            "`pip install -r requirements.txt -r requirements-dev.txt -c constraints-prod.txt`"
        )
    return None


@pytest.fixture
def pinned_sentry_sdk() -> None:
    """Use on tests that drive the real sentry-sdk: skipped locally (failed under CI) when the
    installed SDK is not the pinned one. `test_sentry_sdk_is_the_pinned_version` is the single
    red test that names the cause, so a skip here hides nothing."""
    problem = pin_problem("sentry-sdk")
    if problem:
        skip_or_fail(problem)
