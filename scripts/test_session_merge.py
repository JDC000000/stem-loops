"""Offline tests for scripts/session-merge.sh (shared A/B merge wrapper + #414 unread-note ACK guard).

`gh`, `date` and `sleep` are stubbed via PATH: `gh` serves #414 pages and PR files from a fixture JSON state file and records every
POST; `date` without -d answers a fixed FAKE_NOW; `sleep` is a no-op. A run that passes every pre-claim check posts its CLAIM, then the
stub refuses the un-draft call, so an allowed claim is observed as exit 4 + CLAIM + RELEASE; nothing past the un-draft is reached.
Run: python3 -m pytest scripts/test_session_merge.py -q
"""
import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "session-merge.sh")
SHA = "0123456789abcdef0123456789abcdef01234567"
FAN = max(2, min(4, os.cpu_count() or 2))   # QueueMode.fan(): end-to-end runs started together (R2: CI runtime)
REAL_DATE = subprocess.run(["bash", "-c", "command -v date"], capture_output=True, text=True).stdout.strip()

# the stub runs ~50 times per end-to-end run: -S (no site), no subprocess/signal import, jq is exec'd in place (R2: CI runtime)
GH_STUB = r'''#!/usr/bin/env -S python3 -S
import json, os, sys, time
st_path = os.environ["GH_STATE"]
st = json.load(open(st_path))
a = sys.argv[1:]
assert a and a[0] == "api", a
a = a[1:]
method, fields, jqx, path = "GET", {}, None, None
i = 0
while i < len(a):
    x = a[i]
    if x == "-X": method = a[i + 1]; i += 2
    elif x in ("-f", "-F"):
        k, v = a[i + 1].split("=", 1)
        if x == "-F" and v.startswith("@"): v = open(v[1:]).read()
        fields[k] = v; i += 2
    elif x == "--jq": jqx = a[i + 1]; i += 2
    else: path = x; i += 1
st.setdefault("calls", []).append([method, path])
def save():   # R4 fable R4-2: atomic, so a detached bg watch rewriting the state never leaves run_sm a half-written file
    t = "%s.tmp.%d" % (st_path, os.getpid())
    with open(t, "w") as f: json.dump(st, f)
    os.replace(t, st_path)
def out(obj):
    save()
    s = json.dumps(obj)
    if jqx is not None:   # jq replaces this process: its stdout and exit code are the stub's
        f = st_path + ".jq.%d" % os.getpid(); open(f, "w").write(s)
        fd = os.open(f, os.O_RDONLY); os.unlink(f); os.dup2(fd, 0)
        os.execvp("jq", ["jq", "-r", jqx])
    sys.stdout.write(s); sys.exit(0)
def fail(msg): save(); sys.stderr.write(msg + "\n"); sys.exit(1)
R = "repos/JDC000000/stem-loops/"
if path == R + "issues/414" and method == "GET":
    if st.get("fail_414"): fail("HTTP 404: Not Found")
    out({"comments": len(st["comments"])})
if path.startswith(R + "issues/414/comments") and method == "GET":
    page = int(path.split("&page=")[1])
    out([x if not isinstance(x, dict) or "user" in x else dict(x, user={"login": "JDC000000"})   # v2.7: the owner unless a test names an author
         for x in st["comments"][100 * (page - 1):100 * page]])
if path == R + "issues/414/comments" and method == "POST":
    cid = max([c["id"] for c in st["comments"]] + [1000]) + 1
    ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(int(open(os.environ["FAKE_CLOCK"]).read().strip())))
    st["comments"].append({"id": cid, "created_at": ts, "body": fields["body"]})
    st.setdefault("posts", []).append(fields["body"])
    inj = st.pop("inject_on_post", None)
    if inj:
        st["comments"].append(dict({"id": cid + 1, "created_at": ts, "body": inj}, **({"user": st["inject_user"]} if "inject_user" in st else {})))
    if st.get("fail_release_post") and fields["body"].startswith("RELEASE"):
        st["comments"].pop(); st["posts"].pop(); st.setdefault("release_attempts", []).append(fields["body"])
        fail("HTTP 422: refused")
    if st.get("fail_mainci_post") and fields["body"].startswith("MAINCI "):
        st["comments"].pop(); st["posts"].pop(); st.setdefault("mainci_attempts", []).append(fields["body"])
        fail("HTTP 422: refused")
    if st.get("fail_claim_post_when_queued") and fields["body"].startswith("CLAIM ") and st.get("qpolls", 0) >= 1:
        st["comments"].pop(); st["posts"].pop(); st.setdefault("claim_attempts", []).append(fields["body"])
        fail("HTTP 422: refused")
    if st.get("post_5xx_once"):
        st["post_5xx_once"] = False
        if st.get("post_5xx_drop"): st["comments"].pop(); st["posts"].pop()   # the 502 lost the comment
        fail("HTTP 502: Bad Gateway")
    out({"id": cid, "user": {"login": st.get("post_login", "JDC000000")}})
if path.startswith(R + "pulls?state=open") and method == "GET" and "open_prs" in st:
    out([{"number": n} for n in st["open_prs"]])
if "/files" in path and "/pulls/" in path:
    n = path.split("/pulls/")[1].split("/")[0]
    if "files_raw" in st:  # a listing call that "succeeds" with non-numeric output (jq bypassed)
        save(); sys.stdout.write(st["files_raw"]); sys.exit(0)
    if n in st.get("pr_files", {}):
        out([{"filename": f} for f in st["pr_files"][n]])
    # v2.3 R4: pages (per_page / page as asked); an entry may be a dict (renames); files_n = n generated docs files; after the PR CI
    # read of the head (the pre-gate re-read) "files2" replaces the list and "files_fail_late" fails every read
    late = "a" * 40 in st.get("ci_reads", [])
    st["files_reads"] = st.get("files_reads", 0) + 1
    if late and st.get("files_fail_late"): fail("HTTP 404: Not Found")
    ff = st["files2"] if late and "files2" in st else ([f"docs/{i}.md" for i in range(st["files_n"])] if "files_n" in st else st.get("files", []))
    q = dict(x.split("=", 1) for x in (path.split("?", 1) + [""])[1].split("&") if "=" in x)
    pg, per = int(q.get("page", "1")), int(q.get("per_page", "30"))
    if pg in st.get("files_fail_pages", []): fail("HTTP 404: Not Found")
    out([f if isinstance(f, dict) else {"filename": f} for f in ff[per * (pg - 1):per * pg]])
HEAD, MERGE, BASE_SHA, UPD = "a" * 40, "b" * 40, st.get("main_head", "c" * 40), "d" * 40
CI_SUITE = 4242   # v2.4: the default ci.yml push run's check suite
CI_RUN = {"id": 1, "check_suite_id": CI_SUITE, "path": ".github/workflows/ci.yml", "event": "push", "head_branch": "v3/main",
          "head_sha": "@sha", "status": "completed", "conclusion": "success", "run_attempt": 1, "created_at": "2026-11-26T16:00:00Z"}
merged = os.path.exists(st_path + ".merged")
# v2.0: the v3/main head (BASE_SHA before the fake gate merges, MERGE after) and its check-runs
REQ = ["Lint", "Tests", "Types drift check", "Fixture pipeline (stub)", "RLS gate (SL-B26 #1)", "Web build", "Browser journeys (real Chromium)",
       "Worker tests (PG 17 = production parity)", "Migrations on a Supabase-like Postgres (PG 16)", "Migrations on a Supabase-like Postgres (PG 17)"]
if path == R + "rules/branches/v3/main" and method == "GET":
    if st.get("fail_rules"): fail("HTTP 403: Resource not accessible by integration")
    ctx = st.get("rules_contexts", REQ)
    # v2.3 R1 (fable B2): a merge_queue rule unless no_merge_queue; mq_fail fails only the merge_queue read
    if st.get("mq_fail") and jqx and "merge_queue" in jqx: fail("HTTP 403: Resource not accessible by integration")
    mq = [] if st.get("no_merge_queue") else [{"type": "merge_queue", "parameters": {"merge_method": "SQUASH"}}]
    out([{"type": "deletion"}] + mq + [{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": x} for x in ctx]}}])
if path == R + "git/ref/heads/v3/main" and method == "GET":
    if st.get("fail_main_ref"): fail("HTTP 404: Not Found")
    if st.get("fail_main_after_dry2") and os.path.exists(st_path + ".gate.log") and len(open(st_path + ".gate.log").read().splitlines()) >= 2 \
            and not merged:
        fail("HTTP 404: Not Found")
    if st.get("move_main_after_dry") and os.path.exists(st_path + ".gate.log") and not merged:
        out({"object": {"sha": "f" * 40}})
    if st.get("move_main_after_dry2") and os.path.exists(st_path + ".gate.log") and len(open(st_path + ".gate.log").read().splitlines()) >= 2 \
            and not merged:
        out({"object": {"sha": "f" * 40}})
    out({"object": {"sha": MERGE if merged else BASE_SHA}})
if path == R + "pulls/500" and method == "GET" and "pr_title" in st and not (st.get("tail") or st.get("prep") or st.get("ready_ok")):
    out({"title": st["pr_title"]})
if "/check-runs" in path:
    sha = path.split("/commits/")[1].split("/")[0]
    st.setdefault("ci_reads", []).append(sha)
    adv = st.pop("advance_on_pr_ci", 0) if sha in (HEAD, UPD) else 0
    if adv:
        ck = os.environ["FAKE_CLOCK"]; t0 = int(open(ck).read()); open(ck, "w").write(str(t0 + adv))
    inj = st.pop("inject_on_pr_ci", None) if sha in (HEAD, UPD) else None
    if inj:
        st["comments"].append({"id": 9000 + len(st["comments"]), "created_at": "2026-11-26T17:05:00Z", "body": inj})
    if sha in (HEAD, UPD): kind = st.get("pr_ci", "green")
    elif sha == MERGE: kind = st.get("main_ci", "green")
    else:  # the pre-merge v3/main head: base_ci_seq is consumed one read at a time (its last value sticks), else base_ci
        seq = st.get("base_ci_seq")
        if seq:
            kind = seq.pop(0) if len(seq) > 1 else seq[0]
        else:
            kind = st.get("base_ci", "green")
    if kind == "error": fail("HTTP 404: Not Found")
    # v2.4: the default check-runs belong to check suite CI_SUITE, the suite of the default ci.yml push run served by actions/runs
    runs = [{"name": n, "status": "completed", "conclusion": "success", "check_suite": {"id": CI_SUITE}}
            for n in REQ + ["Alphabet drift check", "Python syntax (compileall)"]]
    if kind == "red": runs[3]["conclusion"] = "failure"
    if kind == "unknown": runs[3] = {"status": "in_progress", "conclusion": None}
    if kind == "red_partial": runs[3]["conclusion"] = "failure"; runs[5] = {"status": "in_progress", "conclusion": None}
    if kind == "few": runs = runs[:4]                      # 4 runs, all green: not enough (names + floor)
    if kind == "no_browser": runs[6]["name"] = "Browser journeys (renamed)"   # 12 green runs, a required name missing
    if kind == "browser_skipped": runs[6]["conclusion"] = "skipped"
    if kind == "two": runs = [runs[0], runs[6]]           # with rules_contexts = those two: names ok, count floor fails
    if kind == "two_red": runs = [dict(runs[0], conclusion="failure"), runs[6]]
    if kind in ("paged", "paged_red"):                     # 150 runs over two pages; a failure only on page 2
        runs = runs + [{"name": f"extra {i}", "status": "completed", "conclusion": "success", "check_suite": {"id": CI_SUITE}} for i in range(138)]
        if kind == "paged_red": runs[140]["conclusion"] = "failure"
    if kind == "fixture": runs = st["cr_fixture"]        # v2.3.1: explicit check-runs (served for every sha; workflow runs: wr_fixture)
    pg = int(path.split("page=")[-1]) if "&page=" in path else 1
    out({"total_count": len(runs), "check_runs": runs[100 * (pg - 1):100 * pg]})
if path.startswith(R + "actions/runs?head_sha=") and method == "GET":   # v2.3.1: the commit's workflow runs (deploy suite ids)
    st.setdefault("wr_reads", []).append(path)
    if st.get("fail_wruns"): fail("HTTP 404: Not Found")
    wsha = path.split("head_sha=")[1].split("&")[0]
    # v2.4: no wr_fixture → ONE completed ci.yml push run on v3/main for the asked sha (suite CI_SUITE: the default check-runs');
    # in a wr_fixture, head_sha "@sha" stands for the asked sha
    wr = st["wr_fixture"] if "wr_fixture" in st else [dict(CI_RUN)]
    wr = [dict(w, head_sha=wsha) if isinstance(w, dict) and w.get("head_sha") == "@sha" else w for w in wr]
    pg = int(path.split("&page=")[1])
    out({"total_count": len(wr), "workflow_runs": wr[100 * (pg - 1):100 * pg]})
if st.get("prep"):  # v2.0 prepare mode: update-branch moves the head from HEAD to UPD
    if path == R + "pulls/500" and method == "GET": out({"head": {"sha": st.get("pr_head", HEAD)}})
    if path.startswith(R + "compare/v3/main..."): out({"behind_by": st.get("behind", 0)})
    if path.startswith(R + "compare/"):
        a, b = path[len(R + "compare/"):].split("...")
        out({"status": "identical" if a == b else st.get("rs_status", "ahead")})
    if path == R + "pulls/500/update-branch" and method == "PUT":
        if not st.get("ub_noop"): st["pr_head"] = UPD; st["behind"] = 0
        out({"message": "Updating pull request branch."})
if st.get("tail"):
    if path.endswith("/ccr/ready_for_review") and method == "POST": out({"draft": False})
    # v2.2 queue mode: PUT/DELETE ccr/auto_merge; "queue" = merge | stay | dequeue | close | move_head | merge_on_delete
    if path == R + "pulls/500/ccr/auto_merge" and method == "PUT":
        st.setdefault("q_puts", []).append(fields)
        if st.get("q_enable_fail"): fail("HTTP 422: auto-merge refused")
        st["auto"] = True; out({"enabled": True})
    if path == R + "pulls/500/ccr/auto_merge" and method == "DELETE":
        st["q_deletes"] = st.get("q_deletes", 0) + 1
        if st.get("q_delete_fail"): fail("HTTP 422: cannot disable auto-merge")
        st["auto"] = False
        if st.get("queue") == "merge_on_delete": open(st_path + ".merged", "w").close()
        if st.get("move_head_on_delete"): st["moved_head"] = True
        out({})
    if path == R + "pulls/500" and method == "GET":
        head, state, q = HEAD, "open", st.get("queue")
        gl = open(st_path + ".gate.log").read().splitlines() if os.path.exists(st_path + ".gate.log") else []
        if st.get("fail_pr_after_ready") and [method, R + "pulls/500/ccr/ready_for_review"] in st["calls"] \
                and HEAD not in st.get("ci_reads", []):   # v2.3 R1 (fable B3, S43): the queue-mode head read right after the un-draft
            fail("HTTP 404: Not Found") if False else None
        if st.get("fail_pr_after_ready") and ["POST", R + "pulls/500/ccr/ready_for_review"] in st["calls"] and HEAD not in st.get("ci_reads", []):
            fail("HTTP 404: Not Found")
        if not st.get("auto") and not st.get("q_puts") and len(gl) >= 2:   # the pre-PUT head re-read (v2.2.1)
            if st.get("fail_pr_before_put"): fail("HTTP 404: Not Found")
            if st.get("move_head_before_put"): head = UPD
        if st.get("auto") and q:
            st["qpolls"] = st.get("qpolls", 0) + 1
            if st["qpolls"] >= 3:
                if q == "merge": open(st_path + ".merged", "w").close()
                if q == "dequeue": st["auto"] = False
                if q == "close": st["closed"] = True
                if q == "move_head": st["moved_head"] = True
            # on_poll {"<n>": {...}}: at poll n, merge the dict into the state; "_clock" sets the fake clock, "_inject" adds a #414
            # comment, "_kill" SIGTERMs the session-merge.sh run (its outermost bash), "_fail" makes this read fail (HTTP 404)
            ev = st.get("on_poll", {}).pop(str(st["qpolls"]), None) or {}
            for k, v in ev.items():
                if not k.startswith("_"): st[k] = v
            if "_clock" in ev: open(os.environ["FAKE_CLOCK"], "w").write(str(ev["_clock"]))
            if "_inject" in ev:
                st["comments"].append({"id": 9500 + len(st["comments"]), "created_at": "2026-11-26T17:05:00Z", "body": ev["_inject"]})
            if "_kill" in ev:
                pid, top = os.getppid(), None
                while pid > 1:   # the run and its subshells share one cmdline; the first ancestor without it ends the chain
                    try:
                        if b"session-merge.sh" in open(f"/proc/{pid}/cmdline", "rb").read(): top = pid
                        elif top: break
                        pid = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[1])
                    except OSError:
                        break
                os.kill(top, 15)   # SIGTERM
            if "_fail" in ev: fail("HTTP 404: Not Found")
        if st.get("closed"): state = "closed"
        if st.get("moved_head"): head = UPD
        merged = os.path.exists(st_path + ".merged")
        auto = bool(st.get("auto"))
        if auto and st.get("auto_null_polls", 0) >= st.get("qpolls", 0): auto = False   # REST auto_merge null for the first n polls
        msha = MERGE if merged else ("e" * 40 if state == "open" else None)
        if merged and st.get("null_sha_reads", 0) > 0: st["null_sha_reads"] -= 1; msha = None
        nf = len(st["files2"] if "files2" in st else st.get("files", []))
        if jqx and "changed_files" in jqx and "class_head" in st: head = st["class_head"]   # only the v2.3 R4 pre-gate re-read
        out({"head": {"sha": head}, "changed_files": st.get("changed_files", nf), "merged": merged, "merge_commit_sha": msha,
             "title": st.get("pr_title", "scripts: x"), "state": "closed" if merged else state,
             "auto_merge": {"merge_method": "squash"} if auto else None})
    if path.startswith(R + "compare/v3/main..."):
        out({"behind_by": st.get("behind_tail", st.get("behind_after_wait", 0) if HEAD in st.get("ci_reads", []) else 0)})
    if path == R + "issues/500/comments" and method == "POST":
        st.setdefault("pr_posts", []).append(fields["body"]); out({"id": 1})
if st.get("ready_ok"):
    if path.endswith("/ccr/ready_for_review") and method == "POST": out({"draft": False})
    if path == R + "pulls/500" and method == "GET": out({"head": {"sha": "a" * 40}})
    if path.startswith(R + "compare/v3/main..."): out({"behind_by": 1})
    if path == R + "pulls/500/update-branch" and method == "PUT": out({"message": "Updating pull request branch."})
fail("HTTP 422: stub refuses " + method + " " + path)
'''

DATE_STUB = '''#!/bin/sh
for x in "$@"; do case "$x" in -d|-d*|--date*) exec "$REAL_DATE" "$@";; esac; done
read -r t < "$FAKE_CLOCK"; exec "$REAL_DATE" -d "@$t" "$@"
'''

# sleep never sleeps: it logs its argument (v2.2.1 tests count the queue poll interval) and, with SLEEP_ADV=1, advances the fake clock
SLEEP_STUB = '''#!/bin/sh
[ -n "${GH_STATE:-}" ] && echo "$1" >> "$GH_STATE.sleep.log"
[ -n "${SLEEP_ADV:-}" ] && echo $(( $(cat "$FAKE_CLOCK") + ${1%.*} )) > "$FAKE_CLOCK"
exit 0
'''

GIT_STUB = '''#!/usr/bin/env bash
echo "$*" >> "$GH_STATE.git.log"
case " $* " in
  *" fetch "*) [ -e "$GH_STATE.fetchfail" ] && exit 128; exit 0;;
  *" show "*) cat "$GH_STATE.gate.sh"; exit 0;;
  *" checkout "*) exit 0;;
esac
exit 1
'''

FAKE_GATE = '''#!/usr/bin/env bash
echo "DRY_RUN=${DRY_RUN:-} JON_ROW=$JON_ROW JON_PR=$JON_PR $*" >> "$GH_STATE.gate.log"
echo "${MERGE_MODE-unset}" >> "$GH_STATE.gate.mode"   # v2.3: the MERGE_MODE each gate run sees
if [ "${DRY_RUN:-0}" = 1 ] && [ -e "$GH_STATE.dry2" ] && [ "$(wc -l < "$GH_STATE.gate.log")" -ge 2 ]; then
  cat "$GH_STATE.dry2"; exit "$(cat "$GH_STATE.dry2rc")"; fi
if [ "${DRY_RUN:-0}" = 1 ]; then cat "$GH_STATE.dry"; exit "$(cat "$GH_STATE.dryrc")"; fi
touch "$GH_STATE.merged"; echo "merged"
'''

# the wrapper does `cd /home/claude/stem-loops` before the gate; in tests that cd goes to a temp dir (sourced via BASH_ENV)
CD_SHIM = '''cd(){ if [ "${1:-}" = /home/claude/stem-loops ]; then builtin cd "$TEST_CLONE"; else builtin cd "$@"; fi; }
'''


def ts(s):
    return int(datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp())


def iso(epoch):
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


DAY = "2026-11-26"  # before the freeze


def at(hhmm, day=DAY):
    return ts(f"{day}T{hhmm}:00Z")


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        b = os.path.join(self.tmp, "bin")
        os.mkdir(b)
        for name, body in (("gh", GH_STUB), ("date", DATE_STUB), ("sleep", SLEEP_STUB), ("git", GIT_STUB)):
            p = os.path.join(b, name)
            with open(p, "w") as f:
                f.write(body)
            os.chmod(p, 0o755)
        self.bin = b
        self.rv1 = os.path.join(self.tmp, "r1.md")
        self.rv2 = os.path.join(self.tmp, "r2.md")
        # v2.5: a valid MODELS receipt pair (receipts are required from GATE_RECEIPTS_FROM, 2026-12-16; some clocks here are later)
        for p, rv, run in ((self.rv1, "fable", "harness-r1"), (self.rv2, "sonnet", "harness-r2")):
            with open(p, "w") as f:
                f.write(f"{p}\nMODELS: reviewer {rv} author opus run {run}\n")
        self.state = os.path.join(self.tmp, "state.json")
        self.clock = os.path.join(self.tmp, "clock")
        self.clone = os.path.join(self.tmp, "clone")
        os.mkdir(self.clone)
        self.bash_env = os.path.join(self.tmp, "bash_env")
        with open(self.bash_env, "w") as f:
            f.write(CD_SHIM)
        with open(self.state + ".gate.sh", "w") as f:
            f.write(FAKE_GATE)
        self.set_dry("DRY_RUN fail=0 (no merge)\n", 0)

    def set_dry(self, text, rc):
        with open(self.state + ".dry", "w") as f:
            f.write(text)
        with open(self.state + ".dryrc", "w") as f:
            f.write(str(rc))

    def side(self, ext):
        p = self.state + ext
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return f.read().splitlines()

    def run_sm(self, tag, now, comments=(), files=("apps/worker/x.py",), args=None, extra=None, script=None, **st):   # v2.3: worker = v2.2.2 rules
        state = {"comments": [dict(c) for c in comments], "files": list(files)}
        state.update(st)
        with open(self.state, "w") as f:
            json.dump(state, f)
        with open(self.clock, "w") as f:
            f.write(str(now))
        env = {k: v for k, v in os.environ.items()
               if k not in ("ALLOW_WINDOW", "BLOCKER", "ACK_SINCE", "JON_ROW", "REDFIX", "MAINCI_WATCH", "BASE_WAIT_SECS",
                            "MERGE_MODE", "QUEUE_WAIT_SECS", "OR4_REPO", "OR4_TEST", "OR4_LIB", "SLEEP_ADV")}
        env.update(PATH=self.bin + os.pathsep + env["PATH"], GH_STATE=self.state, FAKE_CLOCK=self.clock, REAL_DATE=REAL_DATE,
                   BASH_ENV=self.bash_env, TEST_CLONE=self.clone,
                   SESSION_TAG=tag, BASE=os.path.join(self.tmp, "base"))
        env.update(extra or {})
        argv = args if args is not None else ["500", SHA, self.rv1, self.rv2]
        p = subprocess.run(["bash", script or SCRIPT, *argv], capture_output=True, text=True, env=env, timeout=300)
        with open(self.state) as f:
            self.st = json.load(f)
        self.posts = self.st.get("posts", [])
        return p

    def assertClaimed(self, p, tag="23A"):
        self.assertEqual(p.returncode, 4, p.stdout + p.stderr)
        self.assertTrue(self.posts and self.posts[0].startswith(f"CLAIM {tag} #500 until "), self.posts)
        self.assertEqual(self.posts[-1], f"RELEASE {tag} #500 not merged (un-draft refused)")

    def assertRefused(self, p, rc=3, text=None):
        self.assertEqual(p.returncode, rc, p.stdout + p.stderr)
        self.assertFalse(any(x.startswith("CLAIM") for x in self.posts), self.posts)
        if text:
            self.assertIn(text, p.stdout + p.stderr)


def c(cid, when, body, **kw):   # kw: user=... (v2.7; without it the stub serves the comment as the owner's)
    return {"id": cid, "created_at": iso(when) if isinstance(when, int) else when, "body": body, **kw}


class Usage(Harness):
    def test_bad_tags(self):
        for tag in ("23D", "23", "3A", "23a", "123A", ""):   # v2.4.1: 23C is valid now (SessionTagC)
            with self.subTest(tag=tag):
                self.assertEqual(self.run_sm(tag, at("15:00")).returncode, 2)

    def test_same_review_file_twice(self):
        self.assertEqual(self.run_sm("23A", at("15:00"), args=["500", SHA, self.rv1, self.rv1]).returncode, 2)

    def test_short_sha(self):
        self.assertEqual(self.run_sm("23A", at("15:00"), args=["500", SHA[:7], self.rv1, self.rv2]).returncode, 2)

    def test_bad_ack_since(self):
        self.assertEqual(self.run_sm("23A", at("15:00"), extra={"ACK_SINCE": "not-a-date"}).returncode, 2)

    def test_no_tmp_leak_on_early_exits(self):
        td = os.path.join(self.tmp, "tmpdir")
        os.mkdir(td)
        cases = (["500", SHA, self.rv1, self.rv1], ["500", SHA[:7], self.rv1, self.rv2], ["x", SHA, self.rv1, self.rv2], ["500"],
                 ["ack"], ["ack", "7x"], ["ack", "4242"])
        for argv in cases:
            with self.subTest(argv=argv):
                self.assertEqual(self.run_sm("23A", at("15:00"), args=argv, extra={"TMPDIR": td}).returncode, 2)
                self.assertEqual(os.listdir(td), [])
        self.run_sm("23A", at("14:00"), extra={"TMPDIR": td})  # protocol refusal (exit 3)
        self.assertEqual(os.listdir(td), [])

    def test_414_unreadable(self):
        p = self.run_sm("23A", at("15:00"), fail_414=True)
        self.assertRefused(p, rc=11)


class AnyTime(Harness):
    """v1.5 (LEDGER-25A row 83): no A/B blocks. An A or a B session may claim at any time when no other CLAIM is live and
    [now, now+40m] touches no DEPLOY slot. These are the former A-block (15-17Z, 21-22Z) and former B-only times."""
    FORMER_A_BLOCK = ("15:00", "15:30", "16:20", "16:59", "21:00", "21:20", "21:30", "21:59")
    FORMER_OUTSIDE = ("14:20", "14:21", "14:59", "16:21", "17:00", "17:20", "18:30", "20:21", "20:59", "22:00", "22:20", "23:30", "03:00")

    def test_a_claims_at_any_time(self):
        for hhmm in self.FORMER_A_BLOCK + self.FORMER_OUTSIDE:
            with self.subTest(hhmm=hhmm):
                self.assertClaimed(self.run_sm("23A", at(hhmm)))

    def test_b_claims_at_any_time_including_former_a_blocks(self):
        for hhmm in self.FORMER_A_BLOCK + self.FORMER_OUTSIDE:
            with self.subTest(hhmm=hhmm):
                self.assertClaimed(self.run_sm("23B", at(hhmm)), tag="23B")

    def test_no_a_block_text_in_any_refusal(self):
        for tag, hhmm in (("23A", "18:10"), ("23B", "18:10"), ("23A", "23:10"), ("23B", "17:21")):
            with self.subTest(tag=tag, hhmm=hhmm):
                p = self.run_sm(tag, at(hhmm))
                self.assertRefused(p, text="DEPLOY slot")
                self.assertNotIn("A block", p.stdout + p.stderr)

    def test_other_live_claim_still_blocks_at_former_a_times(self):
        cm = [c(1, at("15:20"), "CLAIM 23A #400 until 2026-11-26T16:00Z")]
        self.assertRefused(self.run_sm("23B", at("15:30"), cm), text="OTHER LIVE")
        cm = [c(1, at("21:20"), "CLAIM 23B #400 until 2026-11-26T22:00Z")]
        self.assertRefused(self.run_sm("23A", at("21:30"), cm), text="OTHER LIVE")
        cm = [c(1, at("17:00"), "CLAIM 23A #400 until 2026-11-26T17:40Z")]
        self.assertRefused(self.run_sm("23B", at("17:10"), cm), text="OTHER LIVE")

    def test_claim_ok_once_other_claim_released_at_former_a_time(self):
        cm = [c(1, at("15:20"), "CLAIM 23A #400 until 2026-11-26T16:00Z"), c(2, at("15:25"), "RELEASE 23A #400 merged abc1234")]
        self.assertClaimed(self.run_sm("23B", at("15:30"), cm), tag="23B")
        cm = [c(1, at("21:20"), "CLAIM 23B #400 until 2026-11-26T22:00Z"), c(2, at("21:25"), "RELEASE 23B #400 merged abc1234")]
        self.assertClaimed(self.run_sm("23A", at("21:30"), cm))

    def test_allow_window_is_obsolete_and_ignored(self):
        # still accepted (old commands keep working), any value, never required, never changes an outcome
        for val in ("4242", "yes", ""):
            with self.subTest(val=val):
                self.assertClaimed(self.run_sm("23B", at("15:30"), extra={"ALLOW_WINDOW": val}), tag="23B")
                self.assertClaimed(self.run_sm("23A", at("14:00"), extra={"ALLOW_WINDOW": val}))
                self.assertRefused(self.run_sm("23B", at("18:10"), extra={"ALLOW_WINDOW": val}), text="DEPLOY slot")
                self.assertRefused(self.run_sm("23A", at("18:10"), extra={"ALLOW_WINDOW": val}), text="DEPLOY slot")
        cm = [c(1, at("15:20"), "CLAIM 23A #400 until 2026-11-26T16:00Z")]
        self.assertRefused(self.run_sm("23B", at("15:30"), cm, extra={"ALLOW_WINDOW": "4242"}), text="OTHER LIVE")


class DeploySlots(Harness):
    def test_b_refused(self):
        for hhmm in ("17:21", "18:00", "18:29", "22:21", "23:00", "23:29"):
            with self.subTest(hhmm=hhmm):
                self.assertRefused(self.run_sm("23B", at(hhmm)), text="DEPLOY slot")

    def test_a_refused(self):
        # v1.5: A is no longer limited to its blocks, but a window touching a DEPLOY slot is still refused (with or without ALLOW_WINDOW)
        for hhmm in ("17:21", "18:00", "18:29", "22:21", "23:00", "23:29", "23:10"):
            with self.subTest(hhmm=hhmm):
                self.assertRefused(self.run_sm("23A", at(hhmm)), text="DEPLOY slot")
                self.assertRefused(self.run_sm("23A", at(hhmm), extra={"ALLOW_WINDOW": "4242"}), text="DEPLOY slot")

    def test_slot_edges_are_half_open(self):
        # window [now, now+40m) vs slot [18:00, 18:30): 17:20 ends exactly at the slot start (ok); 18:30 starts at its end (ok)
        for tag in ("23A", "23B"):
            for hhmm in ("17:20", "18:30", "22:20", "23:30"):
                with self.subTest(tag=tag, hhmm=hhmm):
                    self.assertClaimed(self.run_sm(tag, at(hhmm)), tag=tag)

    def test_slot_across_midnight_boundary(self):
        # 23B at 22:51 → window ends 23:31, touching the 23:00 slot of the same day
        self.assertRefused(self.run_sm("23B", at("22:51")), text="DEPLOY slot")


class LiveClaims(Harness):
    def test_other_session_claim_live(self):
        cm = [c(1, at("16:50"), "CLAIM 23A #400 until 2026-11-26T17:30Z")]
        self.assertRefused(self.run_sm("23B", at("17:00"), cm), text="OTHER LIVE")

    def test_other_session_claim_released(self):
        cm = [c(1, at("16:50"), "CLAIM 23A #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), "RELEASE 23A #400 merged abc1234")]
        self.assertClaimed(self.run_sm("23B", at("17:00"), cm), tag="23B")

    def test_release_of_other_pr_does_not_end_claim(self):
        cm = [c(1, at("16:50"), "CLAIM 23A #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), "RELEASE 23A #401 merged")]
        self.assertRefused(self.run_sm("23B", at("17:00"), cm), text="OTHER LIVE")

    def test_other_session_claim_expired(self):
        cm = [c(1, at("16:00"), "CLAIM 23A #400 until 2026-11-26T16:40Z")]
        self.assertClaimed(self.run_sm("23B", at("17:00"), cm), tag="23B")

    def test_b_claim_blocks_a(self):
        cm = [c(1, at("14:50"), "CLAIM 23B #400 until 15:30Z")]
        self.assertRefused(self.run_sm("23A", at("15:10"), cm), text="OTHER LIVE")

    def test_own_claim_ignored(self):
        cm = [c(1, at("14:50"), "CLAIM 23A #400 until 15:30Z")]
        self.assertClaimed(self.run_sm("23A", at("15:10"), cm))

    def test_jon_deploy_live(self):
        cm = [c(1, at("16:55"), "DEPLOY Jon abc1234 until 2026-11-26T17:45Z")]
        self.assertRefused(self.run_sm("23B", at("17:00"), cm), text="OTHER LIVE")

    def test_untagged_lines_fail_closed(self):
        for body in ("CLAIM #400 until 2026-11-26T17:30Z", "CLAIM someone #400 until 2026-11-26T17:30Z",
                     "DEPLOY abc1234 until 2026-11-26T17:30Z", "CLAIM 23D #400"):   # v2.4.1: 23C is a tag now
            with self.subTest(body=body):
                self.assertRefused(self.run_sm("23B", at("17:00"), [c(1, at("16:55"), body)]), text="OTHER LIVE")

    def test_untagged_release_releases_nothing(self):
        cm = [c(1, at("16:50"), "CLAIM 23A #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), "RELEASE #400 merged")]
        self.assertRefused(self.run_sm("23B", at("17:00"), cm), text="OTHER LIVE")

    def test_unparsable_until_lives_120_min(self):
        cm = [c(1, at("12:00"), "CLAIM 23A #400 until later")]
        self.assertRefused(self.run_sm("23B", at("13:59"), cm), text="OTHER LIVE")
        self.assertClaimed(self.run_sm("23B", at("14:01"), cm), tag="23B")


class UnreadNotes(Harness):
    def test_note_blocks(self):
        for head in ("NOTE", "PROTOCOL", "QUEUE", "note", "**NOTE**", "> QUEUE:"):
            with self.subTest(head=head):
                cm = [c(77, at("16:00"), f"{head} 23B please read\nmore text")]
                p = self.run_sm("23A", at("16:10"), cm)
                self.assertRefused(p, rc=13)
                self.assertIn(f"77 {head} 23B please read", p.stdout)

    def test_ack_clears(self):
        cm = [c(77, at("16:00"), "NOTE 23B please read"), c(78, at("16:05"), "ACK 23A 77")]
        self.assertClaimed(self.run_sm("23A", at("16:10"), cm))

    def test_ack_list_and_other_line(self):
        cm = [c(77, at("16:00"), "PROTOCOL 23B new times"), c(78, at("16:05"), "context\nACK 23A 12,77,90\n")]
        self.assertClaimed(self.run_sm("23A", at("16:10"), cm))

    def test_ack_of_another_id_does_not_clear(self):
        cm = [c(77, at("16:00"), "NOTE 23B please read"), c(78, at("16:05"), "ACK 23A 7,770")]
        p = self.run_sm("23A", at("16:10"), cm)
        self.assertRefused(p, rc=13)
        self.assertIn("77 NOTE 23B please read", p.stdout)

    def test_ack_by_other_session_does_not_clear(self):
        cm = [c(77, at("16:00"), "NOTE Jon read this"), c(78, at("16:05"), "ACK 23B 77")]
        self.assertRefused(self.run_sm("23A", at("16:10"), cm), rc=13)

    def test_own_note_not_required(self):
        for body in ("NOTE 23A for the other side", "QUEUE 23A #500 #501", "**NOTE** 23A hold"):
            with self.subTest(body=body):
                self.assertClaimed(self.run_sm("23A", at("16:10"), [c(77, at("16:00"), body)]))

    def test_own_tag_with_punctuation_not_exempt(self):
        for body in ("NOTE 23B: please hold", "NOTE 23B, hold", "NOTE (23B) hold"):
            with self.subTest(body=body):
                p = self.run_sm("23B", at("17:10"), [c(77, at("17:00"), body)])
                self.assertRefused(p, rc=13)
                self.assertIn("77 " + body, p.stdout)

    def test_other_note_while_own_acked(self):
        cm = [c(77, at("16:00"), "NOTE 23B one"), c(79, at("16:01"), "QUEUE Jon two"), c(78, at("16:05"), "ACK 23A 77")]
        p = self.run_sm("23A", at("16:10"), cm)
        self.assertRefused(p, rc=13)
        self.assertIn("79 QUEUE Jon two", p.stdout)
        self.assertNotIn("77 NOTE", p.stdout)

    def test_non_note_lines_ignored(self):
        cm = [c(77, at("16:00"), "NOTES are below"), c(78, at("16:00"), "Context: NOTE 23B inside"), c(79, at("16:00"), "RELEASE 23B #1 merged")]
        self.assertClaimed(self.run_sm("23A", at("16:10"), cm))

    def test_ack_since_cutoff(self):
        cm = [c(77, at("15:00"), "NOTE 23B old")]
        self.assertRefused(self.run_sm("23A", at("16:10"), cm), rc=13)
        self.assertClaimed(self.run_sm("23A", at("16:10"), cm, extra={"ACK_SINCE": "2026-11-26T15:30:00Z"}))
        self.assertRefused(self.run_sm("23A", at("16:10"), cm, extra={"ACK_SINCE": "2026-11-26T15:00:00Z"}), rc=13)

    def test_two_page_window(self):
        filler = [c(2000 + i, at("10:00") + i, f"chatter {i}") for i in range(250)]
        old = list(filler)
        old[10] = c(77, at("10:00") + 10, "NOTE 23B on page 1")  # page 1 of 3: outside the last two pages
        self.assertClaimed(self.run_sm("23A", at("16:10"), old))
        recent = list(filler)
        recent[110] = c(77, at("10:00") + 110, "NOTE 23B on page 2")
        self.assertRefused(self.run_sm("23A", at("16:10"), recent), rc=13)

    def test_note_blocks_b_too(self):
        cm = [c(77, at("16:00"), "NOTE 23A merges paused")]
        self.assertRefused(self.run_sm("23B", at("17:10"), cm), rc=13)
        self.assertClaimed(self.run_sm("23B", at("17:10"), cm + [c(78, at("16:30"), "ACK 23B 77")]), tag="23B")


OTHER = {"user": {"login": "someone-else"}}


class Author414(Harness):
    """v2.7: only #414 comments by AUTHORS_414 are protocol lines, on every path; a comment without an author makes #414 unreadable."""

    def go(self, *cm, tag="23A", **kw):
        return self.run_sm(tag, at("16:10"), list(cm), **kw)

    def test_note_and_claim_by_another_login_are_ignored(self):
        for body in ("NOTE 23B hold", "PROTOCOL new rules", "QUEUE Jon #9", "CLAIM 23B #9 until 2099-01-01T00:00Z", "CLAIM #9 until 16:40Z",
                     "DEPLOY Jon abc1234 until 16:40Z"):
            with self.subTest(body=body):
                p = self.go(c(77, at("16:00"), body, **OTHER))
                self.assertClaimed(p)
                self.assertNotIn(body, p.stdout + p.stderr)
                self.assertRefused(self.go(c(77, at("16:00"), body)), rc=3 if body[0] in "CD" else 13)   # the owner's line still counts

    def test_release_by_another_login_does_not_end_a_claim(self):
        for claim, rel in (("CLAIM 23B #9 until 16:40Z", "RELEASE 23B #9 merged abc1234"), ("DEPLOY Jon abc1234 until 16:40Z", "RELEASE DEPLOY Jon abc1234")):
            with self.subTest(claim=claim):
                self.assertRefused(self.go(c(77, at("16:00"), claim), c(78, at("16:05"), rel, **OTHER)), text="OTHER LIVE: " + claim)
                self.assertClaimed(self.go(c(77, at("16:00"), claim), c(78, at("16:05"), rel)))

    def test_ack_by_another_login_does_not_clear_a_note(self):
        note = c(77, at("16:00"), "NOTE 23B please read")
        self.assertRefused(self.go(note, c(78, at("16:05"), "ACK 23A 77", **OTHER)), rc=13, text="77 NOTE 23B please read")
        self.assertClaimed(self.go(note, c(78, at("16:05"), "ACK 23A 77")))

    def test_mainci_record_by_another_login_is_ignored(self):
        red, green = (f"MAINCI 23B {'c' * 40} {x} 12" for x in ("RED", "green"))
        self.assertClaimed(self.go(c(77, at("16:00"), red, **OTHER)))
        self.assertRefused(self.go(c(77, at("16:00"), red), c(78, at("16:05"), green, **OTHER)), rc=15)
        self.assertClaimed(self.go(c(77, at("16:00"), red), c(78, at("16:05"), green)))

    def test_ack_subcommand_refuses_another_logins_note(self):
        p = self.go(c(77, at("16:00"), "NOTE 23B one", **OTHER), args=["ack", "77"])
        self.assertEqual((p.returncode, self.posts), (2, []), p.stdout + p.stderr)

    def test_race_reads_after_the_claim_are_filtered(self):
        # inject_on_post adds a comment right after our CLAIM: the owner's claim takes the window, another login's does not
        late = "CLAIM 23B #9 until 16:40Z"
        self.assertEqual(self.go(inject_on_post=late).returncode, 3)
        self.assertClaimed(self.go(inject_on_post=late, inject_user=OTHER["user"]))

    def test_post_read_back_ignores_another_login(self):
        # the first ACK post answers 502 after it was stored; the read-back finds our line, never a copy by another login
        note = c(77, at("16:00"), "NOTE 23B one")
        self.assertEqual(self.go(note, args=["ack", "77"], post_5xx_once=True).returncode, 0)
        self.assertEqual(self.posts, ["ACK 23A 77"])
        self.go(note, c(78, at("16:05"), "ACK 23A 77", **OTHER), args=["ack", "77"], post_5xx_once=True, post_5xx_drop=True)
        self.assertEqual(self.posts, ["ACK 23A 77"])   # posted again: the other login's copy is not ours

    def test_missing_author_is_unreadable(self):
        for user in (None, {}, {"login": None}, {"login": 7}, "JDC000000", []):
            for n in (1, 150):   # on the last page, and on the page before it
                with self.subTest(user=user, n=n):
                    cm = [c(77, at("16:00"), "chatter", user=user)] + [c(2000 + i, at("16:01"), "chatter") for i in range(n - 1)]
                    self.assertRefused(self.go(*cm), rc=11, text="cannot read #414")
        cm = c(77, at("16:00"), "NOTE 23B one", user=None)
        self.assertEqual(self.go(cm, args=["ack", "77"]).returncode, 11)
        self.assertEqual(self.posts, [])

    def test_login_match_is_exact(self):
        for login in ("jdc000000", "JDC0000000", "JDC00000", "xJDC000000", "JDC000000 ", ""):
            with self.subTest(login=login):
                self.assertClaimed(self.go(c(77, at("16:00"), "NOTE 23B hold", user={"login": login})))

    def test_other_logins_do_not_shorten_the_window(self):
        chat = [c(5000 + i, at("16:01"), f"chatter {i}", **OTHER) for i in range(350)]
        old = [c(2000 + i, at("10:00") + i, f"ours {i}") for i in range(149)]
        for body, rc in (("NOTE 23B read this", 13), ("CLAIM 23B #9 until 16:40Z", 3)):
            with self.subTest(body=body):
                self.assertRefused(self.go(*old, c(77, at("16:00"), body), *chat), rc=rc)
                self.assertRefused(self.go(*old[:49], c(77, at("16:00"), body), *chat), rc=rc)   # as far back as page 1
        self.assertClaimed(self.go(*old, *chat))
        many = [c(5000 + i, at("16:01"), "chatter", **OTHER) for i in range(1300)]
        self.assertRefused(self.go(*old, *many), rc=11, text="too few comments")

    def test_read_back_goes_past_our_newest_comment(self):
        chat = [c(5000 + i, at("16:01"), "chatter", **OTHER) for i in range(100)]
        cm = [c(77, at("16:00"), "NOTE 23B read this"), *chat, c(78, at("16:02"), "INFO 23B x"), *chat, *chat[:20]]
        self.assertRefused(self.go(*cm), rc=13)

    def test_two_reads_when_every_comment_is_ours(self):
        self.go(*[c(2000 + i, at("10:00") + i, f"ours {i}") for i in range(301)], c(77, at("16:00"), "NOTE 23B read this"))
        reads = [p for m, p in self.st["calls"] if m == "GET" and "issues/414/comments" in p]
        self.assertEqual([p.split("&page=")[1] for p in reads], ["3", "4"])

    def test_post_under_another_login_is_a_failed_post(self):
        p = self.go(post_login="someone-else")
        self.assertEqual(p.returncode, 11, p.stdout + p.stderr)
        self.assertIn("counts for no session", p.stderr)
        self.assertEqual(len(self.posts), 1)   # no retry: one CLAIM line, no RELEASE

    def test_author_list_is_the_owner_only(self):
        src = open(SCRIPT).read()
        self.assertEqual([x.split("#")[0].strip() for x in src.splitlines() if x.startswith("AUTHORS_414=")], ["AUTHORS_414='[\"JDC000000\"]'"])


NOTES = [c(77, at("16:00"), "NOTE 23B one"), c(79, at("16:01"), "**QUEUE** Jon two"), c(80, at("16:02"), "CLAIM 23B #9 until 16:40Z"),
         c(81, at("16:03"), "plain chatter\nNOTE on line 2")]


class AckSubcommand(Harness):
    def test_posts_one_line(self):
        p = self.run_sm("23A", at("16:10"), NOTES, args=["ack", "77", "79", "77"])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, ["ACK 23A 77,79"])

    def test_bad_id(self):
        for argv in (["ack"], ["ack", "77x"], ["ack", "-1"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_sm("23A", at("16:10"), args=argv).returncode, 2)
                self.assertEqual(self.posts, [])

    def test_5xx_read_back_no_double_post(self):
        p = self.run_sm("23B", at("16:10"), NOTES, args=["ack", "77"], post_5xx_once=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, ["ACK 23B 77"])

    def test_real_id_ok_unknown_and_non_note_refused(self):
        self.assertEqual(self.run_sm("23A", at("16:10"), NOTES, args=["ack", "79"]).returncode, 0)
        self.assertEqual(self.posts, ["ACK 23A 79"])
        for argv in (["ack", "4242"], ["ack", "80"], ["ack", "81"], ["ack", "77", "80"], ["ack", "77", "4242"]):
            with self.subTest(argv=argv):
                p = self.run_sm("23A", at("16:10"), NOTES, args=argv)
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
                self.assertIn("nothing posted", p.stdout)
                self.assertEqual(self.posts, [])

    def test_id_outside_two_page_window_refused(self):
        cm = [c(2000 + i, at("10:00") + i, f"chatter {i}") for i in range(250)]
        cm[10] = c(77, at("10:00") + 10, "NOTE 23B on page 1")
        self.assertEqual(self.run_sm("23A", at("16:10"), cm, args=["ack", "77"]).returncode, 2)
        self.assertEqual(self.posts, [])

    def test_ack_then_claim(self):
        cm = [c(77, at("16:00"), "NOTE 23B please read")]
        self.run_sm("23A", at("16:05"), cm, args=["ack", "77"])
        self.assertClaimed(self.run_sm("23A", at("16:10"), self.st["comments"]))


class AbandonInfo(Harness):
    def test_race_posts_info_not_note(self):
        # another session's claim appears right after ours: the trap posts INFO (not a RELEASE, not a NOTE)
        p = self.run_sm("23B", at("17:00"), inject_on_post="CLAIM 23A #400 until 2026-11-26T17:40Z")
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertIn("race:", p.stdout)
        self.assertEqual(self.posts[-1], "INFO 23B #500 window abandoned (another session's claim is live; this is not a RELEASE)")
        self.assertFalse(any(x.startswith(("NOTE", "RELEASE")) for x in self.posts), self.posts)
        later = [x for x in self.st["comments"] if not x["body"].startswith("CLAIM")]
        self.assertClaimed(self.run_sm("23A", at("16:00"), later))

    def test_info_line_needs_no_ack_and_cannot_be_acked(self):
        cm = [c(77, at("16:00"), "INFO 23B #9 window abandoned (another session's claim is live; this is not a RELEASE)")]
        self.assertClaimed(self.run_sm("23A", at("16:10"), cm))
        self.assertEqual(self.run_sm("23A", at("16:10"), cm, args=["ack", "77"]).returncode, 2)


class UndraftOrder(Harness):
    def test_undraft_once_before_update_branch(self):
        p = self.run_sm("23A", at("15:00"), ready_ok=True)
        self.assertEqual(p.returncode, 5, p.stdout + p.stderr)
        calls = [f"{m} {x}" for m, x in self.st["calls"]]
        rd = [i for i, x in enumerate(calls) if x == "POST repos/JDC000000/stem-loops/pulls/500/ccr/ready_for_review"]
        ub = [i for i, x in enumerate(calls) if x == "PUT repos/JDC000000/stem-loops/pulls/500/update-branch"]
        self.assertEqual(len(rd), 1, calls)
        self.assertEqual(len(ub), 1, calls)
        self.assertLess(rd[0], ub[0])
        self.assertEqual(self.posts[-1], "RELEASE 23A #500 not merged (update-branch)")


class TailBase(Harness):
    """End-to-end past the un-draft: B session at 17:00Z on 2026-11-26 (claim window 17:00-17:40Z)."""
    NOW = at("17:00")
    PR_TAIL = ["VERDICT body r1", "VERDICT body r2"]

    def go(self, extra=None, **st):
        # v2.0: these tests keep the foreground main-CI watch (MAINCI_WATCH=fg); BackgroundWatch covers the default
        for ext in (".merged", ".gate.log", ".gate.mode", ".git.log", ".dry2", ".dry2rc", ".sleep.log"):  # each go() starts unmerged
            if os.path.exists(self.state + ext):
                os.remove(self.state + ext)
        return self.run_sm("23B", self.NOW, tail=True, extra={"MAINCI_WATCH": "fg", **(extra or {})}, **st)


class Tail(TailBase):

    def test_happy_path(self):
        p = self.go()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts[0][:20], "CLAIM 23B #500 until")
        self.assertEqual(self.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
        self.assertEqual(self.posts[-1], "MAINCI 23B " + "b" * 40 + " green 12")
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 2, gl)
        self.assertTrue(gl[0].startswith("DRY_RUN=1 JON_ROW=95 JON_PR=500 500 "), gl)
        self.assertTrue(gl[1].startswith("DRY_RUN= JON_ROW=95 JON_PR=500 500 "), gl)  # exactly one real run
        self.assertIn(SHA, gl[1])
        pr = self.st.get("pr_posts", [])
        self.assertEqual(len(pr), 3, pr)
        self.assertEqual(pr[0], open(self.rv1).read())
        self.assertEqual(pr[1], open(self.rv2).read())
        self.assertEqual(pr[2], "```\nDRY_RUN fail=0 (no merge)\n```\n")
        git = self.side(".git.log")
        self.assertTrue(any(" fetch " in f" {x} " for x in git) and any("checkout" in x for x in git), git)

    def test_unread_note_between_claim_and_gate(self):
        p = self.go(inject_on_pr_ci="NOTE 23A hold merges")
        self.assertEqual(p.returncode, 13, p.stdout + p.stderr)
        self.assertIn("NOTE 23A hold merges", p.stdout)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (unread #414 note)")
        self.assertEqual(self.side(".git.log"), [])
        self.assertEqual(self.side(".gate.log"), [])

    def test_own_claim_expiring_at_pre_gate(self):
        p = self.go(advance_on_pr_ci=39 * 60)  # now 17:39, claim until 17:40
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (own claim expiring; re-claim)")
        self.assertEqual(self.side(".git.log"), [])

    def test_deploy_slot_at_pre_gate(self):
        # clock jumps into the 18:00Z DEPLOY slot (claim also expired): refused before any git call
        p = self.go(advance_on_pr_ci=65 * 60)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertTrue(self.posts[-1].startswith("RELEASE 23B #500 not merged ("), self.posts)
        self.assertEqual(self.side(".git.log"), [])

    # R7 fable R7-1: the three merge-through-refusal survivors (M325, M327, M330, M331, M332, M023, M024)
    def test_window_taken_under_the_claim_exits_3(self):   # line 409
        p = self.go(inject_on_pr_ci="CLAIM 23A #9 until 17:50Z")
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr); self.assertFalse(os.path.exists(self.state + ".merged")); self.assertTrue(self.posts[-1].startswith("INFO 23B #500 window abandoned"), self.posts)

    def test_freeze_starting_under_the_claim_exits_3(self):   # line 411
        p = self.run_sm("23B", ts("2026-11-30T00:50:00Z"), tail=True, extra={"MAINCI_WATCH": "fg"}, advance_on_pr_ci=20 * 60)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr); self.assertFalse(os.path.exists(self.state + ".merged")); self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (freeze)")

    def test_ruleset_only_check_is_required(self):   # lines 148-149
        p = self.go(rules_contexts=["Extra gate"])
        self.assertEqual(p.returncode, 6, p.stdout + p.stderr); self.assertFalse(os.path.exists(self.state + ".merged"))

    def test_window_recheck_protocol_expired_at_pre_gate(self):
        # claim at 23:35Z on 01-14 (valid to 01-15T00:00Z, v2.3.2), until 00:15Z; at the pre-gate re-check it is 00:05Z: the claim is not
        # expiring (00:13Z cut-off) but the protocol is: only the pre-gate window re-check refuses
        p = self.run_sm("23B", ts("2027-01-14T23:35:00Z"), files=["docs/x.md"], tail=True, advance_on_pr_ci=30 * 60)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertTrue(self.posts[-1].startswith("RELEASE 23B #500 not merged (now: PROTOCOL 2026-11-28 expired"), self.posts)
        self.assertEqual(self.side(".git.log"), [])

    def test_gate_fetch_fails(self):
        open(self.state + ".fetchfail", "w").close()
        p = self.go()
        self.assertEqual(p.returncode, 7, p.stdout + p.stderr)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (gate fetch failed)")
        self.assertEqual(self.side(".gate.log"), [])

    def test_dry_run_not_clean(self):
        for text, rc in (("DRY_RUN fail=1 (no merge)\n", 1), ("DRY_RUN fail=1 (no merge)\n", 0), ("FAIL: x\nDRY_RUN\n", 0),
                         ("DRY_RUN fail=0 (no merge)\n", 1), ("DRY_RUN fail=01 (no merge)\n", 0), ("x DRY_RUN fail=0 (no merge)\n", 0), ("", 0)):
            with self.subTest(text=text, rc=rc):
                for ext in (".merged", ".gate.log", ".git.log"):
                    if os.path.exists(self.state + ext):
                        os.remove(self.state + ext)
                self.set_dry(text, rc)
                p = self.go()
                self.assertEqual(p.returncode, 7, p.stdout + p.stderr)
                self.assertTrue(self.posts[-1].startswith("RELEASE 23B #500 not merged (DRY_RUN"), self.posts)
                self.assertEqual(len(self.side(".gate.log")), 1)  # no real run
                self.assertEqual(self.st.get("pr_posts", []), [])

    def test_main_ci_red(self):
        p = self.go(main_ci="red")
        self.assertEqual(p.returncode, 9, p.stdout + p.stderr)
        self.assertIn("MAIN RED", p.stdout)
        self.assertEqual(self.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
        self.assertTrue(self.posts[-1].startswith("MAINCI 23B " + "b" * 40 + " RED"), self.posts)

    def test_main_ci_unknown(self):
        p = self.go(main_ci="unknown")
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        # CI watch = CI_WATCH_SECS (2400) / 20 = 120 polls, then one final read: 121 check-run reads of the merge commit
        polls = [x for x in self.st["calls"] if x[1].startswith("repos/JDC000000/stem-loops/commits/" + "b" * 40 + "/check-runs")]
        self.assertEqual(len(polls), 121, len(polls))

    def test_release_post_fails_after_merge(self):
        p = self.go(fail_release_post=True)
        self.assertEqual(p.returncode, 12, p.stdout + p.stderr)
        self.assertIn("RELEASE POST FAILED", p.stdout)
        self.assertIn("RELEASE 23B #500 merged bbbbbbb", self.st.get("release_attempts", []))
        self.assertEqual(len(self.side(".gate.log")), 2)

    def test_pr_ci_red(self):
        p = self.go(pr_ci="red")
        self.assertEqual(p.returncode, 6, p.stdout + p.stderr)
        self.assertEqual(self.side(".git.log"), [])


class Freeze(Harness):
    # v1.4 (Jon, LEDGER-25A row 69): the freeze ends early, at 2026-11-30T17:00Z (Mon 10:00 Vancouver): frozen in [11-30T01:00Z, 11-30T17:00Z).
    # Frozen times are chosen so the freeze is the ONLY possible refusal (protocol_block checks window_bad before frozen()):
    #   B 11-30T02:00Z (window 02:00-02:40Z touches no DEPLOY slot); A 11-30T15:00Z (window 15:00-15:40Z touches no DEPLOY slot).
    FROZEN_B = ts("2026-11-30T02:00:00Z")
    FROZEN_A = ts("2026-11-30T15:00:00Z")
    FREEZE_END_TS = ts("2026-11-30T17:00:00Z")

    def test_apps_frozen_for_both(self):
        self.assertRefused(self.run_sm("23B", self.FROZEN_B), text="freeze")
        self.assertRefused(self.run_sm("23A", self.FROZEN_A), text="freeze")

    def test_no_frozen_files_not_frozen(self):
        # v1.3 (audit F-V1 ii): packages/** and root lockfiles are frozen too; docs/scripts-only PRs still are not
        self.assertClaimed(self.run_sm("23B", self.FROZEN_B, files=["docs/x.md"]), tag="23B")
        self.assertClaimed(self.run_sm("23A", self.FROZEN_A, files=["scripts/x.sh"]))

    def test_packages_only_frozen(self):
        # web imports @stem-loops/types (apps/web/package.json), so a packages/** merge ships a changed web build
        self.assertRefused(self.run_sm("23B", self.FROZEN_B, files=["packages/types/src/generated.ts"]), text="freeze")
        self.assertRefused(self.run_sm("23A", self.FROZEN_A, files=["docs/x.md", "packages/ui/a.ts"]), text="freeze")

    def test_root_lockfile_only_frozen(self):
        for lf in ("pnpm-lock.yaml", "package-lock.json", "yarn.lock", "uv.lock", "poetry.lock", "requirements.txt",
                   "requirements-dev.txt"):
            with self.subTest(lf=lf):
                self.assertRefused(self.run_sm("23B", self.FROZEN_B, files=[lf]), text="freeze")

    def test_lookalikes_not_frozen(self):
        # the match is exact: a prefix must be a top-level directory, a lockfile must be at the repo root
        for f in ("packagesx/a.ts", "docs/packages/a.md", "docs/pnpm-lock.yaml", "pnpm-lock.yaml.bak", "scripts/requirements.txt",
                  "myapps/a.ts", "requirements.md"):
            with self.subTest(f=f):
                self.assertClaimed(self.run_sm("23B", self.FROZEN_B, files=[f]), tag="23B")

    def test_blocker_lifts_packages_and_lockfile_freeze(self):
        self.assertClaimed(self.run_sm("23B", self.FROZEN_B, files=["packages/types/a.ts", "pnpm-lock.yaml"],
                                       extra={"BLOCKER": "123"}), tag="23B")

    def test_packages_and_lockfile_open_outside_freeze(self):
        self.assertClaimed(self.run_sm("23B", ts("2026-11-30T00:59:59Z"), files=["packages/types/a.ts", "pnpm-lock.yaml"]), tag="23B")
        self.assertClaimed(self.run_sm("23B", self.FREEZE_END_TS, files=["packages/types/a.ts", "pnpm-lock.yaml"]), tag="23B")

    def test_blocker_lifts_freeze(self):
        self.assertClaimed(self.run_sm("23B", self.FROZEN_B, extra={"BLOCKER": "123"}), tag="23B")

    def test_freeze_boundary(self):
        # v1.2 (Jon L12): frozen from 01:00Z on 11-30 (Sun 18:00 Vancouver). 01:00:00Z is the first frozen second; 00:59:59Z is open.
        self.assertRefused(self.run_sm("23B", ts("2026-11-30T01:00:00Z")), text="freeze")
        self.assertClaimed(self.run_sm("23B", ts("2026-11-30T00:59:59Z"), files=["apps/a.ts"]), tag="23B")

    def test_old_freeze_start_now_open(self):
        # the v1.1 freeze start (11-27 23:00Z) no longer freezes: apps/** PRs can merge on Sat 11-28 (24B's batch)
        self.assertClaimed(self.run_sm("23B", ts("2026-11-27T23:30:00Z")), tag="23B")
        self.assertClaimed(self.run_sm("23B", at("17:00", "2026-11-28")), tag="23B")
        self.assertClaimed(self.run_sm("23A", at("15:00", "2026-11-29")))

    def test_files_listing_capped_fails_closed(self):
        many = [f"docs/{i}.md" for i in range(100)]
        self.assertRefused(self.run_sm("23B", self.FROZEN_B, files=many), text="freeze")

    def test_unreadable_listing_fails_closed(self):
        # the listing line this freeze widening rewrote: a failed call (jq error on a null filename) counts as frozen ...
        self.assertRefused(self.run_sm("23B", self.FROZEN_B, files=[None]), text="freeze")
        # ... and so does a call that exits 0 with a non-numeric answer (the numeric guard)
        for raw in ("", "null", "abc", "-1"):
            with self.subTest(raw=raw):
                self.assertRefused(self.run_sm("23B", self.FROZEN_B, files_raw=raw), text="freeze")

    def test_freeze_ends(self):
        # v1.4 (Jon, LEDGER-25A row 69): frozen in [11-30T01:00Z, 11-30T17:00Z). 17:00:00Z is the first open second; later days claim.
        self.assertRefused(self.run_sm("23B", ts("2026-11-30T16:00:00Z"), extra={"ALLOW_WINDOW": "1"}), text="freeze")
        # last frozen second (ALLOW_WINDOW is obsolete and ignored since v1.5; it must not matter here)
        self.assertRefused(self.run_sm("23B", ts("2026-11-30T16:59:59Z"), extra={"ALLOW_WINDOW": "1"}), text="freeze")
        self.assertClaimed(self.run_sm("23B", self.FREEZE_END_TS), tag="23B")  # first open second (a '-le' comparison would refuse here)
        self.assertClaimed(self.run_sm("23B", self.FREEZE_END_TS, extra={"ALLOW_WINDOW": "1"}), tag="23B")
        self.assertClaimed(self.run_sm("23B", ts("2026-11-30T17:00:01Z")), tag="23B")
        self.assertClaimed(self.run_sm("23B", at("17:00", "2026-12-01")), tag="23B")
        self.assertClaimed(self.run_sm("23A", at("15:00", "2026-12-01")))
        self.assertClaimed(self.run_sm("23B", at("17:00", "2026-12-02")), tag="23B")
        self.assertClaimed(self.run_sm("23A", at("15:00", "2026-12-02")))
        self.assertClaimed(self.run_sm("23B", ts("2026-12-03T00:59:59Z")), tag="23B")  # the old 12-03T01:00Z end no longer freezes

    def test_freeze_window_inside(self):
        self.assertRefused(self.run_sm("23B", ts("2026-11-30T12:00:00Z")), text="freeze")
        self.assertRefused(self.run_sm("23A", ts("2026-11-30T16:20:00Z")), text="freeze")  # last start whose window ends at the freeze end

    def test_protocol_expired(self):
        self.assertRefused(self.run_sm("23B", ts("2027-01-15T00:00:00Z"), files=["docs/x.md"]), text="expired")
        self.assertRefused(self.run_sm("23B", ts("2027-01-15T03:00:00Z"), files=["docs/x.md"]), text="PROTOCOL 2026-11-28 expired")
        self.assertClaimed(self.run_sm("23B", ts("2027-01-14T23:40:00Z"), files=["docs/x.md"]), tag="23B")
        self.assertClaimed(self.run_sm("23B", ts("2026-12-03T03:00:00Z"), files=["docs/x.md"]), tag="23B")  # old 12-03 expiry is gone
        self.assertClaimed(self.run_sm("23B", ts("2026-12-19T03:00:00Z"), files=["docs/x.md"]), tag="23B")  # v2.3.2: old 12-19 expiry is gone


class SharedFiles(Harness):
    """v1.1: a warning naming other open PRs that share a changed file; never a refusal (B session, 17:00Z on 11-26)."""
    NOW = at("17:00")

    def test_warns_and_still_claims(self):
        p = self.run_sm("23B", self.NOW, files=["apps/web/x.ts", "docs/a.md"], open_prs=[500, 501, 502, 503],
                        pr_files={"501": ["apps/web/x.ts", "docs/y.md"], "502": ["docs/z.md"], "503": ["docs/a.md", "apps/web/x.ts"]})
        self.assertClaimed(p, tag="23B")
        self.assertIn("WARNING: open PR #501 also changes: apps/web/x.ts", p.stdout)
        self.assertIn("WARNING: open PR #503 also changes: apps/web/x.ts docs/a.md", p.stdout)
        self.assertNotIn("#502", p.stdout)
        self.assertNotIn("#500 also", p.stdout)

    def test_no_overlap_no_warning(self):
        p = self.run_sm("23B", self.NOW, open_prs=[500, 502], pr_files={"502": ["docs/z.md"]})
        self.assertClaimed(p, tag="23B")
        self.assertNotIn("WARNING", p.stdout)

    def test_unreadable_listing_is_skipped_not_refused(self):
        p = self.run_sm("23B", self.NOW)  # stub refuses the open-PR listing
        self.assertClaimed(p, tag="23B")
        self.assertIn("WARN shared-file check skipped (open PRs unreadable)", p.stdout)

    def test_warning_before_unread_note_exit(self):
        p = self.run_sm("23B", self.NOW, comments=[c(7, at("16:00"), "NOTE 23A hold")], open_prs=[500, 501], pr_files={"501": ["apps/worker/x.py"]})
        self.assertRefused(p, rc=13)
        self.assertIn("WARNING: open PR #501 also changes: apps/worker/x.py", p.stdout)


C40, B40, E40 = "c" * 40, "b" * 40, "e" * 40


class MainGateClaim(Harness):
    """v2.0: every new claim reads the v3/main head and its check-runs on GitHub, plus MAINCI records (#414 lines, $BASE/mainci.log)."""
    NOW = at("15:00")

    def local(self, *lines):
        os.makedirs(os.path.join(self.tmp, "base"), exist_ok=True)
        with open(os.path.join(self.tmp, "base", "mainci.log"), "w") as f:
            f.write("".join(x + "\n" for x in lines))

    def test_github_red_refuses_claim(self):
        for kind in ("red", "red_partial"):
            with self.subTest(kind=kind):
                p = self.run_sm("23A", self.NOW, base_ci=kind)
                self.assertRefused(p, rc=15, text="MAIN RED")
                self.assertIn("ccccccc", p.stdout)

    def test_github_red_refuses_b_too(self):
        self.assertRefused(self.run_sm("23B", at("17:00"), base_ci="red"), rc=15)

    def test_pending_or_unreadable_ci_allows_claim(self):
        # fail closed at the MERGE step (exit 14), not at the claim: the claim is what lets the pipelined PR wait for main CI
        for kind in ("unknown", "few", "error"):
            with self.subTest(kind=kind):
                self.assertClaimed(self.run_sm("23A", self.NOW, base_ci=kind))

    def test_head_unreadable_refuses(self):
        self.assertRefused(self.run_sm("23A", self.NOW, fail_main_ref=True), rc=11, text="v3/main head unreadable")

    def test_414_red_record_for_head_refuses_even_if_github_green(self):
        for tag in ("23B", "23A", "Jon"):
            with self.subTest(tag=tag):
                cm = [c(70, at("14:00"), f"MAINCI {tag} {C40} RED failure")]
                self.assertRefused(self.run_sm("23A", self.NOW, cm), rc=15, text="MAINCI")

    def test_414_later_green_record_clears(self):
        cm = [c(70, at("14:00"), f"MAINCI 23B {C40} RED failure"), c(71, at("14:30"), f"MAINCI 23B {C40} green 12")]
        self.assertClaimed(self.run_sm("23A", self.NOW, cm))

    def test_414_red_older_sha_blocks_until_head_green(self):
        cm = [c(70, at("14:00"), f"MAINCI 23B {E40} RED failure")]
        self.assertRefused(self.run_sm("23A", self.NOW, cm, base_ci="unknown"), rc=15, text="eeeeeee")
        self.assertClaimed(self.run_sm("23A", self.NOW, cm, base_ci="green"))

    def test_local_red_record_refuses(self):
        self.local(f"{at('14:00')} {C40} RED failure")
        self.assertRefused(self.run_sm("23A", self.NOW), rc=15, text="MAINCI")

    def test_local_later_green_clears(self):
        self.local(f"{at('14:00')} {C40} RED failure", f"{at('14:10')} {C40} green 12")
        self.assertClaimed(self.run_sm("23A", self.NOW))

    def test_414_green_after_local_red_clears(self):
        # records from both sources are merged by time: the latest one for the head decides
        self.local(f"{at('14:00')} {C40} RED failure")
        self.assertClaimed(self.run_sm("23A", self.NOW, [c(71, at("14:30"), f"MAINCI 23B {C40} green 12")]))

    def test_mainci_lines_are_not_notes(self):
        cm = [c(70, at("14:00"), f"MAINCI 23B {E40} green 12")]
        self.assertClaimed(self.run_sm("23A", self.NOW, cm))
        self.assertEqual(self.run_sm("23A", self.NOW, cm, args=["ack", "70"]).returncode, 2)

    def test_redfix_waives_only_the_head(self):
        rv = 'Revert "x (#600)"'
        self.assertClaimed(self.run_sm("23A", self.NOW, base_ci="red", pr_title=rv, extra={"REDFIX": C40}))
        self.assertRefused(self.run_sm("23A", self.NOW, base_ci="red", pr_title=rv, extra={"REDFIX": E40}), rc=15)
        cm = [c(70, at("14:00"), f"MAINCI 23B {C40} RED failure")]
        self.assertClaimed(self.run_sm("23A", self.NOW, cm, pr_title="fix(main-red): y", extra={"REDFIX": C40}))

    def test_redfix_needs_fix_or_revert_title(self):
        for title in ("scripts: x", "fix(web): y", "revert x", " Revert x", "Reverts x", "fix(main): z"):
            with self.subTest(title=title):
                p = self.run_sm("23A", self.NOW, base_ci="red", pr_title=title, extra={"REDFIX": C40})
                self.assertRefused(p, rc=15, text="REDFIX refused")
        # the guard applies whenever REDFIX is set, even if main is green
        self.assertRefused(self.run_sm("23A", self.NOW, pr_title="scripts: x", extra={"REDFIX": C40}), rc=15, text="REDFIX refused")

    def test_redfix_title_unreadable(self):
        self.assertRefused(self.run_sm("23A", self.NOW, base_ci="red", extra={"REDFIX": C40}), rc=11, text="title unreadable")

    def test_redfix_must_be_full_sha(self):
        for v in ("ccccccc", "yes", C40.upper()):
            with self.subTest(v=v):
                self.assertEqual(self.run_sm("23A", self.NOW, base_ci="red", extra={"REDFIX": v}).returncode, 2)
                self.assertEqual(self.posts, [])

    def test_red_check_after_protocol_and_notes(self):
        # protocol refusals (here a DEPLOY slot) and unread notes keep their exit codes
        self.assertRefused(self.run_sm("23B", at("18:10"), base_ci="red"), rc=3, text="DEPLOY slot")
        self.assertRefused(self.run_sm("23A", self.NOW, [c(77, at("14:50"), "NOTE 23B x")], base_ci="red"), rc=13)


class MainGateMerge(TailBase):
    """v2.0: the merge step (under the live claim) waits for the v3/main head's CI; only green (or REDFIX on a red head) merges."""

    def assertNotMerged(self, p, rc, release_prefix):
        self.assertEqual(p.returncode, rc, p.stdout + p.stderr)
        self.assertTrue(self.posts[0].startswith("CLAIM 23B #500 until"), self.posts)
        self.assertTrue(self.posts[-1].startswith("RELEASE 23B #500 not merged (" + release_prefix), self.posts)
        self.assertEqual(self.side(".gate.log"), [])
        self.assertEqual(self.side(".git.log"), [])

    def test_pending_then_green_merges(self):
        p = self.go(base_ci_seq=["green", "unknown", "unknown", "green"])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.side(".gate.log")), 2)

    def test_pending_timeout_not_merged(self):
        p = self.go(base_ci_seq=["green", "unknown"])
        self.assertNotMerged(p, 14, "v3/main ccccccc CI not green")
        reads = [x for x in self.st["ci_reads"] if x == C40]
        # bounded by the own claim: (2400 s - 300 s) / 20 s = 105 polls after the claim-time read, plus that read
        self.assertLessEqual(len(reads), 108, len(reads))
        self.assertGreaterEqual(len(reads), 100, len(reads))

    def test_ci_unreadable_at_merge_step(self):
        self.assertNotMerged(self.go(base_ci_seq=["green", "error"], extra={"BASE_WAIT_SECS": "60"}), 14, "v3/main ccccccc CI not green")

    def test_base_turns_red(self):
        for kind in ("red", "red_partial"):
            with self.subTest(kind=kind):
                for ext in (".merged", ".gate.log", ".git.log"):
                    if os.path.exists(self.state + ext):
                        os.remove(self.state + ext)
                p = self.go(base_ci_seq=["green", kind])
                self.assertNotMerged(p, 15, "v3/main ccccccc RED")
                self.assertIn("MAIN RED", p.stdout)

    def test_red_record_posted_during_wait(self):
        p = self.go(inject_on_pr_ci=f"MAINCI 23A {C40} RED failure")
        self.assertNotMerged(p, 15, "v3/main ccccccc RED")

    def test_redfix_merges_onto_red_head(self):
        p = self.go(base_ci="red", pr_title='Revert "x"', extra={"REDFIX": C40})
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("REDFIX", p.stdout)
        self.assertEqual(len(self.side(".gate.log")), 2)

    def test_redfix_still_waits_for_complete_ci(self):
        self.assertNotMerged(self.go(base_ci="unknown", pr_title='Revert "x"', extra={"REDFIX": C40, "BASE_WAIT_SECS": "60"}), 14,
                             "v3/main ccccccc CI not green")

    def test_redfix_partial_red_not_waived(self):
        # v2.1 (R1 haiku #3): a red head with runs still in progress is not complete: REDFIX waits, then exit 14
        self.assertNotMerged(self.go(base_ci="red_partial", pr_title='Revert "x"', extra={"REDFIX": C40, "BASE_WAIT_SECS": "60"}), 14,
                             "v3/main ccccccc CI not complete for REDFIX")
        # ... and once it completes red, the waiver applies
        p = self.go(base_ci_seq=["red_partial", "red_partial", "red"], pr_title='Revert "x"', extra={"REDFIX": C40})
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def test_redfix_red_below_count_floor_is_not_complete(self):
        # the >=10-run floor also defines a COMPLETE red: 2 completed runs (all required names present) is still partial
        p = self.go(base_ci="two_red", rules_contexts=["Lint", "Browser journeys (real Chromium)"], pr_title='Revert "x"',
                    extra={"REDFIX": C40, "BASE_WAIT_SECS": "60"})
        self.assertNotMerged(p, 14, "v3/main ccccccc CI not complete for REDFIX")

    def test_redfix_other_sha_at_merge_step(self):
        # R1 sonnet surviving mutant: the merge-step waiver must compare REDFIX with the head, not just check it is set
        rv = 'Revert "x"'
        p = self.go(base_ci_seq=["green", "red"], pr_title=rv, extra={"REDFIX": E40})
        self.assertNotMerged(p, 15, "v3/main ccccccc RED")
        p = self.go(inject_on_pr_ci=f"MAINCI 23A {C40} RED failure", pr_title=rv, extra={"REDFIX": E40})
        self.assertNotMerged(p, 15, "v3/main ccccccc RED")

    def test_four_green_runs_do_not_pass(self):
        # R1 haiku #1: a count heuristic is not "green": 4 all-green runs, a missing required name, a skipped required check
        # v2.4: a SKIPPED required check of the ci.yml push run is BLOCK (RED, exit 15), no longer only "not green" (exit 14)
        for kind, rc, why in (("few", 14, "v3/main ccccccc CI not green"), ("no_browser", 14, "v3/main ccccccc CI not green"),
                              ("browser_skipped", 15, "v3/main ccccccc RED")):
            with self.subTest(kind=kind):
                for ext in (".merged", ".gate.log", ".git.log"):
                    if os.path.exists(self.state + ext):
                        os.remove(self.state + ext)
                self.assertNotMerged(self.go(base_ci_seq=["green", kind], extra={"BASE_WAIT_SECS": "60"}), rc, why)
        # PR CI uses the same rule (one kind only: each PR-CI timeout is a full 121-poll watch; CI step budget is 5 min)
        p = self.go(pr_ci="few")
        self.assertEqual(p.returncode, 6, p.stdout + p.stderr)
        self.assertEqual(self.side(".gate.log"), [])

    def test_count_floor_kept_when_ruleset_is_small(self):
        st = dict(rules_contexts=["Lint", "Browser journeys (real Chromium)"])
        self.assertNotMerged(self.go(base_ci_seq=["green", "two"], extra={"BASE_WAIT_SECS": "60"}, **st), 14, "v3/main ccccccc CI not green")
        self.assertEqual(self.go(**st).returncode, 0)

    def test_browser_journeys_required_even_if_ruleset_omits_it(self):
        p = self.go(base_ci_seq=["green", "no_browser"], rules_contexts=["Lint"], extra={"BASE_WAIT_SECS": "60"})
        self.assertNotMerged(p, 14, "v3/main ccccccc CI not green")

    def test_ruleset_unreadable_uses_named_fallback(self):
        self.assertEqual(self.go(fail_rules=True).returncode, 0)
        p = self.go(fail_rules=True, base_ci_seq=["green", "no_browser"], extra={"BASE_WAIT_SECS": "60"})
        self.assertNotMerged(p, 14, "v3/main ccccccc CI not green")

    def test_all_pages_read(self):
        self.assertEqual(self.go(base_ci="paged").returncode, 0)
        self.assertNotMerged(self.go(base_ci_seq=["green", "paged_red"]), 15, "v3/main ccccccc RED")

    def test_main_moves_before_real_gate(self):
        # R1 haiku #4 (TOCTOU): v3/main is re-read right before the real gate; a moved head RELEASEs + exit 14, no real run
        p = self.go(move_main_after_dry=True)
        self.assertEqual(p.returncode, 14, p.stdout + p.stderr)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (v3/main moved ccccccc → fffffff after the base gate; re-run)")
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 1, gl)
        self.assertTrue(gl[0].startswith("DRY_RUN=1 "), gl)
        self.assertFalse(os.path.exists(self.state + ".merged"))

    def test_behind_after_wait(self):
        self.assertNotMerged(self.go(behind_after_wait=1), 5, "behind v3/main")


class Prepare(Harness):
    """v2.0 `prepare <pr> <reviewed_sha>`: update-branch + wait for PR CI with no claim, no #414 read or post, no un-draft, no gate."""

    def prep(self, now=at("15:00"), args=None, **st):
        return self.run_sm("23A", now, args=args or ["prepare", "500", SHA], prep=True, **st)

    def assertQuiet(self):
        self.assertEqual(self.posts, [])
        self.assertFalse(any(m == "POST" for m, _ in self.st["calls"]), self.st["calls"])
        self.assertFalse(any("issues/414" in x for _, x in self.st["calls"]), self.st["calls"])
        self.assertEqual(self.side(".gate.log"), [])
        self.assertEqual(self.side(".git.log"), [])

    def test_up_to_date_green(self):
        p = self.prep()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("PREPARED #500 head " + "a" * 40, p.stdout)
        self.assertQuiet()
        self.assertFalse(any("update-branch" in x for _, x in self.st["calls"]))

    def test_behind_updates_then_waits(self):
        p = self.prep(behind=1)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("PREPARED #500 head " + "d" * 40, p.stdout)
        self.assertIn("d" * 40, self.st["ci_reads"])
        self.assertTrue(any(m == "PUT" and x.endswith("pulls/500/update-branch") for m, x in self.st["calls"]))
        self.assertFalse(any(m == "POST" for m, _ in self.st["calls"]))

    def test_head_is_reviewed_sha(self):
        self.assertEqual(self.prep(pr_head=SHA).returncode, 0)

    def test_pr_ci_not_green(self):
        for kind in ("red", "unknown"):
            with self.subTest(kind=kind):
                p = self.prep(pr_ci=kind)
                self.assertEqual(p.returncode, 6, p.stdout + p.stderr)
                self.assertQuiet()

    def test_update_branch_noop(self):
        p = self.prep(behind=1, ub_noop=True)
        self.assertEqual(p.returncode, 5, p.stdout + p.stderr)
        self.assertQuiet()

    def test_head_not_descendant_of_reviewed_sha(self):
        for status in ("diverged", "behind"):
            with self.subTest(status=status):
                p = self.prep(behind=1, rs_status=status)
                self.assertEqual(p.returncode, 5, p.stdout + p.stderr)
                self.assertIn("not the reviewed sha", p.stdout)
                self.assertFalse(any("update-branch" in x for _, x in self.st["calls"]))

    def test_needs_no_window_and_ignores_freeze(self):
        self.assertEqual(self.prep(now=at("03:00")).returncode, 0)
        self.assertEqual(self.prep(now=ts("2026-11-30T10:00:00Z")).returncode, 0)  # inside [FREEZE_AT, FREEZE_END) (v1.4)
        self.assertQuiet()

    def test_usage(self):
        for argv in (["prepare", "x", SHA], ["prepare", "500", SHA[:7]], ["prepare", "500"], ["prepare", "500", SHA, "extra"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.prep(args=argv).returncode, 2)
                self.assertEqual(self.posts, [])


class Watch(Harness):
    """v2.0 `watch <sha>`: waits for that commit's CI, appends "epoch sha STATE detail" to $BASE/mainci.log, posts one MAINCI line."""

    def w(self, **st):
        return self.run_sm("23A", at("15:00"), args=["watch", B40], **st)

    def local(self):
        p = os.path.join(self.tmp, "base", "mainci.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return f.read().splitlines()

    def test_green(self):
        p = self.w()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} green 12"])
        self.assertTrue(self.local()[-1].endswith(f" {B40} green 12"), self.local())

    def test_red_records_and_blocks_next_claim(self):
        p = self.w(main_ci="red")
        self.assertEqual(p.returncode, 9, p.stdout + p.stderr)
        self.assertIn("MAIN RED", p.stdout)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} RED failure,success"])
        self.assertIn(f" {B40} RED ", self.local()[-1])
        cm = self.st["comments"]
        # GitHub now says green (e.g. a runner-error job was re-run): the recorded RED still blocks, from #414 alone ...
        os.remove(os.path.join(self.tmp, "base", "mainci.log"))
        self.assertRefused(self.run_sm("23B", at("17:00"), cm, main_head=B40, main_ci="green"), rc=15)
        # ... and from the local record alone
        self.w(main_ci="red")
        self.assertRefused(self.run_sm("23B", at("17:00"), [], main_head=B40, main_ci="green"), rc=15)
        # a later watch that reads green clears it
        self.w(main_ci="green")
        self.assertClaimed(self.run_sm("23B", at("17:00"), cm + self.st["comments"][-1:], main_head=B40, main_ci="green"), tag="23B")

    def test_unknown(self):
        p = self.w(main_ci="unknown")
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(len(self.posts), 1, self.posts)  # v2.1 detail names the required checks not yet green
        self.assertEqual(self.posts[0], f"MAINCI 23A {B40} unknown 12 missing:Fixture_pipeline_(stub) prov:Fixture_pipeline_(stub)=missing")

    def test_usage(self):
        for argv in (["watch"], ["watch", "bbbbbbb"], ["watch", B40, "x"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_sm("23A", at("15:00"), args=argv).returncode, 2)
                self.assertEqual(self.posts, [])


FIX_1208 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "session_merge_main_1f3b2a2_2026-12-08.json")


class DeployChecksIgnored(Harness):
    """v2.3.1: check-runs of .github/workflows/deploy.yml runs (by check_suite.id → actions/runs path) are not CI; per name only the
    latest run by completed_at counts. Fixture: the real v3/main 1f3b2a2 check-runs + workflow runs read on 2026-12-08."""

    def setUp(self):
        super().setUp()
        with open(FIX_1208) as f:
            fx = json.load(f)
        self.cr, self.wr = fx["check_runs"], fx["workflow_runs"]
        self.cr = [dict(x, id=100 + i) for i, x in enumerate(self.cr)]   # v2.4: check-run ids (the recorded fixture has none)
        # v2.4: the recorded ci.yml run lacks the provenance fields; it is the push run on v3/main for the sha being judged ("@sha")
        self.wr = [dict(w, head_branch="v3/main", head_sha="@sha", status="completed", conclusion="success",
                        created_at="2026-12-08T16:55:00Z") if w["path"] == ".github/workflows/ci.yml" else w for w in self.wr]
        self.ci_suite = next(w["check_suite_id"] for w in self.wr if w["path"] == ".github/workflows/ci.yml")
        self.dep_suite = next(w["check_suite_id"] for w in self.wr if w["path"] == ".github/workflows/deploy.yml")

    def w(self, cr, wr=None, **st):
        return self.run_sm("23A", at("15:00"), args=["watch", B40], main_ci="fixture", cr_fixture=cr,
                           wr_fixture=self.wr if wr is None else wr, **st)

    def claim(self, cr, wr=None):
        return self.run_sm("23A", at("15:00"), base_ci="fixture", cr_fixture=cr, wr_fixture=self.wr if wr is None else wr)

    def ci_run(self, name, conclusion, completed_at, status="completed", suite=None, cid=10 ** 6):
        return {"id": cid, "name": name, "status": status, "conclusion": conclusion, "completed_at": completed_at,
                "check_suite": {"id": self.ci_suite if suite is None else suite}}

    def with_conclusion(self, name, conclusion):
        cr = [dict(x) for x in self.cr]
        hit = [x for x in cr if x["name"] == name and x["check_suite"]["id"] == self.ci_suite]
        self.assertEqual(len(hit), 1, name)
        hit[0]["conclusion"] = conclusion
        return cr

    def test_fixture_is_the_1208_case(self):
        bad = sorted({x["name"] for x in self.cr if x["conclusion"] == "failure"})
        self.assertEqual(bad, ["CI green gate (deployed SHA on v3/main)", "Deploy Web to Vercel"])
        self.assertEqual(len(self.wr), 6)

    def test_1208_main_is_green(self):
        p = self.w(self.cr)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} green 22"])   # 22 CI check-runs; the 20 deploy check-runs are not counted
        self.assertClaimed(self.claim(self.cr))                       # v2.3: exit 15 "MAIN RED … red-partial" here, forever

    def test_real_ci_failure_is_red(self):
        for name in ("Lint", "Browser journeys (real Chromium)", "Alphabet drift check", "Chord chip fit (real Chromium)"):
            with self.subTest(name=name):   # required, the gate's always-required one, and two non-required CI checks
                cr = self.with_conclusion(name, "failure")
                p = self.w(cr)
                self.assertEqual(p.returncode, 9, p.stdout + p.stderr)
                self.assertEqual(self.posts, [f"MAINCI 23A {B40} RED failure,skipped,success"])
                self.assertRefused(self.claim(cr), rc=15, text="MAIN RED")

    def test_cancelled_or_timed_out_ci_is_red(self):
        for c_ in ("cancelled", "timed_out", "action_required"):
            with self.subTest(conclusion=c_):
                self.assertRefused(self.claim(self.with_conclusion("Tests", c_)), rc=15, text="MAIN RED")

    def test_rerun_latest_success_supersedes_earlier_failure(self):
        cr = self.cr + [self.ci_run("Tests", "failure", "2026-12-08T17:05:00Z", cid=1)]   # attempt 1 failed; the 17:14:55 success is later
        p = self.w(cr)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} green 22"])
        self.assertClaimed(self.claim(cr))

    def test_later_failure_supersedes_earlier_success(self):
        cr = self.cr + [self.ci_run("Tests", "failure", "2026-12-08T17:30:00Z")]
        self.assertEqual(self.w(cr).returncode, 9)
        self.assertRefused(self.claim(cr), rc=15)

    def test_same_completed_at_failure_wins(self):
        cr = self.cr + [self.ci_run("Tests", "failure", "2026-12-08T17:14:55Z")]
        self.assertEqual(self.w(cr).returncode, 9)

    def test_rerun_in_progress_after_failure_is_pending_not_green(self):
        cr = self.cr + [self.ci_run("Tests", None, None, status="in_progress")]
        p = self.w(cr)
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown 22 missing:Tests prov:Tests=in_progress"])   # v2.4: + provenance

    def test_rerun_in_progress_nonrequired_check_is_pending(self):
        # a non-required CI check re-run in progress is the latest run of its name: pending, not green (no $miss to catch it)
        cr = self.cr + [self.ci_run("Alphabet drift check", None, None, status="in_progress")]
        p = self.w(cr)
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown 22"])
        # claim path: a pending main is not MAIN RED (only red refuses a claim, by design), but it must read pending, never green
        q = self.claim(cr)
        self.assertNotIn("MAIN RED", q.stdout + q.stderr)
        self.assertIn("CI pending 22 at claim time", q.stdout + q.stderr)

    def test_deploy_workflow_only_failure_is_ignored(self):
        cr = [x for x in self.cr if x["check_suite"]["id"] == self.ci_suite]   # a clean CI ...
        for n in ("CI green gate (deployed SHA on v3/main)", "Deploy Web to Vercel", "Deploy Worker to Fly.io",
                  "Ruleset drift warning (non-blocking)"):   # ... plus a deploy run whose every job failed, newest of all
            cr = cr + [self.ci_run(n, "failure", "2026-12-08T19:00:00Z", suite=self.dep_suite)]
        p = self.w(cr)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} green 22"])

    def test_deploy_is_identified_by_workflow_not_by_name(self):
        # the same 12-08 check-runs with no deploy workflow run listed: the deploy jobs count again → red-partial (v2.3 behaviour)
        p = self.w(self.cr, wr=[w for w in self.wr if w["path"] != ".github/workflows/deploy.yml"])
        self.assertEqual(p.returncode, 9, p.stdout + p.stderr)
        self.assertRefused(self.claim(self.cr, wr=[]), rc=15, text="MAIN RED")
        # a CI-workflow job that happens to carry a deploy job's name still counts
        cr = self.cr + [self.ci_run("Deploy Web to Vercel", "failure", "2026-12-08T19:00:00Z")]
        self.assertEqual(self.w(cr).returncode, 9)
        # a workflow whose path merely starts with deploy.yml's is not the deploy workflow
        wr = [dict(w, path=".github/workflows/deploy.yml.bak") if w["path"].endswith("deploy.yml") else w for w in self.wr]
        self.assertEqual(self.w(self.cr, wr=wr).returncode, 9)

    def test_check_run_without_suite_counts(self):
        cr = self.cr + [{"name": "Lint", "status": "completed", "conclusion": "failure", "completed_at": "2026-12-08T19:00:00Z"}]
        self.assertEqual(self.w(cr).returncode, 9)

    def test_count_floor_after_filtering(self):
        # 5 green CI runs + 20 green deploy runs: under the floor (deploy runs do not count) → not green
        few = [self.ci_run(n, "success", "2026-12-08T17:04:00Z") for n in ("Lint", "Tests", "Web build", "Types drift check",
                                                                               "Browser journeys (real Chromium)")]
        dep = [x for x in self.cr if x["check_suite"]["id"] != self.ci_suite]
        dep = [dict(x, conclusion="success") for x in dep]
        p = self.w(few + dep, rules_contexts=["Lint", "Tests"])
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown 5"])
        # 5 names, each re-run 3 times (15 check-runs): one per name → still under the floor
        p = self.w([dict(x, completed_at=f"2026-12-08T17:0{i}:00Z") for i in range(3) for x in few], rules_contexts=["Lint", "Tests"])
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown 5"])

    def test_workflow_runs_unreadable_is_unknown(self):
        p = self.w(self.cr, fail_wruns=True)
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown read-error"])

    def test_workflow_runs_all_pages_read(self):
        # 150 workflow runs: the deploy runs are on page 2
        pad = [{"id": i, "check_suite_id": 10 ** 6 + i, "path": ".github/workflows/ci.yml", "event": "push"} for i in range(144)]
        p = self.w(self.cr, wr=pad + self.wr)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertTrue(self.st["wr_reads"][-1].endswith("&page=2"), self.st["wr_reads"])


# v2.4 provenance fixtures (fake, shaped like the REST payloads read on 2026-12-11 for v3/main 5eb93b3: actions/runs?head_sha and
# commits/<sha>/check-runs). "@sha" = the sha being judged (the stub substitutes it). Check suites: 500 = the expected producer
# (ci.yml, push, v3/main, this sha); 600 = another workflow (deploy.yml-like) or event; 700 = a newer/older second run.
PV_REQ = ["Lint", "Tests", "Types drift check", "Fixture pipeline (stub)", "RLS gate (SL-B26 #1)", "Web build", "Browser journeys (real Chromium)",
          "Worker tests (PG 17 = production parity)", "Migrations on a Supabase-like Postgres (PG 16)", "Migrations on a Supabase-like Postgres (PG 17)"]


def pv_run(rid, suite, created, path=".github/workflows/ci.yml", event="push", branch="v3/main", sha="@sha", status="completed",
           attempt=1):
    return {"id": rid, "check_suite_id": suite, "path": path, "event": event, "head_branch": branch, "head_sha": sha, "status": status,
            "conclusion": "success" if status == "completed" else None, "run_attempt": attempt, "created_at": created}


def pv_cr(name, suite, cid, conclusion="success", status="completed", completed="2026-12-11T23:30:00Z"):
    return {"id": cid, "name": name, "status": status, "conclusion": conclusion if status == "completed" else None,
            "completed_at": completed if status == "completed" else None, "check_suite": {"id": suite}}


def pv_ci(suite=500, base=1000, skip=(), over=None):
    """the 10 required + 2 extra check-runs of one run; over = {name: (conclusion, status)} for that suite"""
    out = []
    for i, n in enumerate(PV_REQ + ["Alphabet drift check", "Python syntax (compileall) + repo-wide merge markers"]):
        if n in skip:
            continue
        c_, s_ = (over or {}).get(n, ("success", "completed"))
        out.append(pv_cr(n, suite, base + i, c_, s_))
    return out


PV_RUN = pv_run(48895733638, 500, "2026-12-11T23:11:44Z")
PV_LATE = "2026-12-11T23:59:00Z"   # a same-name success elsewhere, completed after the ci.yml one: ci_once (latest per name) reads green


def pv_cases():
    """(case, workflow runs, check-runs, expected exit of the claim, expected ci_main state). Claim exit 4 = claimed (green or
    pending main; the stub then refuses the un-draft), 15 = MAIN RED."""
    other = pv_run(48900000001, 600, "2026-12-11T23:40:00Z", path=".github/workflows/deploy-check.yml")
    t = [
        ("ok: newest ci.yml push run, every required check success", [PV_RUN], pv_ci(), 4, "green 12"),
        # HOLD
        ("hold: required check missing from the ci.yml run (same name only in another workflow's suite)",
         [PV_RUN, other], pv_ci(skip=("Lint",)) + [pv_cr("Lint", 600, 3000)], 4, "pending 12 prov:Lint=missing"),
        ("hold (M15): the ci.yml run is queued; its earlier check-runs are success", [dict(PV_RUN, status="queued", conclusion=None)],
         pv_ci(), 4, "pending 12 ci.yml-run-queued"),
        ("hold: the ci.yml run is in_progress (a re-run attempt)", [dict(PV_RUN, status="in_progress", conclusion=None, run_attempt=2)],
         pv_ci(), 4, "pending 12 ci.yml-run-in_progress"),
        ("hold (M15): a required check of the ci.yml run is queued; the same name elsewhere is success",
         [PV_RUN, other], pv_ci(over={"Tests": (None, "queued")}) + [pv_cr("Tests", 600, 3000, completed=PV_LATE)], 4,
         "pending 12 missing:Tests prov:Tests=queued"),
        ("hold: the ci.yml run has zero jobs (every check-run is another workflow's)", [PV_RUN, other], pv_ci(suite=600), 4,
         "pending 12 ci.yml-run-has-no-jobs"),
        ("hold: no ci.yml run for this sha (only another sha's)", [dict(PV_RUN, head_sha="f" * 40)], pv_ci(), 4,
         "pending 12 no-ci.yml-push-run-for-sha"),
        ("hold: the ci.yml push run is for another branch", [dict(PV_RUN, head_branch="main")], pv_ci(), 4,
         "pending 12 no-ci.yml-push-run-for-sha"),
        ("hold: a workflow path that only starts with ci.yml's", [dict(PV_RUN, path=".github/workflows/ci.yml.bak")], pv_ci(), 4,
         "pending 12 no-ci.yml-push-run-for-sha"),
        ("hold: only a merge_group run of ci.yml for this sha", [dict(PV_RUN, event="merge_group")], pv_ci(), 4,
         "pending 12 no-ci.yml-push-run-for-sha"),
        # IGNORE: another suite / workflow / event / sha
        ("ignore: an older failing same-name check of another workflow", [PV_RUN, other],
         pv_ci() + [pv_cr("Tests", 600, 900, "failure", completed="2026-12-11T23:00:00Z")], 4, "green 12"),
        ("ignore: a newer merge_group ci.yml run (same sha) is success; the push run's Tests failed",
         [PV_RUN, pv_run(48900000002, 700, "2026-12-11T23:50:00Z", event="merge_group")],
         pv_ci(over={"Tests": ("failure", "completed")}) + [pv_cr("Tests", 700, 4000, completed=PV_LATE)], 15, "red prov:Tests=failure"),
        ("ignore: a newer ci.yml push run of another sha is success; this sha's Tests failed",
         [PV_RUN, pv_run(48900000003, 700, "2026-12-11T23:50:00Z", sha="f" * 40)],
         pv_ci(over={"Tests": ("failure", "completed")}) + [pv_cr("Tests", 700, 4000, completed=PV_LATE)], 15, "red prov:Tests=failure"),
        # newest run of the workflow for the sha
        ("newest: an older ci.yml push run failed, the newer one is success",
         [pv_run(48800000000, 700, "2026-12-11T22:00:00Z"), PV_RUN],
         [pv_cr("Tests", 700, 10, "failure", completed="2026-12-11T22:30:00Z")] + pv_ci(), 4, "green 12"),
        # partial re-run: attempt 2 re-ran Lint (failed in attempt 1) and Tests (success in attempt 1) in the same suite (newer
        # check-run ids); Lint is now success, Tests is neutral: the attempt-1 Tests success must not count
        ("partial re-run: one required job of the newest attempt is not success", [dict(PV_RUN, run_attempt=2)],
         pv_ci(over={"Lint": ("failure", "completed")})
         + [pv_cr("Lint", 500, 2000, completed=PV_LATE), pv_cr("Tests", 500, 2001, "neutral", completed=PV_LATE)], 15,
         "red-partial prov:Tests=neutral"),
        ("partial re-run: every re-run job of the newest attempt is success", [dict(PV_RUN, run_attempt=2)],
         pv_ci(over={"Lint": ("failure", "completed")}) + [pv_cr("Lint", 500, 2000, completed=PV_LATE)], 4, "green 12"),
        # #885 residue: a deploy run with a null check_suite_id
        ("#885: a deploy run with a null check_suite_id neither crashes nor counts",
         [PV_RUN, pv_run(48900000004, None, "2026-12-11T23:40:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")],
         pv_ci(), 4, "green 12"),
        ("#885: ... and a suite-less failing check-run still counts (fail closed: red-partial deploy-suite-null)",
         [PV_RUN, pv_run(48900000004, None, "2026-12-11T23:40:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")],
         pv_ci() + [{"id": 5000, "name": "Lint", "status": "completed", "conclusion": "failure", "completed_at": PV_LATE}], 15,
         "red-partial deploy-suite-null failure"),
        # R1 B3 (Fable's input): a failing check of another workflow and a LATER suite-less success of the same name; v2.3.1 dropped
        # the suite-less run (red, exit 15); without the fail-closed rule the success superseded the failure (green 13, claimed)
        ("#885 null check_suite_id: a later suite-less success never supersedes another workflow's failure (red-partial)",
         [PV_RUN, other, pv_run(48900000004, None, "2026-12-11T23:40:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")],
         pv_ci() + [pv_cr("Ruleset drift warning", 600, 3000, "failure", completed="2026-12-11T23:45:00Z"),
                    {"id": 5000, "name": "Ruleset drift warning", "status": "completed", "conclusion": "success", "completed_at": PV_LATE}],
         15, "red-partial deploy-suite-null failure"),
        ("#885 null check_suite_id: suite-less successes alone never make green (pending deploy-suite-null)",
         [PV_RUN, pv_run(48900000004, None, "2026-12-11T23:40:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")],
         pv_ci() + [{"id": 5000, "name": "Ruleset drift warning", "status": "completed", "conclusion": "success", "completed_at": PV_LATE}],
         4, "pending 13 deploy-suite-null"),
    ]
    # R1 B1 (Fable, verbatim): other ci.yml events, block before hold, null-suite guard on the ci.yml run, newest by created_at
    for e_ in ("workflow_dispatch", "pull_request", "schedule"):
        t.append((f"hold: only a {e_} run of ci.yml for this sha", [dict(PV_RUN, event=e_)], pv_ci(), 4, "pending 12 no-ci.yml-push-run-for-sha"))
    t.append(("block wins over hold: Tests failed and Lint is missing in the ci.yml run", [PV_RUN, other],
              pv_ci(skip=("Lint",), over={"Tests": ("failure", "completed")}) + [pv_cr("Tests", 600, 3000, completed=PV_LATE)], 15,
              "red-partial prov:Tests=failure"))
    t.append(("hold: a ci.yml run with a null check_suite_id never owns suite-less check-runs", [dict(PV_RUN, check_suite_id=None)],
              [{k: v for k, v in x.items() if k != "check_suite"} for x in pv_ci()], 4, "pending 12 ci.yml-run-has-no-jobs"))
    t.append(("newest: by created_at before id (the older run has the higher id and failed)",
              [pv_run(48999999999, 700, "2026-12-11T22:00:00Z"), PV_RUN],
              [pv_cr("Tests", 700, 10, "failure", completed="2026-12-11T22:30:00Z")] + pv_ci(), 4, "green 12"))
    nd_ = pv_run(48900000004, None, "2026-12-11T23:40:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")
    sl_ = lambda c_, s_="completed": {"id": 5000, "name": "Ruleset drift warning", "status": s_, "conclusion": c_,
                                      "completed_at": PV_LATE if s_ == "completed" else None}
    t.append(("#885 null check_suite_id: a failing check-run of a real deploy suite is still not CI (pending, not red)",
              [PV_RUN, nd_, pv_run(48900000005, 900, "2026-12-11T23:41:00Z", path=".github/workflows/deploy.yml", event="workflow_dispatch")],
              pv_ci() + [pv_cr("CI green gate", 900, 4000, "failure", completed=PV_LATE), sl_("success")], 4, "pending 13 deploy-suite-null"))
    for c_, s_ in (("skipped", "completed"), ("neutral", "completed"), (None, "in_progress")):
        t.append((f"#885 null check_suite_id: a suite-less {c_ or s_} check-run is not a failure (pending, not red)", [PV_RUN, nd_],
                  pv_ci() + [sl_(c_, s_)], 4, "pending 13 deploy-suite-null"))
    # BLOCK: every non-success conclusion of the newest producing run's required check, even with a later same-name success elsewhere
    for c_ in ("failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "stale"):
        t.append((f"block: required Tests concluded {c_} (a later Tests success of another workflow is ignored)", [PV_RUN, other],
                  pv_ci(over={"Tests": (c_, "completed")}) + [pv_cr("Tests", 600, 3000, completed=PV_LATE)], 15, f"red prov:Tests={c_}"))
    return t


class GateProvenance(Harness):
    """v2.4 (AGENTIC-ADOPTION-PLAN v1.1 rank 4): each REQUIRED check of v3/main is judged by provenance: the newest ci.yml run with
    event push, branch v3/main and head_sha = the judged sha. Table-driven on the claim path (ONE ci_main read per case); the watch
    and merge-step wiring is pinned below."""

    def claim(self, wr, cr, **st):
        return self.run_sm("23A", at("15:00"), base_ci="fixture", cr_fixture=cr, wr_fixture=wr, **st)

    def test_table(self):
        for case, wr, cr, rc, state in pv_cases():
            with self.subTest(case=case):
                p = self.claim(wr, cr)
                out = p.stdout + p.stderr
                self.assertEqual(p.returncode, rc, out)
                if rc == 15:
                    self.assertIn(f"MAIN RED — stop all merges (M-5): v3/main ccccccc CI {state} (GitHub check-runs)", out)
                    self.assertFalse(any(x.startswith("CLAIM") for x in self.posts), self.posts)
                else:
                    self.assertIn(f"v3/main ccccccc CI {state} at claim time", out)
                    self.assertClaimed(p)

    def test_table_has_the_required_cases(self):
        names = [x[0] for x in pv_cases()]
        for k in ("missing", "queued", "in_progress", "zero jobs", "merge_group", "another sha", "newest", "partial re-run",
                  "null check_suite_id", "cancelled", "timed_out", "skipped", "neutral", "action_required", "stale"):
            self.assertTrue(any(k in n for n in names), k)

    def test_watch_hold_is_unknown_and_block_is_red(self):
        # watch (cistate main): a HOLD main ends as unknown after the full CI watch (rc 10) ...
        p = self.run_sm("23A", at("15:00"), args=["watch", B40], main_ci="fixture", cr_fixture=pv_ci(),
                        wr_fixture=[dict(PV_RUN, status="queued", conclusion=None)])
        self.assertEqual(p.returncode, 10, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} unknown 12 ci.yml-run-queued"])
        # ... and a BLOCK main is RED at once (rc 9), although ci_once alone (latest Tests = the other workflow's success) reads green
        other = pv_run(48900000001, 600, "2026-12-11T23:40:00Z", path=".github/workflows/deploy-check.yml")
        p = self.run_sm("23A", at("15:00"), args=["watch", B40], main_ci="fixture", wr_fixture=[PV_RUN, other],
                        cr_fixture=pv_ci(over={"Tests": ("neutral", "completed")}) + [pv_cr("Tests", 600, 3000, completed=PV_LATE)])
        self.assertEqual(p.returncode, 9, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 23A {B40} RED prov:Tests=neutral"])

    def test_prov_read_error_is_unknown(self):
        # a jq failure in the provenance read (only prov_once passes --slurpfile wr) is "unknown read-error", never the ci_once state
        with open(os.path.join(self.bin, "jq"), "w") as f:
            f.write('#!/bin/sh\nfor x in "$@"; do [ "$x" = wr ] && exit 5; done\nPATH=${PATH#*:} exec jq "$@"\n')
        os.chmod(os.path.join(self.bin, "jq"), 0o755)
        p = self.claim([PV_RUN], pv_ci())
        self.assertIn("v3/main ccccccc CI unknown read-error at claim time", p.stdout + p.stderr)
        self.assertClaimed(p)

    def test_prov_read_error_keeps_red_partial(self):
        # R1 B2: a red-partial ci_once (Lint failed, Tests running) stays RED on a provenance read error (v2.3.1: exit 15, no CLAIM)
        with open(os.path.join(self.bin, "jq"), "w") as f:
            f.write('#!/bin/sh\nfor x in "$@"; do [ "$x" = wr ] && exit 5; done\nPATH=${PATH#*:} exec jq "$@"\n')
        os.chmod(os.path.join(self.bin, "jq"), 0o755)
        p = self.claim([PV_RUN], pv_ci(over={"Lint": ("failure", "completed"), "Tests": (None, "in_progress")}))
        self.assertEqual(p.returncode, 15, p.stdout + p.stderr)
        self.assertIn("MAIN RED — stop all merges (M-5): v3/main ccccccc CI red-partial failure,success prov-read-error", p.stdout + p.stderr)
        self.assertFalse(any(x.startswith("CLAIM") for x in self.posts), self.posts)

    def test_pr_ci_is_not_provenance_judged(self):
        # prepare: the PR head's CI comes from pull_request runs; no ci.yml push run exists for it, and it still reads green
        p = self.run_sm("23A", at("15:00"), args=["prepare", "500", "a" * 40], prep=True, pr_head="a" * 40, wr_fixture=[])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("PR CI green 12", p.stdout)


class GateProvenanceMerge(TailBase):
    """v2.4: the merge-step base gate uses ci_main: a HOLD main is not green (exit 14), a BLOCK main is RED (exit 15)."""

    def test_base_gate_hold_and_block(self):
        p = self.go(base_ci="fixture", cr_fixture=pv_ci(), wr_fixture=[dict(PV_RUN, status="in_progress", conclusion=None)],
                    extra={"BASE_WAIT_SECS": "60"})
        self.assertEqual(p.returncode, 14, p.stdout + p.stderr)
        self.assertTrue(self.posts[-1].startswith("RELEASE 23B #500 not merged (v3/main ccccccc CI not green"), self.posts)
        self.assertEqual(self.side(".gate.log"), [])
        for ext in (".merged", ".gate.log", ".git.log"):
            if os.path.exists(self.state + ext):
                os.remove(self.state + ext)
        p = self.go(base_ci_seq=["green", "fixture"], cr_fixture=pv_ci(over={"Tests": ("neutral", "completed")}), wr_fixture=[PV_RUN])
        self.assertEqual(p.returncode, 15, p.stdout + p.stderr)
        self.assertIn("prov:Tests=neutral", p.stdout)
        self.assertEqual(self.side(".gate.log"), [])


class BackgroundWatch(TailBase):
    """v2.0 default: RELEASE right after the merge, then a detached `watch <merge sha>` records main CI."""

    def bg(self, **st):
        p = self.run_sm("23B", self.NOW, tail=True, **st)
        deadline = __import__("time").time() + 30
        while __import__("time").time() < deadline:
            try:
                with open(self.state) as f:
                    stt = json.load(f)
                if any(x.startswith("MAINCI ") for x in stt.get("posts", [])):
                    self.st = stt
                    self.posts = stt["posts"]
                    break
            except (ValueError, OSError):
                pass
            __import__("time").sleep(0.2)
        return p

    def test_release_first_then_background_record(self):
        p = self.bg()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("background", p.stdout)
        i = self.posts.index("RELEASE 23B #500 merged bbbbbbb")
        self.assertEqual(self.posts[i + 1:], [f"MAINCI 23B {B40} green 12"])
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "base", "mainci", f"watch-{B40}.log")))

    def test_background_red_blocks_next_claim(self):
        p = self.bg(main_ci="red")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)  # the merge itself succeeded; the watch reports RED durably
        self.assertTrue(self.posts[-1].startswith(f"MAINCI 23B {B40} RED"), self.posts)
        self.assertRefused(self.run_sm("23A", at("15:00"), self.st["comments"], main_head=B40, main_ci="green"), rc=15)


Q = {"MERGE_MODE": "queue"}
AM = "repos/JDC000000/stem-loops/pulls/500/ccr/auto_merge"


class QueueBase(TailBase):
    """Helpers only (no tests): QueueMode and R2R4 share them."""

    def calls(self):
        return [f"{m} {x}" for m, x in self.st["calls"]]

    def amc(self, method):
        return [i for i, x in enumerate(self.calls()) if x == f"{method} {AM}"]

    def sleeps(self):
        # sleeps after the PUT (the queue poll); the tail's other sleeps (claim 3 s, fg watch 30 s) come before / after the poll
        return [x for x in self.side(".sleep.log") if x == "20"]

    def fan(self, jobs):
        """jobs: (extra env, state[, now[, {file ext: text}[, empty files to create under the harness temp dir]]]). Each job runs in a NEW harness of this class (own temp dir, stubs, clock),
        all at once on a thread pool; returns those harnesses, each with .p = its run. Assert on the returned harness (h.st, h.posts)."""
        def one(job):
            extra, st = job[0], dict(job[1])
            pre, tag = st.pop("_pre", False), st.pop("_tag", "23B")   # v2.3: "_pre" = a pre-claim run (no tail stub), "_tag" = session
            dflt = st.pop("_default_mode", None)   # v2.3: run a copy of the script with DEFAULT_MERGE_MODE=<this>
            if not pre: st["tail"] = True
            h = type(self)(self._testMethodName)
            h.setUp()
            if dflt:
                with open(SCRIPT) as fh:
                    src = fh.read()
                self.assertEqual(src.count("\nDEFAULT_MERGE_MODE=rest "), 1)
                st["script"] = os.path.join(h.tmp, "session-merge.sh")
                with open(st["script"], "w") as fh:
                    fh.write(src.replace("\nDEFAULT_MERGE_MODE=rest ", f"\nDEFAULT_MERGE_MODE={dflt} "))
            for ext, text in (job[3] if len(job) > 3 else {}).items():
                with open(h.state + ext, "w") as f:
                    f.write(text)
            for x in (job[4] if len(job) > 4 else ()):
                os.makedirs(os.path.dirname(os.path.join(h.tmp, x)), exist_ok=True)
                open(os.path.join(h.tmp, x), "w").close()
            h.p = h.run_sm(tag, job[2] if len(job) > 2 and job[2] is not None else self.NOW,
                           extra={"MAINCI_WATCH": "fg", **extra}, **st)
            return h
        with ThreadPoolExecutor(max_workers=FAN) as ex:
            return list(ex.map(one, jobs))

    def assertAborted(self, p, rc, why, deletes=1):
        self.assertEqual(p.returncode, rc, p.stdout + p.stderr)
        self.assertEqual(len(self.amc("DELETE")), deletes, self.calls())
        self.assertLess(self.amc("PUT")[0], self.amc("DELETE")[0])
        self.assertEqual(self.posts[-1], f"RELEASE 23B #500 not merged (queue: {why}; auto-merge disabled)")


class QueueMode(QueueBase):
    """v2.2 MERGE_MODE=queue: every v2.1 check, a second clean DRY_RUN, a v3/main re-read, then PUT ccr/auto_merge (never the gate's
    real REST run); the PR is polled until merged / closed / dequeued / head moved / QUEUE_WAIT_SECS, DELETE ccr/auto_merge on failure.
    R2 (CI runtime): a test with several end-to-end runs starts them together via fan(), each in its own fresh harness (shared setUp)."""

    def test_merged_releases_and_watches(self):
        p = self.go(Q, queue="merge")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
        self.assertEqual(self.posts[-1], f"MAINCI 23B {B40} green 12")
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 2, gl)
        self.assertTrue(all(x.startswith("DRY_RUN=1 JON_ROW=95 JON_PR=500 500 ") for x in gl), gl)   # no real (REST) gate run
        self.assertEqual(self.st["q_puts"], [{"merge_method": "squash"}])
        self.assertEqual(len(self.amc("PUT")), 1)
        self.assertEqual(self.amc("DELETE"), [])
        # the same run pins the call order before the PUT (was test_put_only_after_every_check: one run fewer)
        c = self.calls(); put = self.amc("PUT")[0]
        last = lambda pred: max(i for i, x in enumerate(c) if pred(x))
        self.assertLess(last(lambda x: x == "POST repos/JDC000000/stem-loops/issues/500/comments"), put)   # reviews + DRY_RUN posted
        c = c[:put]   # v2.2.1: the poll re-reads #414 / v3/main after the PUT; only the pre-PUT order matters here
        self.assertLess(last(lambda x: x == "GET repos/JDC000000/stem-loops/git/ref/heads/v3/main"), put)  # main re-read
        self.assertEqual(c[-1], "GET repos/JDC000000/stem-loops/pulls/500")   # v2.2.1: the PR head re-read is the last call before the PUT
        self.assertLess(last(lambda x: x == "GET repos/JDC000000/stem-loops/git/ref/heads/v3/main"), len(c) - 1)
        self.assertLess(last(lambda x: "/check-runs" in x and "c" * 40 in x), put)                     # base gate
        self.assertLess(last(lambda x: x.startswith("GET repos/JDC000000/stem-loops/issues/414/comments")), put)  # ACK guard
        self.assertLess(c.index("POST repos/JDC000000/stem-loops/pulls/500/ccr/ready_for_review"), put)

    def test_no_put_when_a_check_fails(self):
        cases = [({"pr_ci": "red"}, 6), ({"inject_on_pr_ci": "NOTE 23A hold merges"}, 13), ({"move_main_after_dry": True}, 14),
                 ({"move_main_after_dry2": True}, 14), ({"base_ci_seq": ["green", "red"]}, 15)]
        for (st, rc), h in zip(cases, self.fan([(Q, {"queue": "merge", **st}) for st, _ in cases])):
            with self.subTest(st=st):
                self.assertEqual(h.p.returncode, rc, h.p.stdout + h.p.stderr)
                self.assertEqual(h.amc("PUT"), [], h.calls())
                self.assertTrue(h.posts[-1].startswith("RELEASE 23B #500 not merged"), h.posts)
                if "move_main_after_dry2" in st:
                    self.assertIn("before the enqueue", h.posts[-1])

    def test_no_put_when_either_dry_run_unclean(self):
        jobs = [(Q, {"queue": "merge"}, None, {".dry": "DRY_RUN fail=1 (no merge)\n", ".dryrc": "1"})]
        dry2 = (("DRY_RUN fail=1 (no merge)\n", 1), ("DRY_RUN fail=0 (no merge)\n", 1), ("FAIL: x\n", 0))
        jobs += [(Q, {"queue": "merge"}, None, {".dry2": text, ".dry2rc": str(rc)}) for text, rc in dry2]
        hs = self.fan(jobs)
        self.assertEqual(hs[0].p.returncode, 7, hs[0].p.stdout + hs[0].p.stderr); self.assertEqual(hs[0].amc("PUT"), [])
        for (text, rc), h in zip(dry2, hs[1:]):
            with self.subTest(text=text, rc=rc):
                self.assertEqual(h.p.returncode, 7, h.p.stdout + h.p.stderr)
                self.assertEqual(h.amc("PUT"), [])
                self.assertEqual(h.posts[-1], f"RELEASE 23B #500 not merged (pre-enqueue DRY_RUN rc={rc})")
                self.assertEqual(len(h.side(".gate.log")), 2)

    def test_rest_mode_unchanged(self):
        exs = ({}, {"MERGE_MODE": "rest"})
        for extra, h in zip(exs, self.fan([(e, {}) for e in exs])):
            with self.subTest(extra=extra):
                self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
                self.assertEqual(h.amc("PUT") + h.amc("DELETE"), [])
                gl = h.side(".gate.log")
                self.assertEqual(len(gl), 2, gl)
                self.assertTrue(gl[1].startswith("DRY_RUN= JON_ROW=95 JON_PR=500 500 "), gl)
                self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")

    def test_timeout_deletes_and_exits_16(self):
        # QUEUE_WAIT_SECS=100: 6 polls, 5 sleeps of exactly 20 s (the default 2700 is pinned by test_default_wait_pinned_by_slot_edge)
        h, h2 = self.fan([({**Q, "QUEUE_WAIT_SECS": "100"}, {"queue": "stay"}), ({**Q, "QUEUE_WAIT_SECS": "60"}, {"queue": "stay"})])
        self.assertEqual(h.p.returncode, 16, h.p.stdout + h.p.stderr)
        self.assertEqual(len(h.amc("DELETE")), 1)
        self.assertLess(h.amc("PUT")[0], h.amc("DELETE")[0])
        self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (queue: not merged within 100s (QUEUE_WAIT_SECS); auto-merge disabled)")
        self.assertEqual(h.st["qpolls"], 6)          # polls while enqueued (the post-DELETE re-read is not)
        self.assertEqual(h.sleeps(), ["20"] * 5)
        self.assertEqual(h2.p.returncode, 16, h2.p.stdout + h2.p.stderr)
        self.assertEqual((h2.st["qpolls"], h2.sleeps()), (4, ["20"] * 3))
        self.assertIn("within 60s", h2.posts[-1])

    def test_default_wait_pinned_by_slot_edge(self):
        # the default wait 2700 s + 60 s from 17:14:00 ends exactly at the 18:00Z DEPLOY slot ([start, end): allowed); 1 s later it crosses.
        # R2 sonnet X12: QUEUE_WAIT_SECS set but EMPTY is the default 2700 too (pinned by the same 1 s edge), not a usage error
        ok, late, empty = self.fan([(Q, {"queue": "merge"}, at("17:14")), (Q, {"queue": "merge"}, at("17:14") + 1),
                                    ({**Q, "QUEUE_WAIT_SECS": ""}, {"queue": "merge"}, at("17:14") + 1)])
        self.assertEqual(ok.p.returncode, 0, ok.p.stdout + ok.p.stderr)
        for h in (late, empty):
            self.assertEqual(h.p.returncode, 3, h.p.stdout + h.p.stderr)
            self.assertEqual(h.amc("PUT"), [])
            self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (queue wait would cross: DEPLOY slot 2026-11-26T18:00Z–18:30Z)")

    def test_dequeued_closed_or_head_moved_exit_17(self):
        cases = (("dequeue", "dequeued (auto-merge off)"), ("close", "closed without merge"),
                 ("move_head", "head moved aaaaaaa → ddddddd while queued"))
        for (q, why), h in zip(cases, self.fan([(Q, {"queue": q}) for q, _ in cases])):
            with self.subTest(q=q):
                self.assertEqual(h.p.returncode, 17, h.p.stdout + h.p.stderr)
                self.assertEqual(len(h.amc("DELETE")), 1)
                self.assertEqual(h.posts[-1], f"RELEASE 23B #500 not merged (queue: {why}; auto-merge disabled)")
                self.assertEqual(h.st["qpolls"], 3)
                self.assertEqual(h.sleeps(), ["20"] * 2)   # ends at the 3rd poll (auto_merge was seen non-null on polls 1-2)

    def test_merged_during_delete_counts_as_merged(self):
        p = self.go({**Q, "QUEUE_WAIT_SECS": "40"}, queue="merge_on_delete")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts[-2], "RELEASE 23B #500 merged bbbbbbb")

    def test_merged_with_moved_head_exits_19(self):
        # R2 fable N-c: merged, but the merged head is not the checked one → the RELEASE says so, the watch still runs, exit 19
        tail = " BUT HEAD MOVED aaaaaaa → ddddddd: unreviewed commits merged, revert (M-5)"
        mv = {"on_poll": {"3": {"moved_head": True}}}
        h, h2, h3, h4, h5 = self.fan([
            (Q, {"queue": "merge", **mv}),
            # every poll saw the checked head; timeout → DELETE; meanwhile the head moved and the PR merged: only the re-read after
            # the DELETE sees both
            ({**Q, "QUEUE_WAIT_SECS": "40"}, {"queue": "merge_on_delete", "move_head_on_delete": True}),
            # default background watch: started, still 19
            ({**Q, "MAINCI_WATCH": "bg"}, {"queue": "merge", **mv}),
            # background watch cannot start ($BASE/mainci is a file, so its script cannot be copied): 19 wins over 10
            ({**Q, "MAINCI_WATCH": "bg"}, {"queue": "merge", **mv}, None, {}, ["base/mainci"]),
            # merged with no readable merge sha: 19 wins over 10
            (Q, {"queue": "merge", "null_sha_reads": 99, **mv})])
        for x in (h, h2):
            self.assertEqual(x.p.returncode, 19, x.p.stdout + x.p.stderr)
            self.assertEqual(x.posts[-2], f"RELEASE 23B #500 merged bbbbbbb{tail}")
            self.assertEqual(x.posts[-1], f"MAINCI 23B {B40} green 12")
        self.assertEqual(h.amc("DELETE"), [])
        self.assertEqual(len(h2.amc("DELETE")), 1)
        for x in (h3, h4):
            self.assertEqual(x.p.returncode, 19, x.p.stdout + x.p.stderr)
            self.assertIn(f"RELEASE 23B #500 merged bbbbbbb{tail}", x.posts)
        self.assertIn("runs in the background", h3.p.stdout)
        self.assertIn("could not start the background watch", h4.p.stdout)
        self.assertEqual(h5.p.returncode, 19, h5.p.stdout + h5.p.stderr)
        self.assertTrue(h5.posts[-1].startswith("RELEASE 23B #500 merged (merge sha unreadable; run: ") and h5.posts[-1].endswith(tail),
                        h5.posts)
        # R3 fable B1 / sonnet N8b, exit precedence with a moved head: main CI RED → 9 still wins over 19; 19 wins over 10 (main CI
        # unknown) and over 12 (RELEASE post failed), in the fg and the bg watch
        h6, h7, h8, h9 = self.fan([
            (Q, {"queue": "merge", "main_ci": "red", **mv}),
            (Q, {"queue": "merge", "main_ci": "unknown", **mv}),
            (Q, {"queue": "merge", "fail_release_post": True, **mv}),
            ({**Q, "MAINCI_WATCH": "bg"}, {"queue": "merge", "fail_release_post": True, **mv})])
        self.assertEqual(h6.p.returncode, 9, h6.p.stdout + h6.p.stderr)
        self.assertIn(f"RELEASE 23B #500 merged bbbbbbb{tail}", h6.posts)
        self.assertTrue(h6.posts[-1].startswith("MAINCI 23B " + "b" * 40 + " RED"), h6.posts)
        for x in (h7, h8, h9):
            self.assertEqual(x.p.returncode, 19, x.p.stdout + x.p.stderr)
        # R4 fable Q07/Q08, sonnet E/F: 19 also wins over 12 on the bg-watch-cannot-start (line 495) and the merge-sha-unreadable
        # (line 477) paths when the RELEASE post fails
        h10, h11 = self.fan([({**Q, "MAINCI_WATCH": "bg"}, {"queue": "merge", "fail_release_post": True, **mv}, None, {}, ["base/mainci"]),
                             (Q, {"queue": "merge", "null_sha_reads": 99, "fail_release_post": True, **mv})])
        for x in (h10, h11):
            self.assertEqual(x.p.returncode, 19, x.p.stdout + x.p.stderr)

    def test_merged_unmoved_head_keeps_12_and_10(self):
        # R5 fable F05/F06/F08: with NO moved head, a failed RELEASE post still exits 12 on the bg-watch-cannot-start (line 495)
        # and merge-sha-unreadable (line 477) paths, and a bg watch that cannot start exits 10, never 0
        nw = [{**Q, "MAINCI_WATCH": "bg"}, {"queue": "merge", "fail_release_post": True}, None, {}, ["base/mainci"]]
        h12, h13, h14, h15 = self.fan([tuple(nw), (Q, {"queue": "merge", "null_sha_reads": 99, "fail_release_post": True}),
                                       (nw[0], {"queue": "merge"}, None, {}, ["base/mainci"]), tuple(nw[:2])])
        self.assertEqual([x.p.returncode for x in (h12, h13, h14, h15)], [12, 12, 10, 12], h12.p.stdout + h13.p.stdout + h14.p.stdout + h15.p.stdout)
        self.assertIn("runs in the background", h15.p.stdout)   # line 498: the bg watch STARTED and the RELEASE post failed: 12, never 0

    def test_merge_tail_table(self):
        # Round 7: ONE table over the whole tail after the merge call (session-merge.sh lines 427-429 rest, 471-499 both modes), queue
        # AND rest mode, same setup. Expected values come from the header (Exit list, lines 85-97) and the tail's code, never from a run:
        #   rest, gate PUT did not merge (429): RELEASE "not merged (gate/PUT)", exit 8; PR re-read failed (428): RELEASE "merge state
        #     UNKNOWN …", exit 8 (not merged: a failed RELEASE post does not make it 12)
        #   no merge sha (queue only, 475-477): RELEASE "merged (merge sha unreadable …)", no watch, no MAINCI; 19 > 12 > 10
        #   fg watch (480-485): RELEASE "merged <sha7>", MAINCI from the foreground watch; 9 (RED) > 19 > 12 > 0 green / 10 unknown /
        #     11 MAINCI post failed (watch_main returns 9 for RED even when its post fails; "-pf" = the MAINCI post fails)
        #   bg watch started (490-491, 497-499): RELEASE, MAINCI later from the detached watch; 19 > 12 > 0
        #   bg watch could not start (494-495): RELEASE, no MAINCI; 19 > 12 > 10
        # A moved head (19) and an unreadable merge sha exist only in queue mode: rest mode merges by the gate's sha-pinned PUT and
        # reads the merge sha in the same GET as `merged` (line 428). Queue not-merged exits (8/16/17/18) are pinned by the tests above.
        # rows: queue 2 moved x (7 watches + 1 no-sha) x 2 RELEASE = 32; rest (7 watches + 2 not merged) x 2 RELEASE = 18
        HM = " BUT HEAD MOVED aaaaaaa → ddddddd: unreviewed commits merged, revert (M-5)"
        MAINCI = {"green": f"MAINCI 23B {B40} green 12", "red": f"MAINCI 23B {B40} RED failure,success",
                  "unknown": f"MAINCI 23B {B40} unknown 12 missing:Fixture_pipeline_(stub) prov:Fixture_pipeline_(stub)=missing"}   # v2.4: + provenance
        # unknown + MAINCI post failed is the same tail input as green-pf (watch_main returns 11 for both), so it has no row
        WATCHES = ("fg-green", "fg-red", "fg-unknown", "fg-green-pf", "fg-red-pf", "bg-start", "bg-nostart")
        rows = []   # (mode, moved, merge outcome, RELEASE post ok, watch)
        for mode in ("queue", "rest"):
            for moved in ((False, True) if mode == "queue" else (False,)):
                for rel_ok in (True, False):
                    rows += [(mode, moved, "sha", rel_ok, w) for w in WATCHES]
                    # the run exits before either watch: one row per cell, default bg
                    rows += [(mode, moved, o, rel_ok, "bg") for o in (("nosha",) if mode == "queue" else ("put-refused", "read-failed"))]

        def expect(mode, moved, merged, rel_ok, watch):   # → (exit code, RELEASE line, MAINCI line or None)
            tail = HM if moved else ""
            if merged == "put-refused":
                return 8, "RELEASE 23B #500 not merged (gate/PUT)", None
            if merged == "read-failed":
                return 8, "RELEASE 23B #500 merge state UNKNOWN (PR read failed; check #500 by hand)", None
            if merged == "nosha":
                return 19 if moved else 12 if not rel_ok else 10, \
                    f"RELEASE 23B #500 merged (merge sha unreadable; run: {SCRIPT} watch <merge sha>){tail}", None
            rel = f"RELEASE 23B #500 merged bbbbbbb{tail}"
            if watch.startswith("fg-"):
                ci, pf = watch.split("-")[1], watch.endswith("-pf")
                if ci == "red":
                    return 9, rel, None if pf else MAINCI[ci]
                return 19 if moved else 12 if not rel_ok else 11 if pf else {"green": 0, "unknown": 10}[ci], rel, None if pf else MAINCI[ci]
            return 19 if moved else 12 if not rel_ok else (0 if watch == "bg-start" else 10), rel, \
                (MAINCI["green"] if watch == "bg-start" else None)

        def job(mode, moved, merged, rel_ok, watch):
            st, files = ({"queue": "merge"} if mode == "queue" else {}), {}
            if moved:
                st["on_poll"] = {"3": {"moved_head": True}}
            if merged == "nosha":
                st["null_sha_reads"] = 99
            if merged == "read-failed":
                st["fail_pr_before_put"] = True   # rest mode: the stub fails the PR read after the real gate run (line 428)
            if merged == "put-refused":
                files[".gate.sh"] = FAKE_GATE.replace('touch "$GH_STATE.merged"; echo "merged"', 'echo "merge refused"')
            if not rel_ok:
                st["fail_release_post"] = True
            if watch.startswith("fg-"):
                st["main_ci"] = watch.split("-")[1]
                if watch.endswith("-pf"):
                    st["fail_mainci_post"] = True
            # bg-nostart: $BASE/mainci is a file, so the watch script cannot be copied (line 490 fails)
            return ({"MERGE_MODE": mode, "MAINCI_WATCH": watch[:2]}, st, None, files, ["base/mainci"] if watch == "bg-nostart" else [])

        # the fg-unknown rows are the slow ones (121 check-run reads of the merge commit): start them first (shorter makespan)
        order = sorted(range(len(rows)), key=lambda i: rows[i][4] != "fg-unknown")
        hs = [None] * len(rows)
        for i, h in zip(order, self.fan([job(*rows[i]) for i in order])):
            hs[i] = h
        deadline = __import__("time").time() + 60   # the detached watches post their MAINCI line after the run has exited
        for r, h in zip(rows, hs):
            rc, rel, mainci = expect(*r)
            if r[2] == "sha" and r[4] == "bg-start":
                while __import__("time").time() < deadline:
                    try:
                        with open(h.state) as f:
                            stt = json.load(f)
                        if any(x.startswith("MAINCI ") for x in stt.get("posts", [])):
                            h.st, h.posts = stt, stt["posts"]
                            break
                    except (ValueError, OSError):
                        pass
                    __import__("time").sleep(0.2)
            with self.subTest(mode=r[0], moved=r[1], merged=r[2], rel_ok=r[3], watch=r[4]):
                out = h.p.stdout + h.p.stderr
                self.assertEqual(h.p.returncode, rc, out)
                self.assertTrue(h.posts[0].startswith("CLAIM 23B #500 until "), h.posts)
                self.assertEqual(h.posts[1:], ([rel] if r[3] else []) + ([mainci] if mainci else []), out)
                self.assertEqual(rel in h.st.get("release_attempts", []), not r[3], h.st.get("release_attempts"))
                self.assertEqual("RELEASE POST FAILED" in out, not r[3], out)
                self.assertEqual("MAINCI post failed" in out, r[4].endswith("-pf"), out)
                self.assertEqual("runs in the background" in out, r[2] == "sha" and r[4] == "bg-start", out)
                self.assertEqual("could not start the background watch" in out, r[2] == "sha" and r[4] == "bg-nostart", out)
                if r[0] == "rest":
                    self.assertEqual(len(h.side(".gate.log")), 2)   # exactly one real (REST) gate run
                    self.assertEqual(h.amc("PUT"), [])
                else:
                    self.assertEqual(len(h.amc("PUT")), 1)
                    self.assertTrue(all(x.startswith("DRY_RUN=1 ") for x in h.side(".gate.log")), h.side(".gate.log"))
        self.assertEqual(len(rows), 50)

    def test_enable_failure_deletes_and_exits_8(self):
        p = self.go(Q, queue="merge", q_enable_fail=True)
        self.assertEqual(p.returncode, 8, p.stdout + p.stderr)
        self.assertEqual(len(self.amc("DELETE")), 1)
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (auto-merge enable failed)")

    def test_bad_env_is_usage(self):
        # R2 fable N-d: a leading 0 ("0900" is octal to bash arithmetic) and > 6 digits are usage errors too
        for extra in ({"MERGE_MODE": "Queue"}, {"MERGE_MODE": "auto"}, {"MERGE_MODE": "queue", "QUEUE_WAIT_SECS": "45m"},
                      {"MERGE_MODE": "queue", "QUEUE_WAIT_SECS": "0900"}, {"MERGE_MODE": "queue", "QUEUE_WAIT_SECS": "00"},
                      {"MERGE_MODE": "queue", "QUEUE_WAIT_SECS": "1234567"}, {"MERGE_MODE": "queue", "QUEUE_WAIT_SECS": " 60"}):
            with self.subTest(extra=extra):
                p = self.go(extra, queue="merge")
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
                self.assertIn("must be", p.stdout)
                self.assertEqual(self.posts, [])

    # ---- v2.2.1 (R1 fixes) ----
    def test_trap_deletes_when_killed_mid_poll(self):
        h, h2 = self.fan([(Q, {"queue": "stay", "on_poll": {"2": {"_kill": 1}}}),
                          (Q, {"queue": "stay", "on_poll": {"2": {"_kill": 1, "q_delete_fail": True}}})])
        self.assertEqual(h.p.returncode, -15, h.p.stdout + h.p.stderr)   # bash runs the EXIT trap, then dies of the SIGTERM
        self.assertEqual(len(h.amc("DELETE")), 1, h.calls())
        self.assertLess(h.amc("PUT")[0], h.amc("DELETE")[0])
        self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (aborted)")
        c = h.calls()
        self.assertLess(h.amc("DELETE")[0], max(i for i, x in enumerate(c) if x == "POST repos/JDC000000/stem-loops/issues/414/comments"))
        # R2 fable N-b: the trap's DELETE fails → the RELEASE says the PR may still be enqueued
        self.assertEqual(h2.p.returncode, -15, h2.p.stdout + h2.p.stderr)
        self.assertEqual(len(h2.amc("DELETE")), 1, h2.calls())
        self.assertEqual(h2.posts[-1], "RELEASE 23B #500 not merged (aborted; DELETE ccr/auto_merge FAILED: the PR may still be enqueued, "
                                       "disable auto-merge by hand)")

    def test_delete_failure_exits_18_and_trap_retries(self):
        h, h2, h3 = self.fan([({**Q, "QUEUE_WAIT_SECS": "40"}, {"queue": "stay", "q_delete_fail": True}),
                              (Q, {"queue": "merge", "q_enable_fail": True, "q_delete_fail": True}),
                              (Q, {"queue": "close", "q_delete_fail": True})])
        self.assertEqual(h.p.returncode, 18, h.p.stdout + h.p.stderr)
        self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (queue: not merged within 40s (QUEUE_WAIT_SECS); "
                                      "DELETE ccr/auto_merge FAILED: disable auto-merge by hand)")
        self.assertEqual(len(h.amc("DELETE")), 2)   # the explicit DELETE, then the trap's (QUEUED stays 1)
        self.assertIn("DELETE ccr/auto_merge FAILED", h.p.stdout + h.p.stderr)
        # enable failed AND the DELETE failed: the PR may be enqueued → 18, not 8
        self.assertEqual(h2.p.returncode, 18, h2.p.stdout + h2.p.stderr)
        self.assertEqual(h2.posts[-1], "RELEASE 23B #500 not merged (auto-merge enable failed; DELETE ccr/auto_merge FAILED: "
                                       "disable auto-merge by hand)")
        # N4: a refused DELETE on a closed PR leaves nothing enqueued → 17, one DELETE
        h3.assertAborted(h3.p, 17, "closed without merge")

    def test_poll_read_error_is_skipped(self):
        # a failed PR read is not an abort; R2 fable N-a: that poll still runs the protocol re-checks (here: a NOTE → 13 at poll 2)
        h, h2 = self.fan([(Q, {"queue": "merge", "on_poll": {"1": {"_fail": 1}}}),
                          (Q, {"queue": "stay", "on_poll": {"2": {"_inject": "NOTE 23A hold merges", "_fail": 1}}})])
        self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
        self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
        self.assertEqual(h.amc("DELETE"), [])
        h2.assertAborted(h2.p, 13, "unread #414 note while queued")
        self.assertEqual(h2.st["qpolls"], 2)
        self.assertIn("PR read failed", h2.p.stdout)

    def test_no_put_when_main_unreadable_before_enqueue(self):
        p = self.go(Q, queue="merge", fail_main_after_dry2=True)
        self.assertEqual(p.returncode, 14, p.stdout + p.stderr)
        self.assertEqual(self.amc("PUT"), [])
        self.assertEqual(self.posts[-1], "RELEASE 23B #500 not merged (v3/main head unreadable before the enqueue)")

    def test_pr_head_reread_right_before_put(self):
        h, h2 = self.fan([(Q, {"queue": "merge", "move_head_before_put": True}), (Q, {"queue": "merge", "fail_pr_before_put": True})])
        self.assertEqual(h.p.returncode, 17, h.p.stdout + h.p.stderr)
        self.assertEqual(h.amc("PUT") + h.amc("DELETE"), [])
        self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (PR head moved aaaaaaa → ddddddd before the enqueue)")
        self.assertEqual(h2.p.returncode, 11, h2.p.stdout + h2.p.stderr)
        self.assertEqual(h2.amc("PUT"), [])
        self.assertEqual(h2.posts[-1], "RELEASE 23B #500 not merged (PR head unreadable before the enqueue)")

    def test_or4_test_seam_refused_in_queue_mode(self):
        envs = ({"OR4_TEST": "1"}, {"OR4_REPO": "/tmp/x", "OR4_TEST": "1"}, {"OR4_LIB": "1"})
        for env, h in zip(envs, self.fan([({**Q, **e}, {"queue": "merge"}) for e in envs])):
            with self.subTest(env=env):
                self.assertEqual(h.p.returncode, 7, h.p.stdout + h.p.stderr)
                self.assertEqual(h.amc("PUT"), [])
                self.assertEqual(len(h.side(".gate.log")), 1)   # refused before DRY_RUN 2
                self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (OR4_REPO/OR4_TEST/OR4_LIB set: test seam refused in queue mode)")

    def test_merge_mode_values_strict(self):
        # R2 sonnet X9: any other value, any case, any padding
        for v in ("restful", "queuex", "xqueue", "rest ", "", "x", "Queue", "queue ", " queue", "REST"):
            with self.subTest(v=v):
                p = self.go({"MERGE_MODE": v}, queue="merge")
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
                self.assertIn("MERGE_MODE must be rest or queue", p.stdout)
                self.assertEqual(self.posts, [])

    def test_queue_runs_keep_jon_row_and_redfix(self):
        # REDFIX: a red base is waived at the claim, the merge step AND every poll; still queue (two DRY_RUNs, one PUT)
        h, h2 = self.fan([({**Q, "JON_ROW": "140"}, {"queue": "merge"}),
                          ({**Q, "REDFIX": "c" * 40, "JON_ROW": "140"}, {"queue": "merge", "base_ci": "red", "pr_title": 'Revert "x"'})])
        for x in (h, h2):
            self.assertEqual(x.p.returncode, 0, x.p.stdout + x.p.stderr)
            gl = x.side(".gate.log")
            self.assertEqual(len(gl), 2, gl)
            self.assertTrue(all(y.startswith("DRY_RUN=1 JON_ROW=140 JON_PR=500 500 ") for y in gl), gl)
        self.assertEqual(len(h2.amc("PUT")), 1)
        self.assertEqual(h2.posts[-2], "RELEASE 23B #500 merged bbbbbbb")

    def test_redfix_waives_only_its_own_head_while_queued(self):
        # R2 fable B1 / N06: REDFIX=ccc… waives the red ccc… head only; v3/main moves to a red eee… head at poll 2 → 15
        p = self.go({**Q, "REDFIX": "c" * 40, "QUEUE_WAIT_SECS": "100"}, queue="stay", base_ci="red", pr_title='Revert "x"',
                    on_poll={"2": {"main_head": "e" * 40}})
        self.assertAborted(p, 15, "v3/main eeeeeee RED while queued")
        self.assertEqual(self.st["qpolls"], 2)

    def test_auto_merge_null_before_first_seen(self):
        # N1: null on the first polls is not a dequeue (GitHub may set it late); merged at poll 3 → 0
        h, h2 = self.fan([(Q, {"queue": "merge", "auto_null_polls": 2}), (Q, {"queue": "stay", "auto_null_polls": 99})])
        self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
        self.assertEqual(h.amc("DELETE"), [])
        # never seen non-null: a dequeue from poll QNULL_POLLS (index 3 = the 4th poll) on
        h2.assertAborted(h2.p, 17, "dequeued (auto-merge off)")
        self.assertEqual(h2.st["qpolls"], 4)

    def test_merged_without_merge_sha(self):
        h, h2 = self.fan([(Q, {"queue": "merge", "null_sha_reads": 1}), (Q, {"queue": "merge", "null_sha_reads": 99})])
        self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)      # the re-read finds it
        self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
        self.assertEqual(h2.p.returncode, 10, h2.p.stdout + h2.p.stderr)
        self.assertEqual(h2.amc("DELETE"), [])
        self.assertTrue(h2.posts[-1].startswith("RELEASE 23B #500 merged (merge sha unreadable; run: "), h2.posts)

    def test_enqueue_refused_when_wait_crosses_protocol(self):
        # the second run: claim ok (after the 23:00 slot); the 45-min wait crosses PROTOCOL_VALID_TO
        h, h2 = self.fan([({**Q, "QUEUE_WAIT_SECS": "3600"}, {"queue": "merge"}), (Q, {"queue": "merge"}, ts("2027-01-14T23:30:00Z"))])
        self.assertEqual(h.p.returncode, 3, h.p.stdout + h.p.stderr)
        self.assertEqual(h.amc("PUT"), [])
        self.assertIn("queue wait would cross: DEPLOY slot", h.posts[-1])
        self.assertEqual(h2.p.returncode, 3, h2.p.stdout + h2.p.stderr)
        self.assertEqual(h2.amc("PUT"), [])
        self.assertEqual(h2.posts[-1], "RELEASE 23B #500 not merged (queue wait would cross: PROTOCOL 2026-11-28 expiry at 2027-01-15T00:00:00Z)")

    def test_every_poll_rechecks_the_protocol(self):
        # QUEUE_WAIT_SECS=100 bounds a mutant that ignores the event to 6 polls
        cases = [
            ({"_clock": at("18:00")}, 3, "protocol while queued: DEPLOY slot 2026-11-26T18:00Z–18:30Z"),
            ({"_clock": ts("2027-01-15T00:00:00Z")}, 3, "protocol while queued: PROTOCOL 2026-11-28 expired at 2027-01-15T00:00:00Z "
                                                         "(renew the CONFIG section by PR)"),
            ({"_clock": ts("2026-11-30T02:00:00Z")}, 3, "freeze while queued"),
            ({"_inject": "NOTE 23A hold merges"}, 13, "unread #414 note while queued"),
            ({"base_ci": "red"}, 15, "v3/main ccccccc RED while queued"),
            ({"_inject": f"MAINCI 23A {'c' * 40} RED x"}, 15, "v3/main ccccccc RED while queued"),
            # v2.4: every poll judges main by provenance: ci_once alone reads green here (a later Tests success of another workflow)
            ({"base_ci": "fixture", "wr_fixture": [PV_RUN, pv_run(48900000001, 600, "2026-12-11T23:40:00Z", path=".github/workflows/x.yml")],
              "cr_fixture": pv_ci(over={"Tests": ("cancelled", "completed")}) + [pv_cr("Tests", 600, 3000, completed=PV_LATE)]},
             15, "v3/main ccccccc RED while queued"),
            ({"fail_414": True}, 11, "#414 unreadable while queued"),
            ({"fail_main_ref": True}, 11, "v3/main head unreadable while queued"),
            # R4 fable Q09: the main-head-unreadable return (line 334) resets PAGES_OK too
            ({"fail_main_ref": True, "post_5xx_once": True}, 11, "v3/main head unreadable while queued"),
            # R2 fable B2: v2.1 re-checks another session's live CLAIM/DEPLOY right before its PUT; queue mode does it every poll
            ({"_inject": "DEPLOY Jon abc1234 until 17:50Z"}, 3, "another CLAIM/DEPLOY is live while queued: DEPLOY Jon abc1234 until 17:50Z"),
            ({"_inject": "CLAIM 23A #600 until 17:50Z"}, 3, "another CLAIM/DEPLOY is live while queued: CLAIM 23A #600 until 17:50Z"),
            # R3 fable B1 / R26: the other-live return resets PAGES_OK, so a POST retry after a 5xx does not post a second RELEASE
            ({"_inject": "CLAIM 23A #601 until 17:50Z", "post_5xx_once": True}, 3,
             "another CLAIM/DEPLOY is live while queued: CLAIM 23A #601 until 17:50Z"),
            # the same for the unread-note return
            ({"_inject": "NOTE 23A hold merges", "post_5xx_once": True}, 13, "unread #414 note while queued"),
        ]
        hs = self.fan([({**Q, "QUEUE_WAIT_SECS": "100"}, {"queue": "stay", "on_poll": {"2": ev}}) for ev, _, _ in cases])
        for (ev, rc, why), h in zip(cases, hs):
            with self.subTest(ev=ev):
                h.assertAborted(h.p, rc, why)
                self.assertEqual(h.st["qpolls"], 2)
                self.assertEqual(len([x for x in h.posts if x.startswith("RELEASE ")]), 1, h.posts)

    def test_claim_renewed_while_queued(self):
        renew = {"_clock": at("17:39")}
        h, h2, h3, h4, h5 = self.fan([
            # claim until 17:40Z; at 17:39 (< 2 min left) a new CLAIM is posted, capped at the queue deadline + 60 s (17:00 + 2700 + 60)
            (Q, {"queue": "merge", "on_poll": {"2": renew}}),
            # renewal refused when another session's claim is live (now the every-poll check, R2 fable B2)
            (Q, {"queue": "stay", "on_poll": {"2": {**renew, "_inject": "CLAIM 23A #600 until 18:30Z"}}}),
            # no renewal when the claim outlasts the wait (17:00 + 100 s); the 17:39 clock is past the deadline → timeout after that poll
            ({**Q, "QUEUE_WAIT_SECS": "100"}, {"queue": "stay", "on_poll": {"2": renew}}),
            # R2 fable B1 / N12, sonnet F12: the renewal post fails → DELETE, RELEASE, exit 11 (poll 3's clock ends a mutant fast)
            (Q, {"queue": "stay", "on_poll": {"2": renew, "3": {"_clock": at("17:46")}}, "fail_claim_post_when_queued": True}),
            # R2 sonnet F16: an EXPIRED claim (until 19:10Z, now 19:15) is renewed from now, not from its old end: min(now + 40 min,
            # deadline + 60 s) = 19:55:00 (QUEUE_WAIT_SECS=7200 from 18:30: the cap 20:31 is later)
            ({**Q, "QUEUE_WAIT_SECS": "7200"}, {"queue": "merge", "on_poll": {"2": {"_clock": at("19:15")}}}, at("18:30")),
        ])
        self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
        self.assertEqual([x for x in h.posts if x.startswith("CLAIM ")],
                         ["CLAIM 23B #500 until 2026-11-26T17:40Z", "CLAIM 23B #500 until 2026-11-26T17:46:00Z"])
        h2.assertAborted(h2.p, 3, "another CLAIM/DEPLOY is live while queued: CLAIM 23A #600 until 18:30Z")
        self.assertEqual(len([x for x in h2.posts if x.startswith("CLAIM ")]), 1)
        self.assertEqual(h3.p.returncode, 16, h3.p.stdout + h3.p.stderr)
        self.assertEqual(len([x for x in h3.posts if x.startswith("CLAIM ")]), 1)
        self.assertEqual(h3.st["qpolls"], 2)
        h4.assertAborted(h4.p, 11, "claim renewal post failed")
        self.assertEqual(h4.st["qpolls"], 2)
        self.assertEqual(h4.st["claim_attempts"], ["CLAIM 23B #500 until 2026-11-26T17:46:00Z"] * 3)   # post414's 3 tries
        self.assertEqual(h5.p.returncode, 0, h5.p.stdout + h5.p.stderr)
        self.assertEqual([x for x in h5.posts if x.startswith("CLAIM ")],
                         ["CLAIM 23B #500 until 2026-11-26T19:10Z", "CLAIM 23B #500 until 2026-11-26T19:55:00Z"])

    def test_clock_advancing_sleep_renews_claim_and_stops_at_deadline(self):
        # SLEEP_ADV: every sleep advances the fake clock (the claim's 3 s too: the PUT is at 17:00:03, the deadline 17:45:03). Poll 2
        # jumps to 17:38:23 (claim until 17:40Z: < 2 min left) → one renewal (until 17:46:03Z = deadline + 60 s); poll 3 jumps to
        # 17:44:23 (no 2nd renewal: the claim already reaches the cap); poll 4 at 17:44:43; the next sleep reaches the deadline → stop
        # (4 polls, not QW/20 + 1 = 136; R2: was 21 polls, cut for CI time)
        p = self.go({**Q, "SLEEP_ADV": "1"}, queue="stay", on_poll={"2": {"_clock": at("17:38") + 23}, "3": {"_clock": at("17:44") + 23}})
        self.assertEqual(p.returncode, 16, p.stdout + p.stderr)
        claims = [x for x in self.posts if x.startswith("CLAIM ")]
        self.assertEqual(claims, ["CLAIM 23B #500 until 2026-11-26T17:40Z", "CLAIM 23B #500 until 2026-11-26T17:46:03Z"])
        self.assertEqual(self.st["qpolls"], 4)
        self.assertEqual(self.sleeps(), ["20"] * 4)
        self.assertEqual(len(self.amc("DELETE")), 1)

    def test_header_documents_v22(self):
        src = open(SCRIPT).read()
        self.assertIn("session-merge.sh v2.7 ", src.splitlines()[1])   # v2.7 = #414 author list
        self.assertIn("# v2.6 (2026-12-13, 27A; review rules v2", src)   # v2.6 = review rules v2 (R-T v2); v2.5.1 right below it
        self.assertIn("# v2.5.1 (2026-12-13, 27A; MERGE of v2.5 #914", src)   # v2.5.1 = merge of v2.5 (#914) + v2.4.1 (#919)
        self.assertIn("# v2.5 (2026-12-11, 27A, AGENTIC-ADOPTION-PLAN v1.1 rank 3", src)   # v2.5 (review tiers)
        self.assertIn("# v2.4.1 (2026-12-12, 27C", src)   # v2.4.1 (27C tag)
        self.assertIn("# v2.4 (2026-12-11, 27A, AGENTIC-ADOPTION-PLAN v1.1 rank 4", src)
        self.assertIn("# v2.3 (2026-12-06, 26A, MQ3", src)
        self.assertIn("DEFAULT_MERGE_MODE=rest ", src)
        for x in ("16 (v2.2, queue)", "17 (v2.2, queue)", "18 (v2.2.1, queue) not merged and DELETE ccr/auto_merge FAILED",
                  "19 (v2.2.2, queue) MERGED, but the merged PR head is not the head", "FLIP THE DEFAULT",
                  "R2 (MERGE_MODE=queue only)", "R4 (both modes)", "No new exit code", "5 update-branch (v2.3: MERGE_MODE=rest only"):
            self.assertIn(x, src)


class SessionTagC(TailBase):
    """v2.4.1 (27C, held for Jon): a third concurrent session tag, C. Accepted at SESSION_TAG validation and in the #414
    CLAIM/RELEASE/DEPLOY tag parser; nothing else changes: C runs exactly the A/B path and has no deploy path."""

    def test_c_tag_accepted(self):
        for tag in ("27C", "23C", "00C", "99C"):
            with self.subTest(tag=tag):
                self.assertClaimed(self.run_sm(tag, at("15:00")), tag=tag)

    def test_c_neighbours_rejected(self):
        for tag in ("27D", "27", "27c", "7C", "127C", "27CC", "27AC", "C", "27E", "27Z", "Jon", " 27C", "27C "):
            with self.subTest(tag=tag):
                p = self.run_sm(tag, at("15:00"))
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
                self.assertEqual(self.posts, [])

    def test_c_ack_and_prepare_and_watch_accept_the_tag(self):
        cm = [c(77, at("14:00"), "NOTE 23A please read")]
        p = self.run_sm("27C", at("15:00"), cm, args=["ack", "77"])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, ["ACK 27C 77"])
        p = self.run_sm("27D", at("15:00"), cm, args=["ack", "77"])
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        self.assertEqual(self.posts, [])
        # prepare: 27C passes tag validation and runs (PREPARED, no post); 27D is refused at validation (exit 2)
        p = self.run_sm("27C", at("15:00"), args=["prepare", "500", SHA], prep=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("PREPARED #500 head ", p.stdout)
        self.assertEqual(self.posts, [])
        p = self.run_sm("27D", at("15:00"), args=["prepare", "500", SHA], prep=True)
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        self.assertNotIn("PREPARED", p.stdout)
        # prepare arg validation is the same for C as for A
        for argv in (["prepare", "x", SHA], ["prepare", "500", SHA[:7]], ["prepare", "500"], ["prepare", "500", SHA, "extra"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_sm("27C", at("15:00"), args=argv, prep=True).returncode, 2)
                self.assertEqual(self.posts, [])
        # watch: 27C posts its MAINCI line under its own tag; 27D is refused at validation
        p = self.run_sm("27C", at("15:00"), args=["watch", B40])
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.posts, [f"MAINCI 27C {B40} green 12"])
        p = self.run_sm("27D", at("15:00"), args=["watch", B40])
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        self.assertEqual(self.posts, [])
        for argv in (["watch"], ["watch", "bbbbbbb"], ["watch", B40, "x"]):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_sm("27C", at("15:00"), args=argv).returncode, 2)
                self.assertEqual(self.posts, [])

    def test_c_release_frees_c_claim(self):
        cm = [c(1, at("16:50"), "CLAIM 27C #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), "RELEASE 27C #400 merged abc1234")]
        for tag in ("27A", "27B"):
            with self.subTest(tag=tag):
                self.assertClaimed(self.run_sm(tag, at("17:00"), cm), tag=tag)

    def test_live_c_claim_blocks_a_and_b_and_vice_versa(self):
        cm = [c(1, at("16:50"), "CLAIM 27C #400 until 2026-11-26T17:30Z")]
        for tag in ("27A", "27B"):
            with self.subTest(tag=tag):
                self.assertRefused(self.run_sm(tag, at("17:00"), cm), text="OTHER LIVE")
        for other in ("27A", "27B"):
            with self.subTest(other=other):
                cm = [c(1, at("16:50"), f"CLAIM {other} #400 until 2026-11-26T17:30Z")]
                self.assertRefused(self.run_sm("27C", at("17:00"), cm), text="OTHER LIVE")
                cm.append(c(2, at("16:55"), f"RELEASE {other} #400 merged abc1234"))
                self.assertClaimed(self.run_sm("27C", at("17:00"), cm), tag="27C")

    def test_c_release_of_other_pr_or_other_c_does_not_free(self):
        for rel in ("RELEASE 27C #401 merged", "RELEASE 26C #400 merged", "RELEASE 27D #400 merged", "RELEASE #400 merged"):
            with self.subTest(rel=rel):
                cm = [c(1, at("16:50"), "CLAIM 27C #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), rel)]
                self.assertRefused(self.run_sm("27A", at("17:00"), cm), text="OTHER LIVE")

    def test_d_still_untagged(self):
        # a D tag is not a session tag: its CLAIM counts as another's (even for a "27D" reader) and its RELEASE frees nothing
        cm = [c(1, at("16:50"), "CLAIM 27D #400 until 2026-11-26T17:30Z"), c(2, at("16:55"), "RELEASE 27D #400 merged")]
        for tag in ("27A", "27C"):
            with self.subTest(tag=tag):
                self.assertRefused(self.run_sm(tag, at("17:00"), cm), text="OTHER LIVE")

    def test_own_c_claim_ignored(self):
        cm = [c(1, at("14:50"), "CLAIM 27C #400 until 15:30Z")]
        self.assertClaimed(self.run_sm("27C", at("15:10"), cm), tag="27C")

    def test_c_deploy_line_released_by_c(self):
        cm = [c(1, at("16:50"), "DEPLOY 27C abc1234 until 2026-11-26T17:45Z")]
        self.assertRefused(self.run_sm("27A", at("17:00"), cm), text="OTHER LIVE")
        cm.append(c(2, at("16:55"), "RELEASE 27C deploy done"))
        self.assertClaimed(self.run_sm("27A", at("17:00"), cm), tag="27A")

    def test_c_same_protocol_outcomes_as_a_and_b(self):
        # DEPLOY slots (worker class), web-only exemption, former A blocks: C gets exactly A's and B's exit code
        for hhmm in ("15:00", "17:21", "18:10", "18:30", "22:51", "23:10", "03:00"):
            for files in (("apps/worker/x.py",), ("docs/x.md",)):
                with self.subTest(hhmm=hhmm, files=files):
                    rcs = {t: self.run_sm(t, at(hhmm), files=files).returncode for t in ("27A", "27B", "27C")}
                    self.assertEqual(len(set(rcs.values())), 1, rcs)

    def _merge_calls(self, tag):
        for ext in (".merged", ".gate.log", ".gate.mode", ".git.log", ".dry2", ".dry2rc", ".sleep.log"):
            if os.path.exists(self.state + ext):
                os.remove(self.state + ext)
        p = self.run_sm(tag, self.NOW, tail=True, extra={"MAINCI_WATCH": "fg"})
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        return [f"{m} {x}" for m, x in self.st["calls"]], [x.replace(tag, "<T>") for x in self.posts], self.side(".gate.log")

    def test_c_has_no_deploy_path_end_to_end(self):
        # a full rest-mode merge of a worker-class PR: C makes exactly B's (and A's) API calls, posts and gate runs; nobody dispatches
        ref = self._merge_calls("27B")
        for tag in ("27A", "27C"):
            with self.subTest(tag=tag):
                got = self._merge_calls(tag)
                self.assertEqual(got, ref)
                self.assertFalse([x for x in got[0] if "actions/workflows" in x or "dispatches" in x or "deployments" in x], got[0])
                self.assertFalse([x for x in got[0] if x.startswith(("POST", "PUT", "PATCH", "DELETE"))
                                  and "issues/414/comments" not in x and "issues/500/comments" not in x
                                  and not x.endswith(("ccr/ready_for_review",))], got[0])

    def test_c_has_no_deploy_path_static(self):
        # SIDE (= the tag's letter) is never read, so no branch can treat C as A or B; no deploy dispatch exists for any session
        src = open(SCRIPT).read()
        code = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith("#"))
        self.assertEqual(code.count("SIDE"), 1, "SIDE must stay write-only (assignment only)")
        self.assertIn("ME=$SESSION_TAG; SIDE=${ME: -1}", code)
        for bad in ("actions/workflows", "dispatches", "workflow_dispatch", "flyctl", "deploy-worker", "deploy-web",
                    "target=worker", "/deployments", "ME: -1}\" =", "${ME: -1} =", "${ME:2", "${SESSION_TAG: -1}", "${SESSION_TAG:2"):
            with self.subTest(bad=bad):
                self.assertNotIn(bad, code)
        # every session-tag regex is the anchored A|B|C class, never a wider one
        self.assertEqual(code.count("[0-9]{2}[ABC]"), 3)
        for wide in ("[0-9]{2}[AB]$", "[0-9]{2}[AB]|", "[0-9]{2}[A-Z]", "[0-9]{2}[A-Za-z]", "[0-9]{2}[[:alpha:]]", "[0-9]{2}[[:upper:]]",
                     "[0-9]{2}.", "[0-9]{2}[A-D]", "[0-9]{2}[ABCD]"):
            with self.subTest(wide=wide):
                self.assertNotIn(wide, code)


class SessionTagCParity(TailBase):
    """PR #919 R1 (fable B1): C gets A's/B's outcome on the ACK guard, cross-tag RELEASE, a live DEPLOY line, the two-review-file
    rule and JON_ROW; the #414 parser's tag class is anchored (^...$) on both the RELEASE and the CLAIM/DEPLOY line."""

    def test_c_unacked_note_blocks_and_only_its_own_ack_clears(self):
        cm = [c(77, at("16:00"), "NOTE 27A please read")]
        p = self.run_sm("27C", at("16:10"), cm)
        self.assertRefused(p, rc=13)
        self.assertIn("77 NOTE 27A please read", p.stdout)
        for ack in ("ACK 27A 77", "ACK 27B 77", "ACK 26C 77", "ACK 27D 77", "ACK Jon 77"):
            with self.subTest(ack=ack):
                self.assertRefused(self.run_sm("27C", at("16:10"), cm + [c(78, at("16:05"), ack)]), rc=13)
        self.assertClaimed(self.run_sm("27C", at("16:10"), cm + [c(78, at("16:05"), "ACK 27C 77")]), tag="27C")
        for tag in ("27A", "27B"):
            with self.subTest(tag=tag):
                cm2 = [c(77, at("16:00"), "NOTE Jon read"), c(78, at("16:05"), "ACK 27C 77")]
                self.assertRefused(self.run_sm(tag, at("16:10"), cm2), rc=13)

    def test_c_release_does_not_free_a_or_b_claim(self):
        for other, reader in (("27A", "27B"), ("27A", "27C"), ("27B", "27A"), ("27B", "27C")):
            with self.subTest(other=other, reader=reader):
                cm = [c(1, at("16:50"), f"CLAIM {other} #400 until 2026-11-26T17:30Z"),
                      c(2, at("16:55"), "RELEASE 27C #400 merged abc1234")]
                self.assertRefused(self.run_sm(reader, at("17:00"), cm), text="OTHER LIVE")

    def test_live_deploy_line_blocks_c_worker_pr(self):
        for body in ("DEPLOY Jon abc1234 until 2026-11-26T17:45Z", "DEPLOY 27B abc1234 until 2026-11-26T17:45Z"):
            with self.subTest(body=body):
                cm = [c(1, at("16:50"), body)]
                self.assertRefused(self.run_sm("27C", at("17:00"), cm), text="OTHER LIVE")
                cm2 = cm + [c(2, at("16:55"), "RELEASE 27C deploy done")]
                self.assertRefused(self.run_sm("27C", at("17:00"), cm2), text="OTHER LIVE")

    def test_c_needs_two_different_review_files(self):
        p = self.run_sm("27C", at("15:00"), args=["500", SHA, self.rv1, self.rv1])
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        self.assertEqual(self.posts, [])

    def test_c_jon_row_reaches_the_gate(self):
        for ext in (".merged", ".gate.log", ".gate.mode", ".git.log", ".dry2", ".dry2rc", ".sleep.log"):
            if os.path.exists(self.state + ext):
                os.remove(self.state + ext)
        p = self.run_sm("27C", self.NOW, tail=True, extra={"MAINCI_WATCH": "fg", "JON_ROW": "4242"})
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        gl = self.side(".gate.log")
        self.assertEqual(len(gl), 2, gl)
        self.assertTrue(gl[0].startswith("DRY_RUN=1 JON_ROW=4242 JON_PR=500 500 "), gl)
        self.assertTrue(gl[1].startswith("DRY_RUN= JON_ROW=4242 JON_PR=500 500 "), gl)

    def test_parser_tag_is_anchored_for_claim_and_release(self):
        for who in ("27CC", "127C", "27AC", "27c", "x27C", "27C:", "Jonx", "xJon", "27C27C", "27A27C", "Jon27C", "27CJon"):
            for reader in ("27A", "27C"):
                with self.subTest(who=who, reader=reader):
                    cm = [c(1, at("16:50"), f"CLAIM {who} #400 until 2026-11-26T17:30Z"),
                          c(2, at("16:55"), f"RELEASE {who} #400 merged")]
                    self.assertRefused(self.run_sm(reader, at("17:00"), cm), text="OTHER LIVE")


# v2.2.2's exact call sequence of a rest-mode merge of a worker PR (the TailBase happy path), recorded from 022aa88 (MQ2 head)
V222_REST = """GET pulls/500/files?per_page=100|GET pulls/500/files?per_page=100|GET pulls?state=open&per_page=100|GET issues/414
GET issues/414/comments?per_page=100&page=1|GET git/ref/heads/v3/main|GET rules/branches/v3/main|GET commits/C/check-runs?per_page=100&page=1
GET issues/414|GET issues/414/comments?per_page=100&page=1|GET issues/414|GET issues/414/comments?per_page=100&page=1|POST issues/414/comments
GET issues/414|GET issues/414/comments?per_page=100&page=1|POST pulls/500/ccr/ready_for_review|GET pulls/500|GET compare/v3/main...A
GET commits/A/check-runs?per_page=100&page=1|GET commits/A/check-runs?per_page=100&page=1|GET git/ref/heads/v3/main
GET commits/C/check-runs?per_page=100&page=1|GET issues/414|GET issues/414/comments?per_page=100&page=1|GET compare/v3/main...A
GET issues/414|GET issues/414/comments?per_page=100&page=1|GET issues/414|GET issues/414/comments?per_page=100&page=1|POST issues/500/comments
POST issues/500/comments|POST issues/500/comments|GET git/ref/heads/v3/main|GET pulls/500|POST issues/414/comments
GET commits/B/check-runs?per_page=100&page=1|GET commits/B/check-runs?per_page=100&page=1|POST issues/414/comments"""
DEP = "DEPLOY Jon abc1234 until 18:50Z"
SLOT18 = "DEPLOY slot 2026-11-26T18:00Z–18:30Z"


class R2R4(QueueBase):
    """v2.3 (MQ3, AGENTS.md Merge flow v1.0): R2 = no behind check / update-branch in MERGE_MODE=queue (rest unchanged); R4 = DEPLOY
    slots and posted DEPLOY lines refuse only worker-class PRs (apps/worker/** or a root lockfile, by the full paged files list incl.
    rename sources; unreadable / malformed / capped / count mismatch / moved head = worker). Runs fan out (CI runtime)."""
    WEB_RN = {"filename": "apps/web/b.ts", "previous_filename": "apps/web/a.ts", "status": "renamed"}
    INTO = {"filename": "apps/worker/src/a.py", "previous_filename": "apps/web/a.py", "status": "renamed"}
    OUTOF = {"filename": "apps/web/a.py", "previous_filename": "apps/worker/src/a.py", "status": "renamed"}

    def test_rest_mode_calls_are_v222_plus_the_r4_reads(self):
        # rest mode, worker PR: the same calls as v2.2.2 in the same order; the only differences are the R4 reads: the freeze listing
        # is page 1 of the classification read (&page=1 added) and the pre-gate re-read (PR changed_files + files page 1) after the
        # base gate's behind check; a behind PR still takes rest mode's update-branch (the tail stub refuses it → exit 5)
        exp = [x.replace("/A", "/" + "a" * 40).replace("...A", "..." + "a" * 40).replace("/C/", "/" + C40 + "/").replace("/B/", "/" + B40 + "/")
               for x in V222_REST.replace("\n", "|").split("|")]
        exp[0] += "&page=1"
        exp[25:25] = ["GET pulls/500", "GET pulls/500/files?per_page=100&page=1"]
        exp[1:1] = ["GET pulls/500"]   # v2.6: the title/labels read (every run unless the paths already say 3M)
        # v2.3.1: every check-runs read is followed by the commit's workflow runs read (deploy-workflow check suites)
        exp = [y for x in exp for y in ([x, "GET actions/runs?head_sha=" + x.split("/")[1] + "&per_page=100&page=1"]
                                        if x.startswith("GET commits/") and "/check-runs" in x else [x])]
        h, h2 = self.fan([({}, {}), ({}, {"behind_tail": 1})])
        self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
        self.assertEqual([x.replace("repos/JDC000000/stem-loops/", "") for x in h.calls()], exp)
        self.assertIn("R4 class: worker (touches apps/worker/x.py)", h.p.stdout)
        self.assertEqual(h.side(".gate.mode"), ["rest", "rest"])   # v2.3: MERGE_MODE unset → rest passed to the DRY_RUN and the real run
        self.assertEqual(h2.p.returncode, 5, h2.p.stdout + h2.p.stderr)
        self.assertEqual(h2.posts[-1], "RELEASE 23B #500 not merged (update-branch)")
        self.assertIn("PUT repos/JDC000000/stem-loops/pulls/500/update-branch", h2.calls())

    def test_r2_queue_never_behind_checks_or_updates(self):
        # queue: 3 behind before and 1 behind after the base wait → still enqueued and merged, never a compare / update-branch call;
        # rest: the same "behind after the base wait" is still exit 5 (v2.2.2)
        # q3: queue by DEFAULT_MERGE_MODE with MERGE_MODE unset in the environment: the gate still gets MERGE_MODE=queue explicitly
        q, q2, r, q3 = self.fan([(Q, {"queue": "merge", "behind_tail": 3}), (Q, {"queue": "merge", "behind_after_wait": 1}),
                                 ({}, {"behind_after_wait": 1}), ({}, {"queue": "merge", "behind_tail": 3, "_default_mode": "queue"})])
        for h in (q, q2, q3):
            self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
            self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
            self.assertFalse([x for x in h.calls() if "update-branch" in x or "/compare/" in x], h.calls())
            self.assertIn("MERGE_MODE=queue: no behind check / update-branch, R2", h.p.stdout)
            self.assertEqual(h.side(".gate.mode"), ["queue", "queue"])   # both DRY_RUNs: gate v3.8 waives its behind guard in queue mode
        self.assertEqual(r.p.returncode, 5, r.p.stdout + r.p.stderr)
        self.assertEqual(r.posts[-1], "RELEASE 23B #500 not merged (behind v3/main ccccccc after the base wait: 1; re-run)")
        self.assertEqual(r.side(".gate.mode"), [])

    def test_r2_prepare(self):
        pq = {"_pre": True, "_tag": "23A", "prep": True, "behind": 2}
        jobs = [(Q, pq), ({}, dict(pq)), ({"MERGE_MODE": "bogus"}, pq), ({"MERGE_MODE": ""}, pq), (Q, {**pq, "rs_status": "behind"})]
        hs = [self._prep_run(j) for j in jobs]   # prepare runs are short: no fan needed
        q, rest, bad, empty, nd = hs
        self.assertEqual(q.p.returncode, 0, q.p.stdout + q.p.stderr)
        self.assertFalse([x for x in q.calls() if "update-branch" in x or "/compare/v3/main" in x], q.calls())
        self.assertIn("PREPARED #500 head " + "a" * 40, q.p.stdout)
        self.assertEqual(rest.p.returncode, 0, rest.p.stdout + rest.p.stderr)
        self.assertIn("PUT repos/JDC000000/stem-loops/pulls/500/update-branch", rest.calls())   # rest: unchanged (v2.0)
        self.assertIn("PREPARED #500 head " + "d" * 40, rest.p.stdout)
        for h in (bad, empty):
            self.assertEqual(h.p.returncode, 2, h.p.stdout + h.p.stderr)
            self.assertIn("MERGE_MODE must be rest or queue", h.p.stdout)
            self.assertEqual(h.st.get("calls", []), [])
        self.assertEqual(nd.p.returncode, 5, nd.p.stdout + nd.p.stderr)   # head not a descendant of the reviewed sha: still refused

    def _prep_run(self, job):
        h = type(self)(self._testMethodName); h.setUp()
        st = {k: v for k, v in job[1].items() if not k.startswith("_")}
        if job[1].get("_default_mode"):   # v2.3 R1: a copy of the script with DEFAULT_MERGE_MODE=<this> (as in fan)
            with open(SCRIPT) as fh:
                src = fh.read()
            self.assertEqual(src.count("\nDEFAULT_MERGE_MODE=rest "), 1)
            st["script"] = os.path.join(h.tmp, "session-merge.sh")
            with open(st["script"], "w") as fh:
                fh.write(src.replace("\nDEFAULT_MERGE_MODE=rest ", "\nDEFAULT_MERGE_MODE=" + job[1]["_default_mode"] + " "))
        h.p = h.run_sm("23A", at("15:00"), args=["prepare", "500", SHA], extra=job[0], **st)
        return h

    def test_r4_class_rule_on_one_page(self):
        # the classification rule itself (WORKER_RE + CLASS_JQ, read from the script) on one files page, without a run (CI runtime);
        # the end-to-end runs below pin paging, read errors, the slot and DEPLOY checks
        with open(SCRIPT) as fh:
            src = fh.read()
        rx = src.split("\nWORKER_RE='", 1)[1].split("'", 1)[0]
        prog = src.split("\nCLASS_JQ='", 1)[1].split("'\n", 1)[0]
        def cls(page):
            r = subprocess.run(["jq", "-r", "--arg", "re", rx, prog], input=json.dumps(page), capture_output=True, text=True)
            return r.stdout.rstrip("\n").split("\t") if r.returncode == 0 else "error"
        f = lambda *xs: [x if isinstance(x, dict) else {"filename": x} for x in xs]
        web = [f("apps/web/x.ts"), f("docs/x.md", "scripts/session-merge.sh", "packages/types/a.ts"), [self.WEB_RN], f(),
               f("apps/worker2/x.py", "apps/workers.md", "docs/apps/worker/x.md", "apps/Worker/x.py", "apps/worker", "xapps/worker/a"),
               f("x/pnpm-lock.yaml", "apps/web/package-lock.json", "pnpm-lock.yaml.bak", "requirements/x.txt", "docs/uv.lock"),
               f({"filename": "a.md", "previous_filename": None, "status": "modified"})]
        for page in web:
            with self.subTest(page=page):
                self.assertEqual(cls(page), [str(len(page)), ""])
        worker = [(f("apps/worker/src/x.py"), "apps/worker/src/x.py"), (f("docs/a.md", "apps/worker/migrations/1.sql"), "apps/worker/migrations/1.sql"),
                  ([self.INTO], "apps/worker/src/a.py"), ([self.OUTOF], "apps/worker/src/a.py"),
                  (f({"filename": "a.md", "previous_filename": "apps/worker/b.md", "status": "copied"}), "apps/worker/b.md")]
        worker += [(f("docs/a.md", lf), lf) for lf in ("package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock", "poetry.lock",
                                                         "requirements.txt", "requirements-prod.txt")]
        for page, hit in worker:
            with self.subTest(page=page):
                self.assertEqual(cls(page), [str(len(page)), hit])
        for bad in (None, {}, "x", [1], [None], f(None), [{"name": "a"}], f({"filename": 5}), f({"filename": "a.md", "status": "renamed"}),
                    f({"filename": "a.md", "previous_filename": None, "status": "renamed"}), f({"filename": "a.md", "previous_filename": 5}),
                    f({"filename": "a.md", "previous_filename": ["apps/worker/x"]})):
            with self.subTest(bad=bad):
                self.assertEqual(cls(bad), "error")

    def test_r4_claim_in_a_slot_by_class(self):
        big = [f"docs/{i}.md" for i in range(150)]
        jobs = [({}, {"_pre": True, "files": ["apps/web/x.ts"]}, at(t)) for t in ("17:21", "18:10", "23:10")]
        jobs += [({}, {"_pre": True, "files": [self.WEB_RN]}, at("18:10")),
                 ({}, {"_pre": True, "files": big}, at("18:10")), ({}, {"_pre": True, "files_n": 100}, at("18:10"))]
        nweb = len(jobs)
        worker = [(["apps/worker/src/x.py"], "touches apps/worker/src/x.py"), (["pnpm-lock.yaml"], "touches pnpm-lock.yaml"),
                  ([self.OUTOF], "touches apps/worker/src/a.py"), ([{"filename": "a.md", "status": "renamed"}], "files page 1 malformed"),
                  (big[:120] + ["apps/worker/x.py"] + big[120:], "touches apps/worker/x.py")]
        jobs += [({}, {"_pre": True, "files": f}, at("23:10")) for f, _ in worker]
        wx = [(big, "files page 2 unreadable"), (["docs/a.md"], "files page 1 unreadable"),
              (None, "3000+ files listed (the files API lists at most 3000)"), ("null", "files page 1 malformed")]
        jobs += [({}, {"_pre": True, "files": big, "files_fail_pages": [2]}, at("18:10")),
                 ({}, {"_pre": True, "files_fail_pages": [1]}, at("18:10")),
                 ({}, {"_pre": True, "files_n": 3000}, at("18:10")),
                 ({}, {"_pre": True, "files_raw": "null"}, at("18:10"))]
        hs = self.fan(jobs)
        for h in hs[:nweb]:
            with self.subTest(files=str(h.st.get("files", h.st.get("files_n")))[:80]):
                h.assertClaimed(h.p, tag="23B")
                self.assertIn("R4 class: web/docs (", h.p.stdout)
        self.assertIn("150 files, none under apps/worker/", hs[nweb - 2].p.stdout)     # both pages read
        self.assertEqual(hs[nweb - 2].st["files_reads"], 3)                             # pages 1+2, then the shared-file read
        self.assertIn("R4 class: web/docs (100 files", hs[nweb - 1].p.stdout)           # a full page 1 → page 2 (empty) read
        for (f, why), h in zip(worker + wx, hs[nweb:]):
            with self.subTest(files=str(f)[:80], why=why):
                h.assertRefused(h.p, text="DEPLOY slot")
                self.assertIn(f"R4 class: worker ({why})", h.p.stdout)
        self.assertEqual(hs[nweb + len(worker) - 1].st["files_reads"], 3)   # pages 1-2 (stops at the worker hit) + the shared-file read
        self.assertEqual(hs[nweb + len(worker) + 2].st["files_reads"], 31)   # 30 full pages, no 31st page + the shared-file read

    def test_r4_posted_deploy_by_class(self):
        cm = [c(1, at("16:55"), DEP)]
        jobs = [({}, {"_pre": True, "files": ["apps/web/x.ts"], "comments": cm}),
                ({}, {"_pre": True, "files": ["docs/x.md"], "comments": [c(1, at("16:55"), "DEPLOY until 17:50Z")]}),
                ({}, {"_pre": True, "comments": cm}),
                ({}, {"_pre": True, "files": ["docs/x.md"], "files_fail_pages": [1], "comments": cm}),
                ({}, {"_pre": True, "files": ["apps/web/x.ts"], "comments": [c(1, at("16:55"), "CLAIM 23A #600 until 17:50Z")]})]
        web, web2, wk, unread, claim = self.fan(jobs)
        for h in (web, web2):
            h.assertClaimed(h.p, tag="23B")
        for h, line in ((wk, DEP), (unread, DEP), (claim, "CLAIM 23A #600 until 17:50Z")):
            h.assertRefused(h.p, text="OTHER LIVE: " + line)

    def test_r4_rest_merge_in_a_slot_and_the_pregate_reread(self):
        t, t17 = at("18:05"), at("17:00")
        wk = ["apps/web/x.ts", "apps/worker/x.py"]
        jobs = [({}, {"files": ["apps/web/x.ts"]}, t),
                ({}, {"files": ["apps/web/x.ts"], "files2": wk}, t),
                ({}, {"files": ["apps/web/x.ts"], "files_fail_late": True}, t),
                ({}, {"files": ["apps/web/x.ts"], "changed_files": 2}, t),
                ({}, {"files": ["apps/web/x.ts"], "class_head": "d" * 40}, t),
                ({}, {"files": ["apps/web/x.ts"], "inject_on_pr_ci": DEP}, t),
                ({}, {"files": ["apps/web/x.ts"], "files2": wk, "inject_on_pr_ci": DEP}, t17)]
        ok, late, err, cnt, mv, dep, late_dep = self.fan(jobs)
        for h in (ok, dep):
            self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
            self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
            self.assertEqual(len(h.side(".gate.log")), 2)
        for h, why in ((late, "touches apps/worker/x.py"), (err, "files page 1 unreadable"), (cnt, "listed 1 files, the PR has changed_files=2"),
                       (mv, "PR head/changed_files unreadable or head moved")):
            with self.subTest(why=why):
                self.assertEqual(h.p.returncode, 3, h.p.stdout + h.p.stderr)
                self.assertEqual(h.posts[-1], f"RELEASE 23B #500 not merged (now: {SLOT18})")
                self.assertIn(f"R4 class: worker ({why})", h.p.stdout)
                self.assertEqual(h.side(".gate.log"), [])
        # the re-read class also feeds the pre-gate DEPLOY-line check (web at the claim, worker at the re-read)
        self.assertEqual(late_dep.p.returncode, 3, late_dep.p.stdout + late_dep.p.stderr)
        self.assertIn("window taken: " + DEP, late_dep.p.stdout)
        self.assertEqual(late_dep.side(".gate.log"), [])

    def test_r4_queue_enqueue_and_polls_by_class(self):
        late = at("17:14") + 1   # the 2700 s wait + 60 s crosses the 18:00Z slot (worker: exit 3, test_default_wait_pinned_by_slot_edge)
        w = {**Q, "QUEUE_WAIT_SECS": "100"}
        web = ["apps/web/x.ts"]; wk = ["apps/web/x.ts", "apps/worker/x.py"]
        jobs = [(Q, {"queue": "merge", "files": web}, late),
                (Q, {"queue": "merge", "files": web, "files2": wk}, late),
                (Q, {"queue": "merge", "files": wk, "files2": web}, late),   # the re-read never lowers the class (worker stays worker)
                # web: starts 17:30 (claim and the 2700 s wait cross the 18:00Z slot), poll 2 runs at 18:05 inside it, poll 3 merges
                (Q, {"queue": "merge", "files": web, "on_poll": {"2": {"_clock": at("18:05")}}}, at("17:30")),
                (w, {"queue": "stay", "files": web, "files2": wk, "on_poll": {"2": {"_clock": at("18:00")}}}),
                (w, {"queue": "merge", "files": web, "on_poll": {"2": {"_inject": DEP}}}),
                (w, {"queue": "stay", "files": web, "files2": wk, "on_poll": {"2": {"_inject": DEP}}})]
        ok, late_wk, stay_wk, poll_ok, poll_wk, dep_ok, dep_wk = self.fan(jobs)
        for h in (ok, poll_ok, dep_ok):
            self.assertEqual(h.p.returncode, 0, h.p.stdout + h.p.stderr)
            self.assertEqual(h.posts[-2], "RELEASE 23B #500 merged bbbbbbb")
            self.assertEqual(len(h.amc("PUT")), 1)
        for h in (late_wk, stay_wk):
            self.assertEqual(h.p.returncode, 3, h.p.stdout + h.p.stderr)
            self.assertEqual(h.amc("PUT"), [])
            self.assertEqual(h.posts[-1], f"RELEASE 23B #500 not merged (queue wait would cross: {SLOT18})")
        self.assertIn("R4 class: worker (touches apps/worker/x.py): DEPLOY slots", stay_wk.p.stdout.split("base v3/main")[-1])
        poll_wk.assertAborted(poll_wk.p, 3, f"protocol while queued: {SLOT18}")
        dep_wk.assertAborted(dep_wk.p, 3, f"another CLAIM/DEPLOY is live while queued: {DEP}")
        for h in (poll_wk, dep_wk):
            self.assertEqual(h.st["qpolls"], 2)
            self.assertEqual(h.st["files_reads"], 3)   # pre-claim class + shared-file read + ONE pre-gate re-read: never per poll

    # ---- v2.3 R1 fixes (PR #827 round 1) ----
    RULES = "GET repos/JDC000000/stem-loops/rules/branches/v3/main"

    def test_r2_queue_needs_a_merge_queue_rule(self):
        # fable B2: queue mode (by MERGE_MODE or by DEFAULT_MERGE_MODE) with a behind PR and NO merge_queue rule in the v3/main
        # ruleset, or an unreadable ruleset: refused before any claim / un-draft / waiver / ccr/auto_merge (exit 2 / exit 11), and the
        # ruleset read is the only call; prepare likewise. With the rule (stub default) the same runs pass (the tests above).
        b = {"queue": "merge", "behind_tail": 3}
        jobs = [(Q, {**b, "no_merge_queue": True}), (Q, {**b, "mq_fail": True}),
                ({}, {**b, "no_merge_queue": True, "_default_mode": "queue"}), ({}, {**b, "mq_fail": True, "_default_mode": "queue"})]
        pq = {"_pre": True, "_tag": "23A", "prep": True, "behind": 2}
        runs = self.fan(jobs) + [self._prep_run((Q, {**pq, "no_merge_queue": True})), self._prep_run((Q, {**pq, "mq_fail": True}))]
        # fable R2 B4 (W11): prepare with queue mode taken from DEFAULT_MERGE_MODE (MERGE_MODE unset) is refused the same way
        runs += [self._prep_run(({}, {**pq, "no_merge_queue": True, "_default_mode": "queue"})),
                 self._prep_run(({}, {**pq, "mq_fail": True, "_default_mode": "queue"}))]
        self.assertEqual(len(runs), 8)
        for h, rc in zip(runs, (2, 11, 2, 11, 2, 11, 2, 11)):
            with self.subTest(rc=rc, calls=h.calls()):
                self.assertEqual(h.p.returncode, rc, h.p.stdout + h.p.stderr)
                self.assertIn("MERGE_MODE=queue refused: " + ("the v3/main ruleset has no merge_queue rule" if rc == 2
                              else "v3/main ruleset unreadable (fail closed)"), h.p.stdout)
                self.assertEqual(h.calls(), [self.RULES])
                self.assertEqual(h.posts, []); self.assertEqual(h.side(".gate.log"), [])
        # rest mode never reads it: an unreadable merge_queue read changes nothing (v2.2.2 calls; behind → update-branch, exit 5)
        (r,) = self.fan([({}, {"behind_tail": 1, "mq_fail": True})])
        self.assertEqual(r.p.returncode, 5, r.p.stdout + r.p.stderr)
        self.assertEqual(r.posts[-1], "RELEASE 23B #500 not merged (update-branch)")
        self.assertNotIn(self.RULES, r.calls()[:1])

    def test_r2_prepare_honours_default_merge_mode(self):
        # fable B3 S32: prepare with DEFAULT_MERGE_MODE=queue (script copy) and MERGE_MODE unset, 2 behind: no v3/main compare, no
        # update-branch, exit 0; DEFAULT_MERGE_MODE=rest (the shipped script) with the same state still updates
        pq = {"_pre": True, "_tag": "23A", "prep": True, "behind": 2}
        q = self._prep_run(({}, {**pq, "_default_mode": "queue"}))
        self.assertEqual(q.p.returncode, 0, q.p.stdout + q.p.stderr)
        self.assertFalse([x for x in q.calls() if "update-branch" in x or "/compare/v3/main" in x], q.calls())
        self.assertIn("MERGE_MODE=queue: no behind check, no update-branch", q.p.stdout)
        self.assertIn("PREPARED #500 head " + "a" * 40, q.p.stdout)
        r = self._prep_run(({}, dict(pq)))
        self.assertIn("PUT repos/JDC000000/stem-loops/pulls/500/update-branch", r.calls())

    def test_r2_queue_pr_head_read_error_after_undraft(self):
        # fable B3 S43: queue mode, the PR read right after the un-draft fails: exit 11, no gate run, RELEASE "not merged (aborted)"
        (h,) = self.fan([(Q, {"queue": "merge", "fail_pr_after_ready": True})])
        self.assertEqual(h.p.returncode, 11, h.p.stdout + h.p.stderr)
        self.assertEqual(h.side(".gate.log"), []); self.assertEqual(h.amc("PUT"), [])
        self.assertTrue(h.posts[0].startswith("CLAIM 23B #500 until "), h.posts)
        self.assertEqual(h.posts[-1], "RELEASE 23B #500 not merged (aborted)")

    def test_r4_protocol_expiry_applies_to_web_class(self):
        # sonnet F1 (S25): PROTOCOL_VALID_TO (2027-01-15T00:00Z since v2.3.2) refuses a web-class PR too, at the claim: exit 3, no CLAIM
        for now in (ts("2027-01-15T00:00:00Z"), ts("2027-01-16T15:00:00Z")):
            with self.subTest(now=now):
                p = self.run_sm("23B", now, files=["docs/x.md", "apps/web/x.ts"])
                self.assertRefused(p, 3, "expired")
                self.assertIn("R4 class: web/docs", p.stdout)


if __name__ == "__main__":
    unittest.main()
