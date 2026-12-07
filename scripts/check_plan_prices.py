#!/usr/bin/env python3
"""
Paid-launch gate row 13: one-time MANUAL check of the live Pro and Studio
Stripe prices. Jon runs it on his own machine, once, after Part A creates the
live prices and before the flip; he pastes the output into the gate.

READ-ONLY. The only Stripe call is `stripe.Price.retrieve` (one per plan). It
never creates, updates or archives anything, and never prints the key.

NOT FOR CI. It refuses to run when CI or GITHUB_ACTIONS is set (exit 4), so
a live key can never be wired into a workflow for it. ci.yml must not call
it; apps/worker/tests/test_check_plan_prices.py pins both.

What it checks, per plan (Pro = STRIPE_PRICE_PRO_MONTHLY, Studio =
STRIPE_PRICE_STUDIO_MONTHLY):
  - the price is a LIVE-mode object (livemode true) and active
  - currency cad, unit_amount == EXPECTED_CENTS (Pro 499, Studio 1200; the
    same values as public.plans.price_cad_cents in migration 034 and gate
    Part A step 2; a test keeps them in sync with the migration)
  - recurring, interval month, interval_count 1
  - tax_behavior == "inclusive" (Jon's D3: prices are tax-inclusive)
It also refuses a test-mode key (sk_test_ / rk_test_): that would check the
sandbox and report on live.

How Jon runs it (from the repo root, live restricted key with Prices: Read):
  pip install 'stripe==17.1.0'
  STRIPE_SECRET_KEY=rk_live_... \\
  STRIPE_PRICE_PRO_MONTHLY=price_... STRIPE_PRICE_STUDIO_MONTHLY=price_... \\
  make check-plan-prices
Prefix the command with a space (or load the vars from the password manager)
so the key does not land in shell history.

Exit codes (each means exactly one thing):
  0  CHECKED, every check passed. The ONLY success.
  1  CHECKED, at least one price differs from what is expected.
  2  broken: the Stripe lookup itself failed (bad id, permission, network).
  3  NOT CHECKED: the key or a price env var is unset/empty, or the key is
     not a live key. Never success.
  4  refused: running under CI.
"""

from __future__ import annotations

import os
import re
import sys

PLANS = ("pro", "studio")
PRICE_ENV = {"pro": "STRIPE_PRICE_PRO_MONTHLY", "studio": "STRIPE_PRICE_STUDIO_MONTHLY"}
EXPECTED_CENTS = {"pro": 499, "studio": 1200}
EXPECTED_CURRENCY = "cad"
EXPECTED_INTERVAL = "month"
EXPECTED_TAX_BEHAVIOR = "inclusive"

EXIT_OK = 0
EXIT_DRIFT = 1
EXIT_BROKEN = 2
EXIT_NOT_CHECKED = 3
EXIT_IN_CI = 4

_LIVE_PREFIXES = ("sk_live_", "rk_live_")


def _get(obj, key):
    """Field from a StripeObject or a plain dict; None when absent."""
    try:
        return obj[key]
    except (KeyError, TypeError, IndexError):
        return None


def _redact(text: str) -> str:
    """Strip the key (and any live key) from text we are about to print: an
    exception message may echo it back, and this output gets pasted."""
    key = (os.environ.get("STRIPE_SECRET_KEY") or "").strip()
    if key:
        text = text.replace(key, "[redacted]")
    return re.sub(r"\b[sr]k_live_[A-Za-z0-9_]+", "[redacted]", text)


def problems(plan: str, price) -> list[str]:
    """Every way `price` differs from what `plan` must be. Empty == OK."""
    out: list[str] = []
    if _get(price, "livemode") is not True:
        out.append("not a live-mode price")
    if _get(price, "active") is not True:
        out.append("price is not active")
    cur = _get(price, "currency")
    if (cur or "").lower() != EXPECTED_CURRENCY:
        out.append(f"currency {cur!r}, expected {EXPECTED_CURRENCY!r}")
    amount = _get(price, "unit_amount")
    if amount != EXPECTED_CENTS[plan]:
        out.append(f"unit_amount {amount!r}, expected {EXPECTED_CENTS[plan]}")
    if _get(price, "type") != "recurring":
        out.append(f"type {_get(price, 'type')!r}, expected 'recurring'")
    rec = _get(price, "recurring")
    if _get(rec, "interval") != EXPECTED_INTERVAL:
        out.append(
            f"interval {_get(rec, 'interval')!r}, expected {EXPECTED_INTERVAL!r}"
        )
    if _get(rec, "interval_count") != 1:
        out.append(f"interval_count {_get(rec, 'interval_count')!r}, expected 1")
    tax = _get(price, "tax_behavior")
    if tax != EXPECTED_TAX_BEHAVIOR:
        out.append(f"tax_behavior {tax!r}, expected {EXPECTED_TAX_BEHAVIOR!r} (D3)")
    return out


def fetch(price_ids: dict[str, str]) -> dict:
    import stripe

    stripe.api_key = os.environ["STRIPE_SECRET_KEY"].strip()
    return {plan: stripe.Price.retrieve(pid) for plan, pid in price_ids.items()}


def main(argv: list[str] | None = None) -> int:
    if argv:
        print(
            f"usage: {sys.argv[0]} (no arguments; configured by env)", file=sys.stderr
        )
        return EXIT_BROKEN
    if os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS"):
        print(
            "REFUSED: this is a one-time manual check with a LIVE key; it does "
            "not run in CI. Run it on your own machine (see the docstring).",
            file=sys.stderr,
        )
        return EXIT_IN_CI

    names = ("STRIPE_SECRET_KEY", *PRICE_ENV.values())
    missing = [n for n in names if not (os.environ.get(n) or "").strip()]
    if missing:
        print(
            "NOT CHECKED: " + ", ".join(missing) + " not set or empty, so NO "
            "price was compared. This is not a pass.",
            file=sys.stderr,
        )
        return EXIT_NOT_CHECKED
    if not os.environ["STRIPE_SECRET_KEY"].strip().startswith(_LIVE_PREFIXES):
        print(
            "NOT CHECKED: STRIPE_SECRET_KEY is not a live key (sk_live_ / "
            "rk_live_). This check is about the LIVE prices; a test key would "
            "check the sandbox. This is not a pass.",
            file=sys.stderr,
        )
        return EXIT_NOT_CHECKED

    price_ids = {p: os.environ[PRICE_ENV[p]].strip() for p in PLANS}
    try:
        prices = fetch(price_ids)
    except Exception as exc:  # noqa: BLE001 - fail CLOSED: any lookup error is 2
        print(
            f"LOOKUP ERROR: {type(exc).__name__}: {_redact(str(exc))}", file=sys.stderr
        )
        return EXIT_BROKEN

    header = f"{'plan':<7} {'price_id':<32} {'expected':>8} {'stripe':>8} cur  interval tax        status"
    print(header)
    print("-" * len(header))
    bad = 0
    for p in PLANS:
        price = prices[p]
        found = problems(p, price)
        bad += bool(found)
        rec = _get(price, "recurring")
        print(
            f"{p:<7} {price_ids[p]:<32} {EXPECTED_CENTS[p]:>8} "
            f"{_get(price, 'unit_amount')!s:>8} {_get(price, 'currency') or '?':<4} "
            f"{_get(rec, 'interval') or '?':<8} {_get(price, 'tax_behavior') or '?':<10} "
            f"{'OK' if not found else 'MISMATCH'}"
        )
        for why in found:
            print(f"        - {why}")
    if bad:
        print(
            f"\nFAIL: {bad} plan price(s) differ. Fix the live Price in Stripe "
            "(a new Price if the amount or tax behaviour is wrong) and re-run.",
            file=sys.stderr,
        )
        return EXIT_DRIFT
    print("\nOK: live Pro and Studio prices match (CAD, monthly, tax-inclusive).")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
