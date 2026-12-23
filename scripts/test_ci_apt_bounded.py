"""Pins the #845 fix in .github/workflows/ci.yml: bounded, retried apt installs and the Playwright browser cache.

#845: the browser jobs hung until the 25-min job timeout on a slow Ubuntu mirror, inside apt calls whose output
is silent (-qq). PR #847 bounded every such apt call in the two Chromium jobs and cached ~/.cache/ms-playwright.
What must not drift, and what this file checks:

  * STRUCTURE (text): in chord-chip-browser-gate and browser-journeys-shard, "Install Chromium and its system
    libraries" has timeout-minutes 8, no continue-on-error, and an `if:` that is exactly the gate condition
    (chord) or absent (shard); the two run blocks, and the two "Resolve pinned Playwright version" blocks, are
    byte-identical; the cache step has an exact key that includes the Playwright version, the exact path and
    no restore-keys; the browser download runs only on a cache miss; the steps run in order.
  * BEHAVIOUR (bash, stub PATH): each of the three retry loops (both install-deps blocks and the
    ffmpeg/postgresql-client apt loop in "Install deps (...)") is run under `bash --noprofile --norc -eo
    pipefail` (what Actions uses for `run:`) with stub sudo/timeout/pkill/pgrep/sleep/dpkg/pnpm/apt-get.
    ok -> green after 1 attempt; fail,ok and hang,ok -> green after 2; fail,fail and hang,hang -> red. Every
    attempt goes through `timeout -k 20s 210s` (the apt one as root), and between attempts the cleanup kills
    apt/dpkg, waits (bounded) for them to exit, then runs `dpkg --configure -a`. The chord download script
    skips only on a cache hit, and the resolve script fails on an empty or failed version lookup.

Stdlib only (CI runs scripts/test_*.py with plain unittest, no PyYAML). ci.yml is read as text.
Run: python3 -m unittest scripts/test_ci_apt_bounded.py
"""
import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CI_YML = os.path.join(ROOT, ".github", "workflows", "ci.yml")
CHORD = "chord-chip-browser-gate"
SHARD = "browser-journeys-shard"
GATE_IF = "steps.gate.outputs.run == 'true'"
DEPS_STEP = "Install Chromium and its system libraries"
DL_STEP = "Install Chromium (browser download, cache miss only)"
RESOLVE_STEP = "Resolve pinned Playwright version"
APT_STEP = "Install deps (pnpm, worker, mocks, ffmpeg, psql)"
CACHE_KEY = "playwright-chromium-${{ runner.os }}-${{ steps.pw.outputs.image }}-${{ steps.pw.outputs.version }}"
CACHE_USES = "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830"
INSTALL_DEPS_CMD = "-k 20s 210s pnpm --filter @stem-loops/web-browser-gate exec playwright install-deps chromium"
APT_CMD = "-k 20s 210s sh -c apt-get update -qq && apt-get install -y -qq ffmpeg postgresql-client"
DOWNLOAD_CMD = "pnpm --filter @stem-loops/web-browser-gate exec playwright install chromium"


# ---------------------------------------------------------------- ci.yml as text
def jobs(text):
    """{job_id: [line, ...]} for every top-level job under `jobs:`."""
    lines = text.split("\n")
    start = lines.index("jobs:")
    out, cur = {}, None
    for line in lines[start + 1:]:
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            cur = out.setdefault(m.group(1), [])
        elif re.match(r"^\S", line):
            break
        elif cur is not None:
            cur.append(line)
    return out


def steps(job_lines):
    """[[line, ...] per step] under the job's `    steps:` (6-space `- ` items)."""
    i = job_lines.index("    steps:")
    out = []
    for line in job_lines[i + 1:]:
        if re.match(r"^    \S", line):
            break
        if line.startswith("      - "):
            out.append([line])
        elif out:
            out[-1].append(line)
    return out


def skey(st, k):
    """Step-level key value (on the `- ` line or at 8 spaces), comments stripped; None if absent."""
    hits = []
    for line in st:
        m = re.match(rf"^      [- ] {re.escape(k)}:(.*)$", line)
        if m:
            hits.append(re.sub(r"\s+#.*$", "", m.group(1)).strip())
    assert len(hits) <= 1, f"duplicate {k!r} in step {st[0]!r}"
    return hits[0] if hits else None


def sub(st, block, k):
    """Value of `k` inside the step's 8-space `block:` map (e.g. with:, env:), or None."""
    inside, hits = False, []
    for line in st:
        if re.match(rf"^        {re.escape(block)}:\s*$", line):
            inside = True
            continue
        if inside:
            if not line.startswith("          "):
                if line.strip():
                    inside = False
                continue
            m = re.match(rf"^          {re.escape(k)}:(.*)$", line)
            if m:
                hits.append(re.sub(r"\s+#.*$", "", m.group(1)).strip())
    assert len(hits) <= 1
    return hits[0] if hits else None


def sub_keys(st, block):
    inside, keys = False, []
    for line in st:
        if re.match(rf"^        {re.escape(block)}:\s*$", line):
            inside = True
            continue
        if inside:
            if not line.startswith("          "):
                if line.strip():
                    inside = False
                continue
            m = re.match(r"^          ([A-Za-z0-9_-]+):", line)
            if m:
                keys.append(m.group(1))
    return keys


def run_block(st):
    """The step's `run: |` body, de-indented 10 spaces, trailing blank lines dropped."""
    idx = [i for i, l in enumerate(st) if re.match(r"^        run: \|\s*$", l)]
    assert len(idx) == 1, f"step {st[0]!r} has no single `run: |` block"
    body = []
    for line in st[idx[0] + 1:]:
        if line.strip() and not line.startswith("          "):
            break
        body.append(line[10:])
    while body and not body[-1].strip():
        body.pop()
    return "\n".join(body) + "\n"


def named(job_steps, name):
    hits = [st for st in job_steps if skey(st, "name") == name]
    assert len(hits) == 1, f"expected one step named {name!r}, found {len(hits)}"
    return hits[0]


def with_id(job_steps, sid):
    hits = [st for st in job_steps if skey(st, "id") == sid]
    assert len(hits) == 1, f"expected one step with id {sid!r}, found {len(hits)}"
    return hits[0]


def load():
    with open(CI_YML, encoding="utf-8") as f:
        j = jobs(f.read())
    return {CHORD: steps(j[CHORD]), SHARD: steps(j[SHARD])}


def apt_loop(shard_steps):
    """(prelude, loop) of the Install deps step: everything before the first `for attempt` line, and the rest."""
    body = run_block(named(shard_steps, APT_STEP))
    m = re.search(r"^for attempt in 1 2; do$", body, re.M)
    assert m, "Install deps step has no `for attempt in 1 2; do` loop"
    return body[:m.start()], body[m.start():]


# ---------------------------------------------------------------- stubs
STUBS = {
    # sudo: record, then run the rest as "root" (SUDO_STUB=1) through the stubs.
    "sudo": 'echo "sudo $*" >> "$LOG"; SUDO_STUB=1 exec "$@"\n',
    # timeout: record args + whether it runs under sudo; outcome per attempt from $OUTCOMES (ok|fail|hang).
    "timeout": (
        'n=$(( $(cat "$STATE") + 1 )); echo "$n" > "$STATE"\n'
        'echo "timeout sudo=${SUDO_STUB:-0} $*" >> "$LOG"\n'
        'set -- $OUTCOMES; eval "o=\\${$n:-fail}"\n'
        'case "$o" in ok) exit 0;; hang) exit 124;; *) exit 100;; esac\n'
    ),
    "pkill": 'echo "pkill $*" >> "$LOG"; exit 0\n',
    # pgrep: "busy" (rc 0) for the first $PGREP_BUSY calls, then nothing running (rc 1).
    "pgrep": (
        'n=$(( $(cat "$PSTATE") + 1 )); echo "$n" > "$PSTATE"; echo "pgrep $*" >> "$LOG"\n'
        '[ "$n" -le "${PGREP_BUSY:-0}" ] && exit 0; exit 1\n'
    ),
    "sleep": 'echo "sleep $*" >> "$LOG"; exit 0\n',
    "dpkg": 'echo "dpkg $*" >> "$LOG"; exit 0\n',
    # pnpm / apt-get reached WITHOUT the timeout stub = an unbounded call.
    "pnpm": 'echo "pnpm $*" >> "$LOG"; [ -n "${PNPM_OUT+x}" ] && printf "%s\\n" "$PNPM_OUT"; exit "${PNPM_RC:-0}"\n',
    "apt-get": 'echo "UNBOUNDED apt-get $*" >> "$LOG"; exit 0\n',
}


class Sandbox:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="ci-apt-bounded-")
        self.bin = os.path.join(self.dir, "bin")
        os.mkdir(self.bin)
        for name, body in STUBS.items():
            p = os.path.join(self.bin, name)
            with open(p, "w") as f:
                f.write("#!/bin/bash\n" + body)
            os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)

    def run(self, script, outcomes="", pgrep_busy=0, extra_env=None):
        log, st, pst = (os.path.join(self.dir, n) for n in ("log", "state", "pstate"))
        for p, v in ((log, ""), (st, "0"), (pst, "0")):
            with open(p, "w") as f:
                f.write(v)
        sp = os.path.join(self.dir, "step.sh")
        with open(sp, "w") as f:
            f.write(script)
        env = {"PATH": self.bin + ":/usr/bin:/bin", "LOG": log, "STATE": st, "PSTATE": pst,
               "OUTCOMES": outcomes, "PGREP_BUSY": str(pgrep_busy), "HOME": self.dir}
        env.update(extra_env or {})
        r = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", sp],
                           env=env, capture_output=True, text=True, timeout=60)
        with open(log) as f:
            lines = [l for l in f.read().split("\n") if l]
        return r, lines

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


# ---------------------------------------------------------------- structure
class Structure(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s = load()

    def test_job_names_unchanged(self):
        # #847 kept these exactly; the chord name is not in the ruleset today but is watched by name.
        with open(CI_YML, encoding="utf-8") as f:
            j = jobs(f.read())
        # s29a CI speed: chord-chip-browser-gate is now the 2-shard matrix; the exact name
        # "Chord chip fit (real Chromium)" moved to its aggregator chord-chip-fit (test_chord_chip_shards.py).
        want = {CHORD: "Chord chip fit shard ${{ matrix.shard }}/2 (real Chromium)",
                "chord-chip-fit": "Chord chip fit (real Chromium)",
                SHARD: "Browser journeys shard ${{ matrix.shard }}/2 (real Chromium)"}
        for job, name in want.items():
            with self.subTest(job=job):
                self.assertEqual([l for l in j[job] if l.startswith("    name:")], [f"    name: {name}"])

    def test_script_unit_test_floor_and_named_file(self):
        # #847 R2 (sonnet note): the floor counts these tests; lowering it or dropping this file from the
        # must-exist list would let the suite shrink unseen.
        with open(CI_YML, encoding="utf-8") as f:
            text = f.read()
        floors = [int(n) for n in re.findall(r'\[ "\$\{n:-0\}" -ge (\d+) \]', text)]
        self.assertEqual(len(floors), 1, floors)
        self.assertGreaterEqual(floors[0], 509)
        # s29a: no longer the last name of the list (test_session_merge.py, test_unittest_shard.py follow it)
        named = re.findall(r"^          for f in (.*?); do$", text, re.M | re.S)
        self.assertEqual(len(named), 1, named)
        self.assertIn("scripts/test_ci_apt_bounded.py", named[0].split())

    def test_install_deps_step_is_bounded_and_never_soft(self):
        for job, want_if in ((CHORD, GATE_IF), (SHARD, None)):
            with self.subTest(job=job):
                st = named(self.s[job], DEPS_STEP)
                self.assertEqual(skey(st, "timeout-minutes"), "8")
                self.assertIsNone(skey(st, "continue-on-error"))
                self.assertEqual(skey(st, "if"), want_if)
                self.assertIsNone(skey(st, "shell"))

    def test_install_deps_and_resolve_blocks_identical_across_jobs(self):
        for name in (DEPS_STEP, RESOLVE_STEP):
            with self.subTest(step=name):
                self.assertEqual(run_block(named(self.s[CHORD], name)), run_block(named(self.s[SHARD], name)))

    def test_cache_step_exact(self):
        for job, want_if in ((CHORD, GATE_IF), (SHARD, None)):
            with self.subTest(job=job):
                st = with_id(self.s[job], "pw-cache")
                self.assertEqual(skey(st, "uses"), CACHE_USES)
                self.assertEqual(skey(st, "if"), want_if)
                self.assertIsNone(skey(st, "continue-on-error"))
                self.assertEqual(sub_keys(st, "with"), ["path", "key"])  # no restore-keys, no lookup-only
                self.assertEqual(sub(st, "with", "path"), "~/.cache/ms-playwright")
                self.assertEqual(sub(st, "with", "key"), CACHE_KEY)
                pw = with_id(self.s[job], "pw")
                self.assertEqual(skey(pw, "name"), RESOLVE_STEP)
                self.assertEqual(skey(pw, "if"), want_if)
                self.assertIsNone(skey(pw, "continue-on-error"))  # #847 R2 (R38)

    def test_download_only_on_cache_miss(self):
        sh = named(self.s[SHARD], DL_STEP)
        self.assertEqual(skey(sh, "if"), "steps.pw-cache.outputs.cache-hit != 'true'")
        self.assertEqual(skey(sh, "run"), DOWNLOAD_CMD)
        self.assertEqual(skey(sh, "timeout-minutes"), "8")
        self.assertIsNone(skey(sh, "continue-on-error"))
        ch = named(self.s[CHORD], DL_STEP)
        self.assertEqual(skey(ch, "if"), GATE_IF)
        self.assertEqual(sub(ch, "env", "CACHE_HIT"), "${{ steps.pw-cache.outputs.cache-hit }}")
        self.assertEqual(skey(ch, "timeout-minutes"), "8")
        self.assertIsNone(skey(ch, "continue-on-error"))

    def test_step_order(self):
        for job in (CHORD, SHARD):
            with self.subTest(job=job):
                st = self.s[job]
                ids = [id(x) for x in st]
                order = [ids.index(id(x)) for x in (named(st, RESOLVE_STEP), with_id(st, "pw-cache"),
                                                    named(st, DL_STEP), named(st, DEPS_STEP))]
                self.assertEqual(order, list(range(order[0], order[0] + 4)),
                                 "resolve, cache, download, deps must be consecutive and in that order")
        names = [skey(x, "name") for x in self.s[SHARD]]
        self.assertLess(names.index(APT_STEP), names.index(RESOLVE_STEP))

    def test_apt_prelude_has_no_unbounded_apt(self):
        pre, loop = apt_loop(self.s[SHARD])
        self.assertIn("pnpm install --frozen-lockfile", pre)
        self.assertIn("pip install ", pre)
        self.assertNotIn("apt-get", pre)
        self.assertNotRegex(loop.split("\ndone\n", 1)[1] if "\ndone\n" in loop else "", r"apt-get")
        st = named(self.s[SHARD], APT_STEP)
        self.assertIsNone(skey(st, "continue-on-error"))
        self.assertIsNone(skey(st, "if"))


# ---------------------------------------------------------------- behaviour
class Loops(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        s = load()
        cls.loops = {
            "chord install-deps": (run_block(named(s[CHORD], DEPS_STEP)), INSTALL_DEPS_CMD, "0"),
            "shard install-deps": (run_block(named(s[SHARD], DEPS_STEP)), INSTALL_DEPS_CMD, "0"),
            "shard apt ffmpeg/psql": (apt_loop(s[SHARD])[1], APT_CMD, "1"),
        }
        cls.box = Sandbox()

    @classmethod
    def tearDownClass(cls):
        cls.box.close()

    CLEANUP = ["sudo pkill -x apt-get", "pkill -x apt-get", "sudo pkill -x dpkg", "pkill -x dpkg"]

    def check(self, outcomes, want_rc0, want_attempts, pgrep_busy=0):
        for name, (body, cmd, sudo) in self.loops.items():
            with self.subTest(loop=name, outcomes=outcomes, busy=pgrep_busy):
                r, log = self.box.run(body + "echo AFTER_LOOP\n", outcomes, pgrep_busy)
                self.assertFalse([l for l in log if l.startswith(("UNBOUNDED", "pnpm"))], log)
                attempts = [l for l in log if l.startswith("timeout ")]
                self.assertEqual(attempts, [f"timeout sudo={sudo} {cmd}"] * want_attempts, log)
                if want_rc0:
                    self.assertEqual(r.returncode, 0, r.stderr)
                else:
                    self.assertNotEqual(r.returncode, 0, log)
                    self.assertNotIn("AFTER_LOOP", r.stdout)
                # cleanup between attempts only: kill, bounded wait, then repair, before the next attempt
                i = 0
                for _ in range(want_attempts - 1):
                    i = next(k for k in range(i, len(log)) if log[k].startswith("timeout ")) + 1
                    j = next((k for k in range(i, len(log)) if log[k].startswith(("timeout ", "sudo timeout "))), len(log))
                    seg = log[i:j]
                    self.assertEqual(seg[:4], self.CLEANUP, log)
                    polls = [l for l in seg if l.startswith("pgrep ")]
                    sleeps = [l for l in seg if l.startswith("sleep ")]
                    self.assertEqual(polls[0], "pgrep -x apt-get|dpkg")
                    self.assertEqual(len(polls), min(pgrep_busy, 30) + (1 if pgrep_busy < 30 else 0), seg)
                    self.assertEqual(len(sleeps), min(pgrep_busy, 30), seg)
                    self.assertEqual(seg[-2:], ["sudo dpkg --configure -a", "dpkg --configure -a"], seg)
                    i = j
                    pgrep_busy = max(pgrep_busy - len(polls), 0)
                if want_rc0 and want_attempts == 1:
                    self.assertEqual(len(log), 1 + (1 if sudo == "1" else 0), log)

    def test_ok_first_try(self):
        self.check("ok", True, 1)

    def test_fail_then_ok(self):
        self.check("fail ok", True, 2)

    def test_hang_then_ok(self):
        self.check("hang ok", True, 2)

    def test_fail_twice_is_red(self):
        self.check("fail fail", False, 2)

    def test_hang_twice_is_red(self):
        self.check("hang hang", False, 2)

    def test_waits_for_apt_to_exit_before_repair(self):
        self.check("hang ok", True, 2, pgrep_busy=3)

    def test_wait_is_bounded(self):
        # apt never exits: the wait gives up after 30 polls and the retry still runs (and fails loudly if apt is stuck)
        for name, (body, cmd, sudo) in self.loops.items():
            with self.subTest(loop=name):
                r, log = self.box.run(body, "hang ok", 10 ** 6)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(len([l for l in log if l.startswith("pgrep ")]), 30)
                self.assertEqual(len([l for l in log if l.startswith("sleep ")]), 30)
                self.assertEqual(len([l for l in log if l.startswith("timeout ")]), 2)


class Scripts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        s = load()
        cls.download = run_block(named(s[CHORD], DL_STEP))
        cls.resolve = run_block(named(s[SHARD], RESOLVE_STEP))
        cls.box = Sandbox()

    @classmethod
    def tearDownClass(cls):
        cls.box.close()

    def test_chord_download_skips_only_on_hit(self):
        r, log = self.box.run(self.download, extra_env={"CACHE_HIT": "true"})
        self.assertEqual((r.returncode, log), (0, []))
        for miss in ("false", ""):
            with self.subTest(cache_hit=miss):
                r, log = self.box.run(self.download, extra_env={"CACHE_HIT": miss})
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(log, [DOWNLOAD_CMD])
        r, log = self.box.run(self.download, extra_env={"CACHE_HIT": "false", "PNPM_RC": "1"})
        self.assertNotEqual(r.returncode, 0)

    def resolve_run(self, **env):
        out = os.path.join(self.box.dir, "gh_output")
        open(out, "w").close()
        r, log = self.box.run(self.resolve, extra_env=dict(env, GITHUB_OUTPUT=out))
        with open(out) as f:
            return r, f.read()

    def test_resolve_writes_version_and_image(self):
        r, out = self.resolve_run(PNPM_OUT="1.63.0", ImageOS="ubuntu24")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(out, "version=1.63.0\nimage=ubuntu24\n")
        r, out = self.resolve_run(PNPM_OUT="1.63.0")
        self.assertEqual(out, "version=1.63.0\nimage=unknown\n")

    def test_resolve_fails_on_empty_or_failed_lookup(self):
        for env in ({"PNPM_OUT": ""}, {"PNPM_OUT": "1.63.0", "PNPM_RC": "1"}):
            with self.subTest(env=env):
                r, out = self.resolve_run(**env)
                self.assertNotEqual(r.returncode, 0)
                self.assertNotIn("version=", out)


if __name__ == "__main__":
    unittest.main()
