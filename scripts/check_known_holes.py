#!/usr/bin/env python3
"""Lint job checks: committed secrets, and known holes in the production dependencies (.github/workflows/ci.yml, job `Lint`).

    secrets [--gitleaks BIN] [--range A..B]
        gitleaks over every file of the working tree and, with --range (the PR's own commits), over each commit of that range. History
        is not scanned. Without --gitleaks the pinned release is downloaded and its SHA-256 checked. Known test values are listed in
        .github/gitleaks.toml (path AND exact value); `gitleaks:allow` comments and a .gitleaksignore file are not accepted.
        Anything found, or a scan that could not run, fails.
    pip --pip-audit BIN REQUIREMENTS
        pip-audit over an exactly pinned requirements file.
    npm
        `pnpm audit --prod` over pnpm-lock.yaml.

pip and npm fail ONLY on a high or critical advisory that has a fixed version and is not in ACCEPTED. Everything else is printed:
    * medium / low, or no fixed version: a notice;
    * the advisory service cannot be reached: a warning, exit 0 (an outage must not stop every merge);
    * any other problem (unreadable output, an unpinned requirement, nothing audited): exit 2, because then nothing was checked.
pip-audit does not report severity. For each advisory with a fixed version the rating is read from osv.dev, else from the GitHub advisory
database (GHSA id first, then CVE id). An advisory with no rating there, or a rating that cannot be read, is a WARNING that says
so: it is never counted as low, and it does not fail the build.

Exit 0 ok (perhaps with warnings), 1 found something, 2 not checked. Stdlib only. Tests: scripts/test_check_known_holes.py.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GITLEAKS_URL = "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz"
GITLEAKS_SHA256 = "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"  # from the release's checksums.txt

# Advisories that do not apply here: id -> why. Reviewed like any gate change; delete an entry once the package is updated.
ACCEPTED = {
    "GHSA-cg8m-r9f2-5wm2": "black: only its bundled GitHub Action with use_pyproject; no workflow here uses that action (2026-12-24)",
}
# Where a rating is read, in this order, without a token: the Lint job must not hold one (scripts/test_ci_merge_group.py).
RATING_URLS = [(r"GHSA(-[0-9a-z]{4}){3}", "https://api.osv.dev/v1/vulns/{}"), (r"GHSA(-[0-9a-z]{4}){3}", "https://api.github.com/advisories/{}"),
               (r"CVE-\d{4}-\d+", "https://api.github.com/advisories?cve_id={}")]
BLOCKING = {"high", "critical"}
NETWORK_RE = re.compile(
    r"requests\.exceptions\.|urllib3\.exceptions\.|ServiceError|Could not connect to PyPI|PyPI is not redirecting"
    r"|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET|socket hang up|network timeout|ERR_PNPM_AUDIT_BAD_RESPONSE")
TOOL_TIMEOUT = 40  # seconds for one audit tool; a slower service counts as unreachable


class NotChecked(Exception):
    """Nothing was checked and it was not an outage: fail."""


class Unreachable(Exception):
    """The advisory service did not answer: warn."""


def say(level: str, text: str) -> None:
    """One line. Text from outside loses its line breaks, so it cannot start a workflow command of its own."""
    text = re.sub(r"\s+", " ", text).strip()[:400]
    print(f"::{level}::{text}" if level in ("error", "warning", "notice") else text, flush=True)


# ---------------------------------------------------------------- secrets
def fetch_gitleaks(into: Path) -> Path:
    for attempt in range(3):
        try:
            with urllib.request.urlopen(GITLEAKS_URL, timeout=30) as r:
                data = r.read()
            break
        except OSError as e:
            if attempt == 2:
                raise NotChecked(f"gitleaks could not be downloaded: {e}") from e
            time.sleep(3)
    got = hashlib.sha256(data).hexdigest()
    if got != GITLEAKS_SHA256:
        raise NotChecked(f"gitleaks download has SHA-256 {got}, expected {GITLEAKS_SHA256}")
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        member = t.extractfile("gitleaks")
        assert member is not None
        (into / "gitleaks").write_bytes(member.read())
    (into / "gitleaks").chmod(0o755)
    return into / "gitleaks"


def gitleaks(binary: str, root: Path, what: str, args: list[str]) -> int:
    with tempfile.TemporaryDirectory() as tmp:
        report = Path(tmp) / "report.json"
        cmd = [binary, *args, "--config", str(root / ".github/gitleaks.toml"), "--ignore-gitleaks-allow", "--redact", "--no-banner",
               "--no-color", "--report-format", "json", "--report-path", str(report), "--exit-code", "9"]
        p = subprocess.run(cmd, cwd=root, capture_output=True, text=True, timeout=300)
        # gitleaks can log a git error and still end in 0: an ERR/FTL line is "not checked" too
        if p.returncode not in (0, 9) or not report.exists() or re.search(r"\b(ERR|FTL)\b", p.stderr):
            raise NotChecked(f"gitleaks could not scan the {what} (exit {p.returncode}): {p.stderr[-300:]}")
        hits = json.loads(report.read_text() or "[]")
    if p.returncode == 9 and not hits:
        raise NotChecked(f"gitleaks reported a finding in the {what} but listed none")
    for h in hits:  # the value itself is never printed
        say("error", f"possible secret in the {what}: {h['RuleID']} at {h['File']}:{h['StartLine']} {h.get('Commit', '')[:12]}")
    say("info", f"gitleaks: {what}: {len(hits)} finding(s)")
    return len(hits)


def secrets(binary: str | None, rng: str | None, root: Path = ROOT) -> int:
    if (root / ".gitleaksignore").exists():
        raise NotChecked(".gitleaksignore is not used here: list a known test value in .github/gitleaks.toml")
    with tempfile.TemporaryDirectory() as tmp:
        binary = binary or str(fetch_gitleaks(Path(tmp)))
        found = gitleaks(binary, root, "files", ["dir", "."])
        if rng:
            n = subprocess.run(["git", "rev-list", "--count", rng], cwd=root, capture_output=True, text=True)
            if n.returncode or not n.stdout.strip().isdigit():
                raise NotChecked(f"commit range {rng} is unreadable: {n.stderr[-200:]}")
            say("info", f"{n.stdout.strip()} commit(s) in {rng}")
            # a merge commit is read against its first parent, so an edit made inside a merge is seen as well
            found += gitleaks(binary, root, "commits", ["git", ".", f"--log-opts=--diff-merges=first-parent {rng}"])
    if found:
        say("error", "If a value is real: revoke it first, then remove it from the branch. A made-up test value goes in .github/gitleaks.toml.")
    return 1 if found else 0


# ---------------------------------------------------------------- advisories
def judge(rows: list[dict]) -> int:
    """rows: {pkg, version, ids, fix, severity}; severity None = not rated or not readable (`why` says which)."""
    bad = 0
    for r in rows:
        name = f"{r['pkg']} {r['version']} {r['ids'][0]}"
        accepted = next((ACCEPTED[i] for i in r["ids"] if i in ACCEPTED), None)
        if accepted:
            say("notice", f"{name}: accepted: {accepted}")
        elif not r["fix"]:
            say("notice", f"{name}: no fixed version yet ({r['severity'] or 'severity not looked up'})")
        elif r["severity"] is None:
            say("warning", f"{name}: fixed in {r['fix']}, severity unknown ({r['why']}). Read it: https://github.com/advisories/{r['ids'][0]}")
        elif r["severity"] in BLOCKING:
            bad += 1
            say("error", f"{name}: {r['severity']}, fixed in {r['fix']}. Update it.")
        else:
            say("notice", f"{name}: {r['severity']}, fixed in {r['fix']}")
    return bad


def rating(ids: list[str]) -> tuple[str | None, str]:
    """(severity, "") from the first advisory database that rates one of the ids, or (None, why)."""
    why = "no GHSA or CVE id"
    for i in ids:
        for pattern, url in RATING_URLS:
            if not re.fullmatch(pattern, i):
                continue
            req = urllib.request.Request(url.format(i), headers={"Accept": "application/json", "User-Agent": "ci-known-holes"})
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    body = json.load(r)
            except (OSError, ValueError) as e:  # HTTPError and URLError are OSErrors
                why = f"rating not readable: {getattr(e, 'code', None) or type(e).__name__}"
                continue
            for adv in body if isinstance(body, list) else [body]:
                adv = adv if isinstance(adv, dict) else {}
                own = adv.get("database_specific")  # OSV: the rating GitHub gave; its own `severity` is a list of CVSS vectors
                sev = own.get("severity") if isinstance(own, dict) else adv.get("severity")
                if isinstance(sev, str) and sev.lower() in ("low", "medium", "moderate", "high", "critical"):
                    return sev.lower(), ""
            why = "the advisory has no rating"
    return None, why


def run_tool(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=TOOL_TIMEOUT)
    except subprocess.TimeoutExpired as e:
        raise Unreachable(f"no answer in {TOOL_TIMEOUT} s") from e
    except OSError as e:
        raise NotChecked(f"{cmd[0]} could not run: {e}") from e


def failed(p: subprocess.CompletedProcess, text: str) -> Exception:
    kind = Unreachable if NETWORK_RE.search(text) else NotChecked
    return kind(f"exit {p.returncode}: {text[-300:]}")


def pip(binary: str, req: str) -> int:
    p = run_tool([binary, "--no-deps", "--disable-pip", "-r", req, "-f", "json", "--progress-spinner", "off", "--timeout", "10"], Path.cwd())
    try:
        deps = json.loads(p.stdout)["dependencies"]
    except (ValueError, KeyError, TypeError):
        raise failed(p, p.stderr) from None
    if not deps:
        raise NotChecked(f"{req} lists no packages")
    rows, seen = [], set()
    for d in deps:
        if "skip_reason" in d:
            say("warning", f"{d['name']}: not audited: {d['skip_reason']}")
            continue
        for v in d["vulns"]:
            ids = sorted({v["id"], *v["aliases"]}, key=lambda x: not x.startswith("GHSA-"))
            if (d["name"], ids[0]) in seen:  # PyPI lists one advisory under its PYSEC and its GHSA id
                continue
            seen.add((d["name"], ids[0]))
            fix = ", ".join(v["fix_versions"])
            sev, why = rating(ids) if fix and not any(i in ACCEPTED for i in ids) else (None, "")
            rows.append({"pkg": d["name"], "version": d["version"], "ids": ids, "fix": fix, "severity": sev, "why": why})
    say("info", f"pip-audit: {len(deps)} packages, {len(rows)} advisories")
    return 1 if judge(rows) else 0


def npm(cwd: Path) -> int:
    p = run_tool(["pnpm", "audit", "--prod", "--json"], cwd)
    try:
        out = json.loads(p.stdout)
        advisories, total = out["advisories"], out["metadata"]["totalDependencies"]
    except (ValueError, KeyError, TypeError):
        raise failed(p, p.stdout + p.stderr) from None
    if not total:
        raise NotChecked("pnpm audit looked at no packages")
    rows = []
    for a in advisories.values():
        fix = a.get("patched_versions") or ""
        sev = a.get("severity")
        rows.append({"pkg": a["module_name"], "version": ", ".join(f["version"] for f in a["findings"]),
                     "ids": [a.get("github_advisory_id") or str(a["id"])], "fix": "" if fix == "<0.0.0" else fix,
                     "severity": sev if sev in ("info", "low", "moderate", "high", "critical") else None, "why": f"npm says {sev!r}"})
    say("info", f"pnpm audit: {total} packages, {len(rows)} advisories")
    return 1 if judge(rows) else 0


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="secret scan and known-hole scan (see the module docstring)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("secrets")
    s.add_argument("--gitleaks")
    s.add_argument("--range")
    q = sub.add_parser("pip")
    q.add_argument("--pip-audit", required=True)
    q.add_argument("requirements")
    sub.add_parser("npm")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "secrets":
            return secrets(a.gitleaks, a.range, Path.cwd())
        return pip(a.pip_audit, a.requirements) if a.cmd == "pip" else npm(Path.cwd())
    except Unreachable as e:
        say("warning", f"{a.cmd}: the advisory service could not be reached, so nothing was checked this time: {e}")
        return 0
    except (NotChecked, subprocess.TimeoutExpired) as e:
        say("error", f"{a.cmd}: not checked: {e}")
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
