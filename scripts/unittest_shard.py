"""Split one `unittest discover` suite across N processes, losing and repeating nothing (s29a, CI speed).

Used by the "Script unit tests" step of the `python-syntax-and-markers` job in .github/workflows/ci.yml, which ran
`python -I -u -m unittest discover -v -s scripts -p 'test_*.py'` in one process (~12.6 min on CI, ~10 of it
scripts/test_session_merge.py). The step now runs N copies of this script in parallel and checks their logs.

Two modes, both discovering exactly as `python -m unittest discover -s <dir> -p <pattern>` does
(`unittest.TestLoader().discover(<dir>, <pattern>)`, top-level dir = start dir):

  --count -s DIR -p PAT       prints one line `<total> <digest>`: the number of tests that a single
                              `unittest discover` collects, and the sha256 of their sorted ids (one per line).
  --shard I/N -s DIR -p PAT   prints `unittest_shard: shard I/N selected <k> of <total> digest <digest>` on stderr,
                              then runs its share with TextTestRunner(verbosity=2), whose output ends in the usual
                              `Ran <k> tests in ...` line and a bare `OK` when everything passed. Exit 0 only then.

The share: every test of the suite is sorted by its id (ties keep discovery order) and the test at sorted position p
belongs to shard (p mod N) + 1. So the N shares are disjoint and together are the whole suite, every module and
class (scripts/test_session_merge.py included) is spread over all shards, and the split does not depend on the order
in which a process happens to discover files. Every process prints the digest of the WHOLE suite it saw, and the CI
step requires all of them to equal the --count digest: the shards partitioned the same set of tests. Within a shard,
tests keep their discovery order; unittest runs class and module fixtures once per shard that holds their tests.

A module that fails to import becomes unittest's own `_FailedTest`, which lands in one shard and fails it.

Stdlib only, Python 3.11 (the CI job installs nothing). Tests: scripts/test_unittest_shard.py.
"""
from __future__ import annotations

import argparse
import hashlib
import re
import sys
import unittest

SHARD_RE = re.compile(r"([1-9][0-9]*)/([1-9][0-9]*)")


def parse_shard(text: str) -> tuple[int, int]:
    """'I/N' with 1 <= I <= N, else ValueError."""
    m = SHARD_RE.fullmatch(text or "")
    if not m:
        raise ValueError(f"shard must look like I/N with positive integers, got {text!r}")
    i, n = int(m.group(1)), int(m.group(2))
    if i > n:
        raise ValueError(f"shard index {i} is greater than the shard count {n}")
    return i, n


def flatten(suite: unittest.TestSuite) -> list[unittest.TestCase]:
    """Every test case of a (nested) suite, in run order."""
    out: list[unittest.TestCase] = []
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            out.extend(flatten(item))
        else:
            out.append(item)
    return out


def ordered(tests: list[unittest.TestCase]) -> list[unittest.TestCase]:
    """Tests sorted by id; equal ids keep their discovery order (sorted() is stable)."""
    return sorted(tests, key=lambda t: t.id())


def digest(tests: list[unittest.TestCase]) -> str:
    return hashlib.sha256("".join(t.id() + "\n" for t in ordered(tests)).encode("utf-8")).hexdigest()


def select(tests: list[unittest.TestCase], i: int, n: int) -> list[unittest.TestCase]:
    """Shard i of n: the tests at sorted positions p with p % n == i - 1, returned in discovery order."""
    if not 1 <= i <= n:
        raise ValueError(f"shard {i}/{n} out of range")
    mine = {id(t) for p, t in enumerate(ordered(tests)) if p % n == i - 1}
    return [t for t in tests if id(t) in mine]


def discover(start: str, pattern: str) -> list[unittest.TestCase]:
    """What `python -m unittest discover -s start -p pattern` would run, flattened, in its order."""
    return flatten(unittest.TestLoader().discover(start, pattern=pattern))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--count", action="store_true", help="print '<total> <digest>' and exit")
    mode.add_argument("--shard", metavar="I/N", help="run shard I of N")
    ap.add_argument("-s", "--start-directory", required=True)
    ap.add_argument("-p", "--pattern", required=True)
    a = ap.parse_args(argv)
    if a.shard is not None:
        try:
            i, n = parse_shard(a.shard)
        except ValueError as e:
            ap.error(str(e))
    tests = discover(a.start_directory, a.pattern)
    total, dg = len(tests), digest(tests)
    if a.count:
        print(f"{total} {dg}")
        return 0
    mine = select(tests, i, n)
    print(f"unittest_shard: shard {i}/{n} selected {len(mine)} of {total} digest {dg}", file=sys.stderr, flush=True)
    result = unittest.TextTestRunner(stream=sys.stderr, verbosity=2).run(unittest.TestSuite(mine))
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
