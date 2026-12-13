"""#888: `tests/dep_guard.py` tells a wrong-dependency run apart from a regression."""

from __future__ import annotations

from importlib import metadata

import pytest
from packaging.version import Version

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


# --- #907: sentry-sdk is capped below 3 in every file that declares it ---------------------
# sentry-sdk 3.x rejects `send_default_pii` (TypeError at init: the worker would not start).
# Lifting the cap belongs in the PR that ports sentry_options() to the 3.x option names.

SENTRY_DECLARERS = [
    p for p in dep_guard.REQUIREMENT_FILES if dep_guard.declared_requirements("sentry-sdk", p)
]


def test_requirements_txt_and_pyproject_declare_sentry_sdk():
    names = {p.name for p in SENTRY_DECLARERS}
    assert {"requirements.txt", "pyproject.toml"} <= names, names


@pytest.mark.parametrize("path", SENTRY_DECLARERS, ids=lambda p: p.name)
@pytest.mark.parametrize("v", ["3.0.0rc1", "3.0.0", "3.0.1", "3.1.0", "4.0.0"])
def test_no_requirement_file_allows_sentry_sdk_3(path, v):
    for req in dep_guard.declared_requirements("sentry-sdk", path):
        assert not req.specifier.contains(v, prereleases=True), f"{path.name}: {req} allows {v}"


@pytest.mark.parametrize("path", SENTRY_DECLARERS, ids=lambda p: p.name)
def test_the_floor_and_the_production_pin_are_still_allowed(path):
    pin = dep_guard.pinned_version("sentry-sdk")
    assert pin is not None and Version(pin) < Version("3")
    for req in dep_guard.declared_requirements("sentry-sdk", path):
        assert req.specifier.contains(pin), f"{path.name}: {req} rejects the production pin {pin}"
        assert req.specifier.contains("2.66.0"), f"{path.name}: {req} lost the 2.66.0 floor"
        assert not req.specifier.contains("2.65.0"), f"{path.name}: {req} dropped the floor"


def test_declared_requirements_parses_both_file_kinds(tmp_path):
    txt = tmp_path / "requirements.txt"
    txt.write_text("# c\n-c x.txt\nSentry_SDK>=2,<3  # note\nsentry-sdk-extra>=9\n\n")
    toml = tmp_path / "pyproject.toml"
    toml.write_text('[project]\ndependencies = ["sentry-sdk>=2.66.0", "httpx"]\n')
    assert [str(r) for r in dep_guard.declared_requirements("sentry-sdk", txt)] == [
        "Sentry_SDK<3,>=2"
    ]
    assert [str(r) for r in dep_guard.declared_requirements("sentry-sdk", toml)] == [
        "sentry-sdk>=2.66.0"
    ]
    assert dep_guard.declared_requirements("nope", txt) == []
