"""#888: `tests/dep_guard.py` tells a wrong-dependency run apart from a regression."""

from __future__ import annotations

from importlib import metadata

import pytest

from tests import dep_guard

CONSTRAINTS_TEXT = "scipy==1.17.1\nsentry-sdk==2.68.1  # pinned\nsentry-sdk-extra==9.9.9\n"


@pytest.fixture
def constraints(tmp_path):
    p = tmp_path / "constraints-test.txt"
    p.write_text(CONSTRAINTS_TEXT)
    return p


def test_pinned_version_reads_the_exact_package_line(constraints):
    assert dep_guard.pinned_version("sentry-sdk", constraints) == "2.68.1"
    assert dep_guard.pinned_version("Sentry-SDK", constraints) == "2.68.1"
    assert dep_guard.pinned_version("sentry-sdk-extra", constraints) == "9.9.9"
    assert dep_guard.pinned_version("sentry", constraints) is None


def test_the_real_constraints_file_pins_sentry_sdk():
    assert dep_guard.pinned_version("sentry-sdk") is not None


def test_a_matching_install_is_no_problem(monkeypatch, constraints):
    monkeypatch.setattr(metadata, "version", lambda _name: "2.68.1")
    assert dep_guard.pin_problem("sentry-sdk", constraints) is None


@pytest.mark.parametrize("have", ["3.1.0", "2.66.0", "2.68.10"])
def test_a_different_install_is_named_with_the_fix(monkeypatch, constraints, have):
    monkeypatch.setattr(metadata, "version", lambda _name: have)
    problem = dep_guard.pin_problem("sentry-sdk", constraints)
    assert problem is not None
    assert have in problem and "2.68.1" in problem and "-c constraints-prod.txt" in problem


def test_a_missing_package_and_a_missing_pin_are_problems(monkeypatch, constraints):
    def _gone(_name):
        raise metadata.PackageNotFoundError

    monkeypatch.setattr(metadata, "version", _gone)
    assert "not installed" in dep_guard.pin_problem("sentry-sdk", constraints)
    assert "no `nope==` pin" in dep_guard.pin_problem("nope", constraints)


def test_the_fixture_skips_locally_and_fails_under_ci(monkeypatch):
    asked: list[str] = []
    monkeypatch.setattr(dep_guard, "pin_problem", lambda p: asked.append(p) or "wrong sdk")
    fixture = dep_guard.pinned_sentry_sdk.__wrapped__
    monkeypatch.delenv("CI", raising=False)
    with pytest.raises(BaseException) as local:  # noqa: B017 -- Skipped is not an Exception
        fixture()
    assert local.type is pytest.skip.Exception
    monkeypatch.setenv("CI", "true")
    with pytest.raises(BaseException) as ci:  # noqa: B017
        fixture()
    assert ci.type is pytest.fail.Exception
    assert asked == ["sentry-sdk", "sentry-sdk"]
