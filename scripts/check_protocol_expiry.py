#!/usr/bin/env python3
"""Alert before scripts/session-merge.sh's merge protocol expires (AGENTIC-ADOPTION-PLAN rank 6, session 27A).

session-merge.sh refuses every orchestrator merge (exit 3) from PROTOCOL_VALID_TO on, until its CONFIG section is renewed by PR.
Nothing told anyone that the date was near unless a live session happened to read it. This check runs in CI (daily schedule,
workflow_dispatch, pull_request: .github/workflows/protocol-expiry.yml) and needs no session:

  remaining >= 7 days            OK, exit 0
  2 days <= remaining < 7 days   ::warning::, exit 0
  remaining < 2 days (or past)   ::error::, exit 1
  value missing, repeated or not exactly YYYY-MM-DDTHH:MM:SSZ (UTC, "Z" required)   ::error::, exit 1 (fail closed)
  bad --now / unreadable file    exit 2

The boundaries are exact: exactly 7 days left is OK, exactly 2 days left is a warning.

Usage: check_protocol_expiry.py [--file scripts/session-merge.sh] [--now 2027-01-08T00:00:00Z]
--now (testing) must carry a timezone ("Z" or +HH:MM); a naive time is a usage error, never read as local time.
Stdlib only. Tests: scripts/test_check_protocol_expiry.py.
"""
import argparse
import datetime as dt
import os
import re
import sys

WARN_DAYS = 7
FAIL_DAYS = 2
DEFAULT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "session-merge.sh")
# an assignment bash would execute: optional indentation and export/readonly/declare; comments ("# PROTOCOL_VALID_TO=…") are not
ASSIGN_RE = re.compile(r"^[ \t]*(?:(?:export|readonly|declare(?:[ \t]+-[a-zA-Z]+)*)[ \t]+)?PROTOCOL_VALID_TO=(.*)$")
VALUE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z(?:[ \t]+#.*)?[ \t]*$")


class ExpiryError(Exception):
    """PROTOCOL_VALID_TO missing, repeated or unparseable: the check fails."""


def read_valid_to(text):
    """Return PROTOCOL_VALID_TO from the script text as an aware UTC datetime, or raise ExpiryError."""
    hits = [m.group(1) for m in map(ASSIGN_RE.match, text.splitlines()) if m]
    if not hits:
        raise ExpiryError("PROTOCOL_VALID_TO is missing")
    if len(hits) > 1:
        raise ExpiryError(f"PROTOCOL_VALID_TO is assigned {len(hits)} times (expected exactly one)")
    m = VALUE_RE.match(hits[0])
    if not m:
        raise ExpiryError(f"PROTOCOL_VALID_TO={hits[0]!r} is not YYYY-MM-DDTHH:MM:SSZ (UTC)")
    try:
        return dt.datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=dt.timezone.utc)
    except ValueError as e:
        raise ExpiryError(f"PROTOCOL_VALID_TO={hits[0]!r} is not a valid date ({e})")


def parse_now(s):
    """--now: ISO 8601 with a timezone ("Z" or an offset); returns an aware UTC datetime; ValueError otherwise."""
    t = dt.datetime.fromisoformat(s.strip().replace("Z", "+00:00") if s.strip().endswith("Z") else s.strip())
    if t.tzinfo is None or t.utcoffset() is None:
        raise ValueError(f"--now {s!r} has no timezone")
    return t.astimezone(dt.timezone.utc)


def classify(valid_to, now):
    """('ok'|'warn'|'fail', remaining timedelta)."""
    left = valid_to - now
    if left < dt.timedelta(days=FAIL_DAYS):
        return "fail", left
    if left < dt.timedelta(days=WARN_DAYS):
        return "warn", left
    return "ok", left


def fmt(left):
    secs = int(left.total_seconds())
    sign, secs = ("-", -secs) if secs < 0 else ("", secs)
    return f"{sign}{secs // 86400}d {secs % 86400 // 3600}h {secs % 3600 // 60}m"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--file", default=DEFAULT_FILE)
    ap.add_argument("--now", default=None, help="override the current time (tests); must carry a timezone")
    a = ap.parse_args(argv)
    try:
        now = parse_now(a.now) if a.now is not None else dt.datetime.now(dt.timezone.utc)
    except ValueError as e:
        print(f"usage: {e}", file=sys.stderr)
        return 2
    try:
        with open(a.file, encoding="utf-8") as f:
            text = f.read()
    except OSError as e:
        print(f"::error::cannot read {a.file}: {e}")
        return 2
    try:
        valid_to = read_valid_to(text)
    except ExpiryError as e:
        print(f"::error::{e} in {a.file}; session-merge.sh merges cannot be trusted to work, fix it by PR")
        return 1
    state, left = classify(valid_to, now)
    stamp = valid_to.strftime("%Y-%m-%dT%H:%M:%SZ")
    msg = (f"merge protocol PROTOCOL_VALID_TO={stamp} ({a.file}): {fmt(left)} left at "
           f"{now.strftime('%Y-%m-%dT%H:%M:%SZ')}")
    if state == "fail":
        print(f"::error::{msg} (< {FAIL_DAYS} days; every session-merge.sh merge refuses with exit 3 from {stamp}). "
              "Renew the PROTOCOL CONFIG section of scripts/session-merge.sh by PR (Jon's decision).")
        return 1
    if state == "warn":
        print(f"::warning::{msg} (< {WARN_DAYS} days). Renew the PROTOCOL CONFIG section of scripts/session-merge.sh by PR.")
        return 0
    print(f"OK: {msg}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
