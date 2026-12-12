#!/usr/bin/env python3
"""Deploy skip check: is the worker already running the SHA this run would deploy?

Used by the `deploy-worker` job of .github/workflows/deploy.yml (plan rank 5), INSIDE
the job's concurrency lock, before `flyctl deploy`. The job writes the output of
`flyctl machines list --json` (run in apps/worker, so the app comes from fly.toml) to
a file and passes it here:

  --sha            the SHA this run deploys (the runner's GITHUB_SHA; 40 hex).
  --machines       that file (empty when flyctl failed).
  --github-output  the step's $GITHUB_OUTPUT file; one line `skip=true` or `skip=false`
                   is appended.

How the deployed SHA is known: from this PR on, the deploy step runs
`flyctl deploy ... --image-label "sha-$GITHUB_SHA"`, so the image the Machines run is
tagged `registry.fly.io/<app>:sha-<40 hex>`. Each Machine's tag is read from
`image_ref.tag` and from the part after the last `:` of `config.image`; when both are
present they must agree. Images deployed before this PR carry Fly's default
`deployment-<id>` tag, which names no SHA: the first deploy after merge always deploys.
The tag proves the image only: staged secrets and config changes need `force: true`.

Decision (fail toward DEPLOYING: a wrong "deploy" costs one redundant release, a wrong
"skip" leaves old or stopped code running):
  skip=true  only when ALL of: --sha is exactly 40 lower-case hex; the file parses to a
             machine list with no non-object entry and at least one non-destroyed
             Machine; and EVERY such Machine
               - has state exactly `started` (case-insensitive),
               - has every entry of `checks` (when present) with status `passing`,
               - has image_ref.tag and config.image naming the same tag (when both exist),
               - runs tag exactly `sha-<--sha>` (full-SHA equality; no short SHAs).
             Prints `::notice title=deploy skipped::already deployed <sha>`.
  skip=false in every other case: different SHA (::notice::); anything else, including
             a stopped/failed/created/replacing Machine or one with no state, a
             non-passing check, disagreeing tags, a non-object entry, a tag naming no
             full SHA, a malformed --sha, or an unreadable list (::warning:: naming why).
Exit 0 for every decision; 2 only for a usage error (missing argument).
Stdlib only, no network: tests in scripts/test_deploy_should_skip.py.
"""
from __future__ import annotations

import argparse
import json
import re
import sys

FULL_SHA = re.compile(r"[0-9a-f]{40}")
TAG_SHA = re.compile(r"sha-([0-9a-f]{40})")
GONE_STATES = {"destroyed", "destroying"}


def _ref_tag(machine):
    """image_ref.tag (an empty string counts as present, so it must agree), or None."""
    ref = machine.get("image_ref")
    if isinstance(ref, dict) and isinstance(ref.get("tag"), str):
        return ref["tag"]
    return None


def _config_tag(machine):
    """The tag part of config.image (digest dropped), or None."""
    cfg = machine.get("config")
    image = cfg.get("image") if isinstance(cfg, dict) else None
    if isinstance(image, str) and image:
        image = image.split("@", 1)[0]          # drop a digest
        last = image.rsplit("/", 1)[-1]         # a registry host:port is before the last /
        if ":" in last:
            return last.rsplit(":", 1)[1]
    return None


def sha_matches(deployed, wanted):
    """True only when `deployed` is exactly the 40-hex `wanted` (no short-SHA prefixes)."""
    return deployed == wanted


def _state_ok(machine):
    st = machine.get("state")
    return isinstance(st, str) and st.lower() == "started"


def _checks_problem(machine):
    """None when checks are absent or all passing, else a reason string."""
    if "checks" not in machine or machine["checks"] is None:
        return None
    checks = machine["checks"]
    if not isinstance(checks, list):
        return f"checks is not a list ({type(checks).__name__})"
    for c in checks:
        status = c.get("status") if isinstance(c, dict) else None
        if not (isinstance(status, str) and status.lower() == "passing"):
            name = c.get("name") if isinstance(c, dict) else None
            return f"check {name!r} status {status!r} is not passing"
    return None


def decide(machines_text, sha):
    """Return (skip, level, message); level is 'notice' or 'warning'."""
    wanted = sha if isinstance(sha, str) else ""
    if not FULL_SHA.fullmatch(wanted):
        return False, "warning", f"deploying: --sha {sha!r} is not a 40-hex lower-case SHA"
    if not machines_text or not machines_text.strip():
        return False, "warning", "deploying: no Fly machine list (flyctl failed or printed nothing)"
    try:
        data = json.loads(machines_text)
    except ValueError as e:
        return False, "warning", f"deploying: Fly machine list is not JSON ({e})"
    if isinstance(data, dict):
        data = data.get("Machines", data.get("machines"))
    if not isinstance(data, list):
        return False, "warning", "deploying: Fly machine list has no machines array"
    for m in data:
        if not isinstance(m, dict):
            return False, "warning", f"deploying: Fly machine list has a non-object entry {m!r}"
    live = [m for m in data if str(m.get("state", "")).lower() not in GONE_STATES]
    if not live:
        return False, "warning", "deploying: Fly lists no live Machines"
    shas = []
    for m in live:
        mid = m.get("id")
        if not _state_ok(m):
            return False, "warning", f"deploying: Machine {mid!r} state {m.get('state')!r} is not started"
        problem = _checks_problem(m)
        if problem:
            return False, "warning", f"deploying: Machine {mid!r} {problem}"
        ref_tag, cfg_tag = _ref_tag(m), _config_tag(m)
        if ref_tag is not None and cfg_tag is not None and ref_tag != cfg_tag:
            return False, "warning", (f"deploying: Machine {mid!r} image_ref.tag {ref_tag!r} "
                                      f"!= config.image tag {cfg_tag!r}")
        tag = ref_tag if ref_tag is not None else cfg_tag
        found = TAG_SHA.fullmatch(tag) if isinstance(tag, str) else None
        if not found:
            return False, "warning", f"deploying: Machine {mid!r} image tag {tag!r} names no full SHA"
        shas.append(found.group(1))
    for d in shas:
        if not sha_matches(d, wanted):
            return False, "notice", f"deploying {wanted}: Fly runs {d}"
    return True, "notice", f"already deployed {wanted}"


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--sha", required=True)
    p.add_argument("--machines", required=True)
    p.add_argument("--github-output", required=True)
    a = p.parse_args(argv)
    try:
        with open(a.machines, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError) as e:
        text = ""
        print(f"::warning title=deploy skip check::cannot read {a.machines}: {e}")
    try:
        skip, level, msg = decide(text, a.sha)
    except Exception as e:  # noqa: BLE001 -- any surprise means deploy, never skip
        skip, level, msg = False, "warning", f"deploying: skip check error {type(e).__name__}: {e}"
    title = "deploy skipped" if skip else "deploy skip check"
    print(f"::{level} title={title}::{msg}")
    with open(a.github_output, "a", encoding="utf-8") as f:
        f.write(f"skip={'true' if skip else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
