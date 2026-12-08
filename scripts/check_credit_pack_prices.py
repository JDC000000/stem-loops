#!/usr/bin/env python3
"""
Audit M5 CI gate: reconcile credit pack prices with Stripe.

`credit_packs.price_cad_cents` is display-only; the checkout route charges the
Stripe price_id from STRIPE_PRICE_CREDITS_{20,60,180}. If the two drift, the
pricing page advertises one amount and Stripe bills another. This script
compares, per pack, the expected CAD cents against Stripe `price.unit_amount`
(and currency, which must be cad), and checks `price.tax_behavior` is
"inclusive" (Jon's launch decision D3: prices are tax-inclusive; #846 item 2).

tax_behavior is WARN-ONLY by default (#878: Jon deferred Stripe tax until 10
paying customers). A missing or other value prints one WARNING line per pack
and does NOT change the exit code. REQUIRE_TAX_INCLUSIVE=1 (exactly "1")
makes it drift (exit 1) again, the fail-closed way scripts/check_plan_prices.py
treats Pro and Studio. Amount, currency, a missing price and every lookup
error stay fail-closed in both modes.

Every message that can carry text from Stripe, the DB or an exception goes
through _redact(), which strips the secret key, and any Stripe secret or
restricted key, live or test, any case, first.

Expected-price source (--source):
  migration (default)  parse the seed INSERT in migration 020. This is the
                       source of truth for a fresh deploy and needs no DB.
  db                   SELECT pack_code, price_cad_cents FROM credit_packs
                       using DATABASE_URL (staging/prod drift check).
  auto                 THREE states, not two:
                         DATABASE_URL set         -> read the live table. Set
                           but unusable for ANY reason (unreachable, auth,
                           permission denied, driver missing, credit_packs
                           absent) is exit 2, never a silent fall back to the
                           seed: "could not read the DB" must not be reported
                           as "checked".
                         DATABASE_URL SET BUT EMPTY -> exit 2. A secret was
                           wired and did not expand. Substituting the seed here
                           would let a renamed or rotated secret degrade this
                           job to seed-vs-Stripe silently and permanently.
                         DATABASE_URL unset       -> the seed, honestly.

Env: STRIPE_SECRET_KEY, STRIPE_PRICE_CREDITS_20, STRIPE_PRICE_CREDITS_60,
     STRIPE_PRICE_CREDITS_180 (and DATABASE_URL for db/auto).

Usage: python scripts/check_credit_pack_prices.py [--source migration|db|auto]

Exit codes (each means exactly one thing):
  0  CHECKED, no drift: every pack matched Stripe. The ONLY success.
  1  CHECKED, drift found: a pack's amount or currency differs from Stripe,
     or (only with REQUIRE_TAX_INCLUSIVE=1) its tax_behavior is not
     "inclusive" (D3). In the default mode a non-inclusive pack is a WARNING
     and can still exit 0.
  2  broken: seed missing/unparseable, the Stripe/DB lookup itself failed, or
     DATABASE_URL is set but empty (a wired secret that did not expand).
  3  NOT CHECKED: STRIPE_SECRET_KEY or a STRIPE_PRICE_CREDITS_* var is unset
     or empty, so no comparison was attempted. This is a configuration state,
     never success. The script has no flag that turns it into 0; if a caller
     chooses to tolerate it, that policy lives in the caller (see the
     RECON_ALLOW_UNCONFIGURED switch in .github/workflows/ci.yml).

Default is `--source auto` so CI catches live-DB drift (the actual M5
scenario) when DATABASE_URL is wired, and uses the migration seed only when
DATABASE_URL is entirely UNSET.

"Unset" and "empty" are different facts here, and review round 2 found that
distinction load-bearing: `ci.yml` used to map DATABASE_URL to a secret
unconditionally, GitHub expands a missing secret to "", and so the empty state
was the ONLY way CI ever reached the seed. The mapping is now absent from
ci.yml until the secret exists; see the comment block there.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

PACKS = ("credits_20", "credits_60", "credits_180")
PRICE_ENV = {
    "credits_20": "STRIPE_PRICE_CREDITS_20",
    "credits_60": "STRIPE_PRICE_CREDITS_60",
    "credits_180": "STRIPE_PRICE_CREDITS_180",
}
MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "apps/worker/migrations/020_v3_credit_packs_table.sql"
)
EXPECTED_CURRENCY = "cad"
EXPECTED_TAX_BEHAVIOR = "inclusive"

EXIT_OK = 0
EXIT_DRIFT = 1
EXIT_BROKEN = 2
EXIT_NOT_CHECKED = 3

_SEED_ROW_RE = re.compile(
    r"\(\s*'(credits_\d+)'\s*,\s*\d+\s*,\s*(\d+)\s*,\s*'[^']*'\s*\)"
)


class ConfigError(Exception):
    pass


def _get(obj, key):
    """Field from a StripeObject or a plain dict; None when absent."""
    try:
        return obj[key]
    except (KeyError, TypeError, IndexError):
        return None


def _redact(text: str) -> str:
    """Strip the key, and any Stripe key, from text we are about to print: an
    exception message may echo it back, and this output gets pasted.

    The env key goes first (stripped: a secret pasted with a trailing newline
    must still match). Then every sk_/rk_ live/test key, in any case and glued
    to any prefix, including a bare "sk_live_" with no body (PR #857 R1,
    sonnet). A broader rule than scripts/check_plan_prices.py, on purpose."""
    key = (os.environ.get("STRIPE_SECRET_KEY") or "").strip()
    if key:
        text = text.replace(key, "[redacted]")
    return _KEY_RE.sub("[redacted]", text)


_KEY_RE = re.compile(r"(?i)[sr]k_(?:live|test)_\w*")


def problems(expected_cents: int, amount, cur) -> list[str]:
    """Every fail-closed way one pack's Stripe price differs from what it must
    be (amount, currency). Empty == OK. Tax is tax_problem(), below."""
    out: list[str] = []
    if amount != expected_cents:
        out.append(f"unit_amount {amount!r}, expected {expected_cents}")
    if cur != EXPECTED_CURRENCY:
        out.append(f"currency {cur!r}, expected {EXPECTED_CURRENCY!r}")
    return out


def tax_problem(tax) -> str | None:
    """The tax_behavior finding for one pack, or None when it is "inclusive".
    Exact match: absent (None), "", "Inclusive", "exclusive" all count."""
    if tax != EXPECTED_TAX_BEHAVIOR:
        return f"tax_behavior {tax!r}, expected {EXPECTED_TAX_BEHAVIOR!r} (D3)"
    return None


def tax_inclusive_required() -> bool:
    """#878: Stripe tax is deferred until 10 paying customers, so a
    non-inclusive credit pack only WARNS unless REQUIRE_TAX_INCLUSIVE is
    exactly "1" (surrounding whitespace ignored). Default off, so the
    ci-stripe recon on v3/main stays green while the prices are not yet
    inclusive. Flip it on (or make it the default) when #878 lands."""
    return (os.environ.get("REQUIRE_TAX_INCLUSIVE") or "").strip() == "1"


def prices_from_migration(path: Path = MIGRATION) -> dict[str, int]:
    try:
        sql = path.read_text()
    except OSError as exc:
        raise ConfigError(f"cannot read migration seed {path}: {exc}") from exc
    idx = sql.find("INSERT INTO public.credit_packs")
    if idx < 0:
        raise ConfigError(f"no credit_packs seed INSERT found in {path}")
    end = sql.find(";", idx)
    return {m.group(1): int(m.group(2)) for m in _SEED_ROW_RE.finditer(sql[idx:end])}


def prices_from_db(database_url: str) -> dict[str, int]:
    import psycopg

    with psycopg.connect(database_url, connect_timeout=10) as conn:
        rows = conn.execute(
            "SELECT pack_code, price_cad_cents FROM public.credit_packs"
        ).fetchall()
    return {code: int(cents) for code, cents in rows}


def load_expected(source: str) -> tuple[dict[str, int], str]:
    if source == "migration":
        return prices_from_migration(MIGRATION), "migration 020 seed"
    url = os.environ.get("DATABASE_URL")
    if source == "db":
        if not url:
            raise ConfigError("--source db requires DATABASE_URL")
        return prices_from_db(url), "credit_packs table"
    # auto. Three states, not two -- review round 2 found the middle one was
    # both unpinned and the ONLY state CI ever actually reaches.
    #
    #   DATABASE_URL set            -> read the live table. Any failure
    #                                  propagates to main() -> exit 2. No
    #                                  try/except here on purpose: a forgiving
    #                                  branch under a broad except turns
    #                                  "could not reach the DB" into a green.
    #   DATABASE_URL SET BUT EMPTY  -> refuse. Someone wired a secret and the
    #                                  secret did not arrive. Substituting the
    #                                  seed here would mean that a renamed,
    #                                  rotated, environment-scoped or deleted
    #                                  DATABASE_URL_CREDIT_PACKS_RO silently
    #                                  degrades this job to seed-vs-Stripe --
    #                                  green, forever, with one stdout line as
    #                                  the only trace. The M5 scenario this job
    #                                  exists for would then go unchecked.
    #   DATABASE_URL unset          -> the seed is the intended source. This is
    #                                  a real comparison, not a consolation:
    #                                  seed vs Stripe is what `--source
    #                                  migration` does and what the Makefile
    #                                  target runs.
    #
    # Nine lines below, this same file already treats an empty STRIPE_SECRET_KEY
    # as "not configured". Same GitHub mechanism; it would be incoherent to
    # reach the opposite conclusion here. The sibling drift gate draws the same
    # line for the same reason.
    if url is not None and not url.strip():
        raise ConfigError(
            "DATABASE_URL is set but empty: DATABASE_URL_CREDIT_PACKS_RO did "
            "not expand. Refusing to substitute the migration seed -- that "
            "would compare the seed while reporting on the live table. If this "
            "job should use the seed, stop setting DATABASE_URL at all."
        )
    if url:
        return prices_from_db(url), "credit_packs table"
    return prices_from_migration(MIGRATION), "migration 020 seed"


def fetch_stripe(
    price_ids: dict[str, str],
) -> dict[str, tuple[int | None, str | None, str | None]]:
    """(unit_amount, currency lower-cased, tax_behavior) per pack. An absent
    tax_behavior is None, which problems() reports as drift."""
    import stripe

    stripe.api_key = os.environ["STRIPE_SECRET_KEY"]
    out = {}
    for pack, pid in price_ids.items():
        price = stripe.Price.retrieve(pid)
        cur = price["currency"]
        out[pack] = (
            price["unit_amount"],
            cur.lower() if cur else None,
            _get(price, "tax_behavior"),
        )
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Reconcile credit_packs with Stripe prices"
    )
    # Default `--source auto` covers the actual M5 scenario (live DB edits
    # drifting from Stripe) when DATABASE_URL is present, and uses the
    # migration seed only when DATABASE_URL is entirely UNSET -- set-but-empty
    # is exit 2, see load_expected(). Round-1 review flagged that
    # `--source migration` alone misses the live-edit drift case.
    ap.add_argument("--source", choices=("migration", "db", "auto"), default="auto")
    args = ap.parse_args(argv)

    # Unset and empty are the same thing: GitHub Actions expands a secret that
    # does not exist to "". No comparison is attempted in this state, so it must
    # never share an exit code with "compared and found no drift".
    missing_secrets = [
        v for v in ("STRIPE_SECRET_KEY", *PRICE_ENV.values()) if not os.environ.get(v)
    ]
    if missing_secrets:
        print(
            "NOT CHECKED: " + ", ".join(missing_secrets) + " not set, so NO "
            "credit pack price was compared with Stripe. This is not a pass. "
            "Add the repo secrets (see PR #56 body) and re-run.",
            file=sys.stderr,
        )
        return EXIT_NOT_CHECKED

    try:
        expected, label = load_expected(args.source)
        absent = [p for p in PACKS if p not in expected]
        if absent:
            raise ConfigError(f"packs missing from {label}: {', '.join(absent)}")
        price_ids = {p: os.environ[PRICE_ENV[p]] for p in PACKS}
        actual = fetch_stripe(price_ids)
    except ConfigError as exc:
        print(f"CONFIG ERROR: {_redact(str(exc))}", file=sys.stderr)
        return EXIT_BROKEN
    except Exception as exc:  # noqa: BLE001 - fail CLOSED: Stripe/DB/driver errors are 2
        print(
            f"LOOKUP ERROR: {type(exc).__name__}: {_redact(str(exc))}",
            file=sys.stderr,
        )
        return EXIT_BROKEN

    print(f"Expected source: {label}")
    header = (
        f"{'pack':<12} {'price_id':<32} {'expected':>9} {'stripe':>9} cur  "
        f"tax        status"
    )
    print(header)
    print("-" * len(header))
    require_tax = tax_inclusive_required()
    bad = 0
    warned: list[str] = []
    for p in PACKS:
        amount, cur, tax = actual[p]
        found = problems(expected[p], amount, cur)
        tax_why = tax_problem(tax)
        if tax_why and require_tax:
            found.append(tax_why)
        elif tax_why:
            warned.append(f"WARNING: {p} {tax_why}; warn-only until #878")
        bad += bool(found)
        status = "MISMATCH" if found else ("WARN" if tax_why else "OK")
        print(
            _redact(
                f"{p:<12} {price_ids[p]:<32} {expected[p]:>9} {str(amount):>9} "
                f"{cur or '?':<4} {tax or '?':<10} {status}"
            )
        )
        for why in found:
            print(_redact(f"        - {why}"))
    for line in warned:
        print(_redact(line))
    if bad:
        print(
            f"\nFAIL: {bad} pack(s) differ from what /pricing and D3 require. "
            "Fix the DB value or the Stripe price_id so customers are billed "
            "what /pricing shows; a wrong tax behaviour needs a new Stripe "
            "Price (tax_behavior inclusive).",
            file=sys.stderr,
        )
        return EXIT_DRIFT
    if warned:
        print(
            f"\nOK: all credit pack amounts and currencies match Stripe; "
            f"{len(warned)} pack(s) not tax-inclusive (warn-only, #878; set "
            "REQUIRE_TAX_INCLUSIVE=1 to fail on this)."
        )
        return EXIT_OK
    print("\nOK: all credit pack prices match Stripe (CAD, tax-inclusive).")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
