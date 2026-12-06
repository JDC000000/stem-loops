"""Path filter for ci.yml (rule R6, Jon: 26B's #414 note 7459493685).

The `changes` job of .github/workflows/ci.yml runs this file and nothing else. It writes two outputs to
$GITHUB_OUTPUT, `web` and `worker`, each the string `true` or `false`. A job gated on it runs its real
steps when the output is anything but the exact string `false` (so a failed, empty or missing output runs
everything) and otherwise runs ONE no-op step that reports success under the same check-run name.

Fail closed. Everything runs (`web=true`, `worker=true`) unless ALL of these hold:
  * EVENT_NAME is exactly `pull_request`. push (v3/main, main), merge_group and any other or unknown event
    run everything: the merge queue is the last line of defence and judges the real merged tree;
  * HEAD is a two-parent commit (the pull_request checkout is GitHub's test merge, so HEAD^1 is the base);
  * `git diff -z --no-renames --ignore-submodules=none --name-only HEAD^1 HEAD` exits 0 (submodule pointer
    changes are listed even when .gitmodules says `ignore = all`) and lists at least one path.
Then each changed path is classified (first match wins, `--no-renames` lists both sides of a move):
  * NONE_PREFIXES (docs only)            -> neither suite;
  * BOTH_PREFIXES                        -> BOTH. The worker and training trees (the journey stack starts the
    REAL worker, loads its prelude and runs worker.migrate; the worker tests load apps/training), and every
    web path the PG 17 worker tests read or execute (apps/web/src/app/api/, src/lib/, src/chord/, test/) or
    that holds SQL served by the production (PG 17) database (account and pricing pages). Checked before WEB;
  * WEB_PREFIXES (the rest of apps/web/ and the journey gate)  -> browser journeys only;
  * anything else, including every root file (package.json, pnpm-lock.yaml, ...), .github/, scripts/,
    supabase/, fixtures/, packages/types/ and any path not listed -> BOTH.
So a worker-only decision no longer exists: the PG 17 job is skipped only for web-UI-only and docs-only
changes, the journeys only for docs-only changes.
Any exception anywhere also yields everything.

Stdlib only. Run as `python3 -I scripts/ci_changes.py` (the workflow does). Pinned by
scripts/test_ci_path_filter.py.
"""

from __future__ import annotations

import os
import subprocess
import sys

NONE_PREFIXES: tuple[str, ...] = ("docs/", "claude/")
BOTH_PREFIXES: tuple[str, ...] = (
    "apps/worker/",
    "apps/training/",
    "apps/web/src/app/api/",
    "apps/web/src/lib/",
    "apps/web/src/chord/",
    "apps/web/test/",
    "apps/web/src/app/account/page.tsx",
    "apps/web/src/app/pricing/page.tsx",
)
WEB_PREFIXES: tuple[str, ...] = ("apps/web/", "packages/web-browser-gate/")

ALL = {"web": True, "worker": True}


def classify(path: str) -> set[str]:
    """Suites a single changed path can affect. Unknown paths affect both."""
    if not path or path.startswith("/") or ".." in path.split("/"):
        return {"web", "worker"}
    if path.startswith(NONE_PREFIXES):
        return set()
    if path.startswith(BOTH_PREFIXES):
        return {"web", "worker"}
    if path.startswith(WEB_PREFIXES):
        return {"web"}
    return {"web", "worker"}


def decide(event_name: str | None, changed: list[str] | None) -> dict[str, bool]:
    """{'web': bool, 'worker': bool}. `changed` is None when the diff could not be computed."""
    if event_name != "pull_request":
        return dict(ALL)
    if not changed:
        return dict(ALL)
    hit: set[str] = set()
    for p in changed:
        hit |= classify(p)
    return {"web": "web" in hit, "worker": "worker" in hit}


def changed_files(cwd: str | None = None) -> list[str] | None:
    """Paths changed by the PR merge commit at HEAD, or None (fail closed) on any doubt."""
    try:
        parents = subprocess.run(
            ["git", "rev-list", "--parents", "-n", "1", "HEAD"], cwd=cwd, capture_output=True, check=False
        )
        if parents.returncode != 0 or len(parents.stdout.split()) != 3:
            return None
        diff = subprocess.run(
            ["git", "diff", "-z", "--no-renames", "--ignore-submodules=none", "--name-only", "HEAD^1", "HEAD"],
            cwd=cwd,
            capture_output=True,
            check=False,
        )
        if diff.returncode != 0:
            return None
        files = [p.decode("utf-8", "surrogateescape") for p in diff.stdout.split(b"\0") if p]
        return files or None
    except Exception:  # noqa: BLE001 -- any doubt runs everything
        return None


def main(env: dict[str, str] | None = None, cwd: str | None = None) -> int:
    env = os.environ if env is None else env
    event_name = env.get("EVENT_NAME")
    try:
        changed = changed_files(cwd) if event_name == "pull_request" else None
        out = decide(event_name, changed)
    except Exception as exc:  # noqa: BLE001
        print(f"path filter error ({exc!r}): running everything")
        changed, out = None, dict(ALL)
    if changed is None:
        print(f"event={event_name!r}: no filtered diff, running everything")
    else:
        print(f"event={event_name!r}: {len(changed)} changed path(s)")
        for p in changed:
            print(f"  {sorted(classify(p)) or ['-']} {p}")
    lines = "".join(f"{k}={'true' if out[k] else 'false'}\n" for k in ("web", "worker"))
    print(lines, end="")
    target = env.get("GITHUB_OUTPUT")
    if not target:
        print("::error::GITHUB_OUTPUT is not set")
        return 1
    with open(target, "a", encoding="utf-8") as f:
        f.write(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main())
