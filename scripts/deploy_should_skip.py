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
`image_ref.tag`, or else from the part after the last `:` of `config.image`.
Images deployed before this PR carry Fly's default `deployment-<id>` tag, which names
no SHA: the first deploy after merge therefore always deploys.

Decision (fail toward DEPLOYING: a wrong "deploy" costs one redundant release, a wrong
"skip" leaves old code running):
  skip=true  only when the file parses, at least one non-destroyed Machine is listed,
             and EVERY such Machine's tag is `sha-<hex>` naming --sha: equal 40-hex SHA,
             or a 7-39 hex short SHA that is a prefix of --sha. Prints
             `::notice title=deploy skipped::already deployed <sha>`.
  skip=false in every other case: different SHA (::notice::), and missing, empty,
             unparseable, no Machines, a tag naming no SHA, a malformed --sha
             (::warning::).
Exit 0 for every decision; 2 only for a usage error (missing argument).
Stdlib only, no network: tests in scripts/test_deploy_should_skip.py.
"""
from __future__ import annotations

import argparse
import json
import re
import sys

FULL_SHA = re.compile(r"[0-9a-f]{40}")
TAG_SHA = re.compile(r"sha-([0-9a-f]{7,40})")
GONE_STATES = {"destroyed", "destroying"}


def _tag_of(machine):
    """The image tag a Machine runs, or None."""
    ref = machine.get("image_ref")
    if isinstance(ref, dict) and isinstance(ref.get("tag"), str) and ref["tag"]:
        return ref["tag"]
    cfg = machine.get("config")
    image = cfg.get("image") if isinstance(cfg, dict) else None
    if isinstance(image, str) and image:
        image = image.split("@", 1)[0]          # drop a digest
        last = image.rsplit("/", 1)[-1]         # a registry host:port is before the last /
        if ":" in last:
            return last.rsplit(":", 1)[1]
    return None


def sha_matches(deployed, wanted):
    """True when `deployed` (7-40 hex) names `wanted` (40 hex)."""
    if len(deployed) == 40:
        return deployed == wanted
    return 7 <= len(deployed) < 40 and wanted.startswith(deployed)


def decide(machines_text, sha):
    """Return (skip, level, message); level is 'notice' or 'warning'."""
    wanted = (sha or "").strip().lower()
    if not FULL_SHA.fullmatch(wanted):
        return False, "warning", f"deploying: --sha {sha!r} is not a 40-hex SHA"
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
    live = [m for m in data if not (isinstance(m, dict) and str(m.get("state", "")).lower() in GONE_STATES)]
    if not live:
        return False, "warning", "deploying: Fly lists no live Machines"
    shas = []
    for m in live:
        tag = _tag_of(m) if isinstance(m, dict) else None
        found = TAG_SHA.fullmatch(tag.strip().lower()) if isinstance(tag, str) else None
        if not found:
            return False, "warning", f"deploying: deployed image tag {tag!r} names no SHA"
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
