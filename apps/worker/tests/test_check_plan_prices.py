"""Unit tests for scripts/check_plan_prices.py (paid-launch gate row 13).

No network, no real key: `stripe` is a stub module and every key below is a
fake placeholder.
"""

from __future__ import annotations

import importlib.util
import re
import sys
import types
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[3]
_SCRIPT = _ROOT / "scripts" / "check_plan_prices.py"
_spec = importlib.util.spec_from_file_location("check_plan_prices", _SCRIPT)
cpp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cpp)

FAKE_LIVE_KEY = "rk_live_" + "placeholder"


def good(amount, **over):
    p = {
        "id": "price_x",
        "livemode": True,
        "active": True,
        "currency": "cad",
        "unit_amount": amount,
        "type": "recurring",
        "recurring": {"interval": "month", "interval_count": 1},
        "tax_behavior": "inclusive",
    }
    p.update(over)
    return p


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setenv("STRIPE_SECRET_KEY", FAKE_LIVE_KEY)
    monkeypatch.setenv("STRIPE_PRICE_PRO_MONTHLY", "price_pro")
    monkeypatch.setenv("STRIPE_PRICE_STUDIO_MONTHLY", "price_studio")


@pytest.fixture
def stripe_stub(monkeypatch):
    """Stub `stripe`; records every attribute access on Price so a write fails."""
    state = {
        "prices": {"price_pro": good(499), "price_studio": good(1200)},
        "calls": [],
    }

    def retrieve(pid):
        state["calls"].append(("retrieve", pid))
        if isinstance(state["prices"].get(pid), Exception):
            raise state["prices"][pid]
        return state["prices"][pid]

    def forbidden(*a, **k):  # any write path
        raise AssertionError("check_plan_prices must be read-only")

    fake = types.ModuleType("stripe")
    fake.api_key = None
    fake.Price = types.SimpleNamespace(retrieve=retrieve, create=forbidden, modify=forbidden)
    monkeypatch.setitem(sys.modules, "stripe", fake)
    state["module"] = fake
    return state


def test_all_match_exits_0_and_reads_only(stripe_stub, capsys):
    assert cpp.main([]) == cpp.EXIT_OK
    assert stripe_stub["calls"] == [
        ("retrieve", "price_pro"),
        ("retrieve", "price_studio"),
    ]
    out = capsys.readouterr()
    assert "OK: live Pro and Studio" in out.out
    assert FAKE_LIVE_KEY not in out.out + out.err  # the key is never printed


@pytest.mark.parametrize(
    "plan,field,value,needle",
    [
        ("pro", "unit_amount", 500, "unit_amount 500, expected 499"),
        ("studio", "unit_amount", 1199, "unit_amount 1199, expected 1200"),
        ("pro", "currency", "usd", "currency 'usd'"),
        ("studio", "tax_behavior", "exclusive", "tax_behavior 'exclusive'"),
        ("pro", "tax_behavior", "unspecified", "tax_behavior 'unspecified'"),
        ("studio", "tax_behavior", None, "tax_behavior None"),
        ("pro", "livemode", False, "not a live-mode price"),
        ("studio", "active", False, "not active"),
        ("pro", "type", "one_time", "type 'one_time'"),
        (
            "studio",
            "recurring",
            {"interval": "year", "interval_count": 1},
            "interval 'year'",
        ),
        (
            "pro",
            "recurring",
            {"interval": "month", "interval_count": 3},
            "interval_count 3",
        ),
        ("studio", "recurring", None, "interval None"),
    ],
)
def test_each_mismatch_exits_1(stripe_stub, capsys, plan, field, value, needle):
    pid = f"price_{plan}"
    stripe_stub["prices"][pid][field] = value
    assert cpp.main([]) == cpp.EXIT_DRIFT
    out = capsys.readouterr().out
    assert needle in out
    assert "MISMATCH" in out


def test_currency_case_insensitive(stripe_stub):
    stripe_stub["prices"]["price_pro"]["currency"] = "CAD"
    assert cpp.main([]) == cpp.EXIT_OK


@pytest.mark.parametrize(
    "name",
    ["STRIPE_SECRET_KEY", "STRIPE_PRICE_PRO_MONTHLY", "STRIPE_PRICE_STUDIO_MONTHLY"],
)
@pytest.mark.parametrize("value", [None, "", "  "])
def test_missing_or_empty_env_not_checked(stripe_stub, monkeypatch, capsys, name, value):
    if value is None:
        monkeypatch.delenv(name)
    else:
        monkeypatch.setenv(name, value)
    assert cpp.main([]) == cpp.EXIT_NOT_CHECKED
    assert name in capsys.readouterr().err
    assert stripe_stub["calls"] == []


@pytest.mark.parametrize("key", ["sk_test_x", "rk_test_x", "pk_live_x", "whatever"])
def test_non_live_key_not_checked(stripe_stub, monkeypatch, key):
    monkeypatch.setenv("STRIPE_SECRET_KEY", key)
    assert cpp.main([]) == cpp.EXIT_NOT_CHECKED
    assert stripe_stub["calls"] == []


@pytest.mark.parametrize("value", ["true", "1", "yes"])
@pytest.mark.parametrize("var", ["CI", "GITHUB_ACTIONS"])
def test_refuses_in_ci(stripe_stub, monkeypatch, capsys, var, value):
    monkeypatch.setenv(var, value)
    assert cpp.main([]) == cpp.EXIT_IN_CI
    assert "REFUSED" in capsys.readouterr().err
    assert stripe_stub["calls"] == []


def test_lookup_error_exits_2(stripe_stub, capsys):
    stripe_stub["prices"]["price_studio"] = RuntimeError("No such price")
    assert cpp.main([]) == cpp.EXIT_BROKEN
    assert "LOOKUP ERROR: RuntimeError: No such price" in capsys.readouterr().err


@pytest.mark.parametrize("field", ["livemode", "active"])
@pytest.mark.parametrize("plan", ["pro", "studio"])
def test_missing_livemode_or_active_exits_1(stripe_stub, capsys, plan, field):
    """A price object without the field is not a pass (`is not True`)."""
    del stripe_stub["prices"][f"price_{plan}"][field]
    assert cpp.main([]) == cpp.EXIT_DRIFT
    assert "MISMATCH" in capsys.readouterr().out


@pytest.mark.parametrize("argv", [["--source", "db"], ["x"], ["--help"]])
def test_any_argument_is_refused_without_a_stripe_call(stripe_stub, capsys, argv):
    assert cpp.main(argv) == cpp.EXIT_BROKEN
    assert "usage:" in capsys.readouterr().err
    assert stripe_stub["calls"] == []


def _path_ok(stub, mp):
    return None


def _path_drift(stub, mp):
    stub["prices"]["price_pro"]["unit_amount"] = 500


def _path_lookup_error(stub, mp):
    # The exception echoes the key, as an auth error can.
    stub["prices"]["price_studio"] = RuntimeError(f"Invalid API Key provided: {FAKE_LIVE_KEY}")


def _path_lookup_error_other_live_key(stub, mp):
    # sk_live_ and rk_live_ both redacted, every token (not just the first),
    # including one glued to a preceding word character (no \b in the regex).
    stub["prices"]["price_pro"] = RuntimeError(
        "keys sk_live_"
        + "OtherKey123 and rk_live_"
        + "Other_Key456 rejected; id_rk_live_"
        + "OtherKey789 xsk_live_"
        + "OtherKey000"
    )


def _path_not_checked_missing(stub, mp):
    mp.delenv("STRIPE_PRICE_STUDIO_MONTHLY")


def _path_not_checked_test_key(stub, mp):
    mp.setenv("STRIPE_SECRET_KEY", "sk_test_" + "placeholder")


def _path_in_ci(stub, mp):
    mp.setenv("CI", "true")


def _path_argv(stub, mp):
    return ["--source", "db"]


@pytest.mark.parametrize(
    "setup,code",
    [
        (_path_ok, 0),
        (_path_drift, 1),
        (_path_lookup_error, 2),
        (_path_lookup_error_other_live_key, 2),
        (_path_not_checked_missing, 3),
        (_path_not_checked_test_key, 3),
        (_path_in_ci, 4),
        (_path_argv, 2),
    ],
)
def test_the_key_is_never_printed(stripe_stub, monkeypatch, capsys, setup, code):
    argv = setup(stripe_stub, monkeypatch) or []
    key = cpp.os.environ.get("STRIPE_SECRET_KEY", "")
    assert cpp.main(argv) == code
    out = capsys.readouterr()
    text = out.out + out.err
    assert text  # every path says something
    assert FAKE_LIVE_KEY not in text
    if key:
        assert key not in text
    assert not re.search(r"[sr]k_live_[A-Za-z0-9]", text)  # no live key at all


def test_no_part_of_another_live_key_is_printed(stripe_stub, monkeypatch, capsys):
    _path_lookup_error_other_live_key(stripe_stub, monkeypatch)
    assert cpp.main([]) == 2
    err = capsys.readouterr().err
    assert err.strip().endswith(
        "RuntimeError: keys [redacted] and [redacted] rejected; id_[redacted] x[redacted]"
    )
    # No tail of any OtherKey body survives (a length-capped match leaves one).
    for tail in ("123", "456", "789", "000"):
        assert tail not in err


def test_sets_api_key_from_env(stripe_stub):
    cpp.main([])
    assert stripe_stub["module"].api_key == FAKE_LIVE_KEY


def test_expected_amounts_match_plans_migration():
    """EXPECTED_CENTS must equal the latest public.plans seed (migration 034)."""
    sql = (_ROOT / "apps/worker/migrations/034_v3_pricing_model_truth.sql").read_text()
    seed = sql[sql.index("INSERT INTO public.plans") :]
    seed = seed[: seed.index("ON CONFLICT")]
    rows = dict(
        (code, int(cents))
        for code, cents in re.findall(r"\(\s*'(\w+)'\s*,\s*'[^']*'\s*,\s*(\d+)", seed)
    )
    assert {p: rows[p] for p in cpp.PLANS} == cpp.EXPECTED_CENTS


def test_ci_never_runs_it():
    """Row 13: the live check must not be wired into any workflow."""
    for wf in (_ROOT / ".github" / "workflows").glob("*.y*ml"):
        text = wf.read_text()
        assert "check_plan_prices" not in text, wf
        assert "check-plan-prices" not in text, wf


def test_make_target_exists():
    mk = (_ROOT / "Makefile").read_text()
    assert re.search(r"^check-plan-prices:\n\tpython3 scripts/check_plan_prices\.py$", mk, re.M)
