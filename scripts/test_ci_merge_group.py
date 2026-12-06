"""Pins the merge-queue prep of the workflows (R2b option (a), Jon LEDGER-26B row 16, PR-MQ1).

Before ruleset 26478884 can turn GitHub's merge queue on, every REQUIRED status check must report on the queue's
merge_group refs (refs/heads/gh-readonly-queue/v3/main/pr-N-<sha>). A missing trigger makes every queue entry wait
forever; worse, a required job SKIPPED by its `if:` counts as passing for the queue, so the entry merges without that
check (and the deploy gate then refuses the SHA). What this file checks, across EVERY workflow in .github/workflows/:

  * every context in scripts/ci_green_gate.py REQUIRED_CONTEXTS is the name of a job (matrix names expanded as a
    wildcard), so the checks below are not vacuous;
  * every workflow holding such a job is triggered by `merge_group: types: [checks_requested]`, and ci.yml keeps
    its push and pull_request triggers;
  * on merge_group, each required job and every job it `needs` (transitively; inline, flow or block lists) RUNS:
    its job-level `if:` (absent, or evaluated below) is true; its body (steps' `if:` in any scalar style, `env:`,
    `run:`) never reads the event, the ref, the actor or the workflow ref (github.event*/ref*/head_ref/base_ref/
    actor/workflow_ref, toJSON(github), github[...], GITHUB_EVENT_*, GITHUB_REF*, GITHUB_WORKFLOW_REF, ...), nor does
    the workflow-level `env:`/`defaults:`, so no step or shell gate can skip work on the queue; and it has no job-level
    `concurrency:`. One exception, pinned exactly: job `changes` (the R6 path filter, a need of the gated
    journeys and PG 17 worker jobs) passes `EVENT_NAME: ${{ github.event_name }}` to scripts/ci_changes.py, which
    runs everything for any event but pull_request (test_path_filter_runs_everything_on_merge_group_and_push).
    This is a text denylist: a shell gate that does not name a `GITHUB_*` variable (git state such
    as `git rev-parse --abbrev-ref HEAD`, `env | grep gh-readonly-queue`, ...) is not visible to it;
  * no job that reads a secret (secrets.X, secrets[...], toJSON(secrets), inside format() too), github.token,
    toJSON(github) or github.* (which hold the token), an `environment:`, `secrets: inherit`, or calls a reusable
    workflow (job-level `uses:`, whose called jobs get the token and their own environments) runs on merge_group at
    all, and no `${{ }}` holding a secret sits in a comment (GitHub expands it inside `run:` text, where `#` is not
    a YAML comment),
    even if it runs on push (queue code is not yet merged; F-G3 keeps the Stripe secrets on push to v3/main);
  * ci.yml's workflow concurrency never cancels a merge_group run and never shares its group with another run;
  * auto-merge.yml's post-CI path does not start on a merge_group CI run, and deploy.yml stays dispatch-only.

`if:` expressions are evaluated by a small GitHub-expression evaluator (==, !=, &&, ||, !, parentheses,
always/success/contains/startsWith/format, `.*.` object filters), with GitHub's loose equality (mismatched types are
compared as numbers, so `github.head_ref != ''` is false when head_ref is null or ''). An unknown function, context,
`github.<key>`, unmodelled `github.event.<key>` (only the payload's own keys, plus the event objects that are null on
the event under test, such as pull_request on merge_group), unmodelled `github.event.merge_group.<key>`, or any key of
inputs/needs/vars/env/matrix/steps/runner raises, so a new kind of condition cannot be read as "runs" by accident.
Quoted (`"if":`) and spaced (`if :`) YAML keys are normalised before parsing. Context names are matched without case
(GitHub's are case-insensitive), in the evaluator and in both denylists.

The workflow-level checks (event/ref in `env:`/`defaults:`, any secret or `toJSON(github)`) run on everything outside
the `jobs:` block, wherever it is written (`outside_jobs`). `jobs()` fails closed: a job must be `  job-id:` alone on
its line (block style); a flow-style job, a 0-3-space line that is not a job id, a job-level line that is not a key,
a job whose first key is not indented exactly 4 spaces, or a duplicate id raises (so `    steps:` followed by
`    - run:` at the same indent, valid YAML, is refused: indent the list items), and the job ids found must equal the `  id:` lines of the raw text (so a column-0 comment or a
trailing comment cannot hide a job). A required job (or one it needs) may not call a reusable workflow (`uses:`).

Stdlib only: the job that runs scripts/test_*.py (python-syntax-and-markers) installs no packages, so PyYAML is not
importable there and the workflows are parsed as text.

Like scripts/test_browser_journeys_shards.py. Run: python3 -m unittest scripts/test_ci_merge_group.py
"""
import contextlib
import glob
import importlib.util
import io
import os
import re
import subprocess
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WF_DIR = os.path.join(ROOT, ".github", "workflows")
REPO = "JDC000000/stem-loops"
QUEUE_REF = "refs/heads/gh-readonly-queue/v3/main/pr-1-" + "a" * 40
SECRET_RE = re.compile(r"\bsecrets\s*[.\[),]|\bgithub\s*(\.\s*token\b|\[\s*['\"]token)|\bgithub\s*\.\s*\*|[(,]\s*github\s*[),]|^    (environment|secrets|uses):", re.M | re.I)
EVENT_RE = re.compile(r"github\s*\.\s*(\*|(event|ref|head_ref|base_ref|actor|triggering_actor|workflow_ref|workflow_sha)\w*)|[(,]\s*github\s*[),]|\bgithub\s*\[|GITHUB_(EVENT|REF|HEAD_REF|BASE_REF|ACTOR|TRIGGERING_ACTOR|WORKFLOW_REF|WORKFLOW_SHA)\w*", re.I)
# R6 path filter (scripts/ci_changes.py). The ONE exception to "a required job's needs never read the event": job
# `changes` of ci.yml passes github.event_name to scripts/ci_changes.py on exactly this line, and that script runs
# everything for any event but pull_request (merge_group included). Pinned below and in scripts/test_ci_path_filter.py.
PATH_FILTER_JOB = ("ci.yml", "changes")
PATH_FILTER_EVENT_LINE = "          EVENT_NAME: ${{ github.event_name }}"
PATH_FILTER_RUN_LINE = "        run: python3 -I scripts/ci_changes.py"
NULL_EVENT_KEYS = ("pull_request", "workflow_run", "merge_group", "issue", "review", "label", "inputs")  # absent (null) unless the payload under test holds them


def load_gate():
    spec = importlib.util.spec_from_file_location("ci_green_gate", os.path.join(ROOT, "scripts", "ci_green_gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def strip_comments(text):
    out = []
    for line in text.split("\n"):
        if line.lstrip().startswith("#"):
            continue
        out.append(re.sub(r"\s+#\s.*$", "", line))
    return "\n".join(out)


def normalise_keys(text):
    """`"if":`, `'needs':` and `if :` are the same YAML keys as `if:`; rewrite them so every parser below sees them."""
    out = []
    for line in text.split("\n"):
        line = re.sub(r"""^(\s*(?:- )?)(["'])([\w-]+)\2[ \t]*:(?=\s|$)""", r"\1\3:", line)
        line = re.sub(r"^(\s*(?:- )?[\w-]+)[ \t]+:(?=\s|$)", r"\1:", line)
        out.append(line)
    return "\n".join(out)


def top_block(text, k):
    """Lines of a top-level `k:` block (k at column 0), or None."""
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if re.match(rf"^{re.escape(k)}:\s*$", line):
            buf = []
            for l2 in lines[i + 1:]:
                if re.match(r"^\S", l2):
                    break
                buf.append(l2)
            return "\n".join(buf)
    return None


def outside_jobs(text):
    """The workflow without its `jobs:` block (comments stripped): what applies to every job, wherever it is written."""
    return re.sub(r"(?ms)^jobs:[ \t]*\n.*?(?=^\S|\Z)", "", strip_comments(text))


def triggers(text):
    """{event: block text} for the 2-space keys under `on:`."""
    block = top_block(strip_comments(text), "on")
    assert block is not None, "workflow has no block-style `on:`"
    out, cur = {}, None
    for line in block.split("\n"):
        m = re.match(r"^  ([a-z_]+):\s*(.*)$", line)
        if m:
            cur = m.group(1)
            out[cur] = m.group(2)
        elif cur and line.strip():
            out[cur] += "\n" + line
    return out


def jobs(text):
    """{job_id: job text (comments stripped)} for every top-level job under `jobs:`. Fails closed on any other shape."""
    block = top_block(strip_comments(text), "jobs")
    assert block is not None, "workflow has no block-style `jobs:`"
    out, cur = {}, None
    for line in block.split("\n"):
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            cur = m.group(1)
            assert cur not in out, f"duplicate job id {cur!r}"
            out[cur] = []
            continue
        assert not re.match(r"^ {0,3}\S", line), f"cannot parse job header {line!r}: write `  job-id:` alone on its line"
        assert not re.match(r"^    (?![A-Za-z_-]+:(\s|$))\S", line), f"cannot parse job-level key {line!r}"
        if line.strip():
            assert cur is not None, f"job text before the first `  job-id:` line: {line!r}"
            assert out[cur] or re.match(r"^    \S", line), f"job {cur!r}: indent its keys by 4 spaces, got {line!r}"
            out[cur].append(line)
    # Cross-check against the RAW text: every `  id:` line under `jobs:` (to the next column-0 line that is not a
    # comment) is one job, so a comment, a trailing comment or a flow-style job can never hide one.
    raw, inside = [], False
    for line in text.split("\n"):
        if re.match(r"^jobs:[ \t]*(#.*)?$", line):
            inside = True
            continue
        if inside and re.match(r"^[^\s#]", line):
            inside = False
        if inside:
            m = re.match(r"^  ([A-Za-z0-9_-]+):", line)
            if m:
                raw.append(m.group(1))
    assert sorted(raw) == sorted(out), f"jobs() found {sorted(out)}, the raw text has {sorted(raw)}"
    return {k: "\n".join(v) for k, v in out.items()}


def job_key(job, k):
    """A job-level (4-space) key's value; `>`/`|` blocks are joined. None when absent."""
    lines = job.split("\n")
    for i, line in enumerate(lines):
        m = re.match(rf"^    {re.escape(k)}:[ ]*(.*?)\s*$", line)
        if not m:
            continue
        v = m.group(1)
        if v in (">", ">-", "|", "|-"):
            buf = []
            for l2 in lines[i + 1:]:
                if l2.strip() and not l2.startswith("      "):
                    break
                buf.append(l2.strip())
            v = " ".join(x for x in buf if x)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
            v = v[1:-1]  # a YAML-quoted scalar; a bare expression keeps its inner quotes
        return v
    return None


def needs(job):
    """Ids a job `needs`: inline scalar, flow list (one or several lines) or block list. Fails closed."""
    lines = job.split("\n")
    for i, line in enumerate(lines):
        m = re.match(r"^    needs:(.*)$", line)
        if not m:
            continue
        v = m.group(1)
        for l2 in lines[i + 1:]:
            if l2.strip() and not l2.startswith("      "):
                break
            v += " " + l2
        ids = re.findall(r"[A-Za-z0-9_-]*[A-Za-z0-9_]", v)
        assert ids, f"cannot parse needs: {v!r}"
        return ids
    return []


# ---------------------------------------------------------------- GitHub expression evaluator (fail closed)

TOKEN_RE = re.compile(r"\s*(?:(?P<str>'(?:[^']|'')*')|(?P<num>-?\d+(?:\.\d+)?)|(?P<op>==|!=|&&|\|\||!|\(|\)|,)"
                      r"|(?P<id>[A-Za-z_][A-Za-z0-9_-]*(?:\.(?:\*|[A-Za-z_][A-Za-z0-9_-]*))*))")


class ExprError(Exception):
    pass


def tokenize(s):
    pos, out = 0, []
    s = s.strip()
    while pos < len(s):
        m = TOKEN_RE.match(s, pos)
        if not m or m.end() == pos:
            raise ExprError(f"cannot tokenize at {s[pos:]!r}")
        pos = m.end()
        kind = m.lastgroup
        out.append((kind, m.group(kind)))
    return out


def truthy(v):
    if isinstance(v, float) and v != v:
        return False  # NaN is falsy in GitHub expressions
    return v not in (None, False, 0, "")


def resolve(path, ctx):
    parts = path.lower().split(".")  # context and property names are case-insensitive in GitHub expressions
    if parts[0] not in ctx:
        raise ExprError(f"unknown context {parts[0]!r}")
    if parts[0] == "github" and len(parts) > 1 and parts[1] not in ctx["github"]:
        raise ExprError(f"unknown github.{parts[1]} (add it to gh_ctx with its real merge_group value)")
    if parts[:2] == ["github", "event"] and len(parts) > 2:
        ev = ctx["github"]["event"]
        if parts[2] not in ev and parts[2] not in NULL_EVENT_KEYS:
            raise ExprError(f"{path}: github.event.{parts[2]} is not modelled (add its real value to the payload)")
        if parts[2] == "merge_group" and "merge_group" in ev and len(parts) > 3 and parts[3] not in ev["merge_group"]:
            raise ExprError(f"{path}: merge_group.{parts[3]} is not modelled")
    if parts[0] != "github" and len(parts) > 1:
        raise ExprError(f"{path}: the value of {parts[0]}.* is not modelled (fail closed)")
    cur = [ctx[parts[0]]]
    star = False
    for p in parts[1:]:
        if p == "*":
            star = True
            nxt = []
            for c in cur:
                if isinstance(c, list):
                    nxt.extend(c)
                elif isinstance(c, dict):
                    nxt.extend(c.values())
            cur = nxt
            continue
        cur = [c.get(p) if isinstance(c, dict) else None for c in cur]
    if star:
        return [c for c in cur if c is not None]
    return cur[0]


def gh_num(v):
    if v is None or v is False or v == "":
        return 0.0
    if v is True:
        return 1.0
    try:
        return float(v)
    except (TypeError, ValueError):
        return float("nan")


def gh_eq(a, b):
    if isinstance(a, str) and isinstance(b, str):
        return a.lower() == b.lower()
    if type(a) is type(b):
        return a == b
    return gh_num(a) == gh_num(b)  # GitHub coerces mismatched types to numbers: null == '' and null == false are true


def evaluate(expr, ctx):
    expr = expr.strip()
    m = re.fullmatch(r"\$\{\{(.*)\}\}", expr, re.S)
    if m:
        expr = m.group(1)
    toks = tokenize(expr)
    pos = [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else (None, None)

    def take(val=None):
        t = peek()
        if t[0] is None or (val is not None and t[1] != val):
            raise ExprError(f"expected {val!r}, got {t!r}")
        pos[0] += 1
        return t

    def p_or():
        v = p_and()
        while peek() == ("op", "||"):
            take()
            r = p_and()
            v = v if truthy(v) else r
        return v

    def p_and():
        v = p_cmp()
        while peek() == ("op", "&&"):
            take()
            r = p_cmp()
            v = r if truthy(v) else v
        return v

    def p_cmp():
        v = p_not()
        while peek() in (("op", "=="), ("op", "!=")):
            op = take()[1]
            r = p_not()
            v = gh_eq(v, r) if op == "==" else not gh_eq(v, r)
        return v

    def p_not():
        if peek() == ("op", "!"):
            take()
            return not truthy(p_not())
        return p_prim()

    def p_prim():
        kind, val = take()
        if kind == "str":
            return val[1:-1].replace("''", "'")
        if kind == "num":
            return float(val)
        if kind == "op" and val == "(":
            v = p_or()
            take(")")
            return v
        if kind == "id":
            if val in ("true", "false"):
                return val == "true"
            if val == "null":
                return None
            if peek() == ("op", "("):
                take("(")
                args = []
                if peek() != ("op", ")"):
                    args.append(p_or())
                    while peek() == ("op", ","):
                        take()
                        args.append(p_or())
                take(")")
                return call(val, args)
            return resolve(val, ctx)
        raise ExprError(f"unexpected token {val!r}")

    def call(name, args):
        if name in ("always", "success") and not args:
            return True  # a needed job that ran and passed; always() runs regardless
        if name in ("failure", "cancelled") and not args:
            return False
        if name == "contains" and len(args) == 2:
            hay, needle = args
            if isinstance(hay, list):
                return any(gh_eq(x, needle) for x in hay)
            return isinstance(hay, str) and isinstance(needle, str) and needle.lower() in hay.lower()
        if name == "startsWith" and len(args) == 2:
            return isinstance(args[0], str) and isinstance(args[1], str) and args[0].lower().startswith(args[1].lower())
        if name == "format" and args:
            return re.sub(r"\{(\d+)\}", lambda m: "" if args[1 + int(m.group(1))] is None else str(args[1 + int(m.group(1))]), args[0])
        if name == "hashFiles":
            return "x"
        raise ExprError(f"unknown function {name}({len(args)} args)")

    v = p_or()
    if pos[0] != len(toks):
        raise ExprError(f"trailing tokens {toks[pos[0]:]!r}")
    return v


def gh_ctx(event_name, ref, run_id="111", event=None, head_ref="", base_ref=""):
    return {
        "github": {"event_name": event_name, "ref": ref, "repository": REPO, "run_id": run_id, "event": event or {},
                   "ref_name": re.sub(r"^refs/(heads|tags|pull)/", "", ref), "ref_type": "branch", "head_ref": head_ref,
                   "base_ref": base_ref, "repository_owner": REPO.split("/")[0], "workflow": "CI", "sha": "b" * 40},
        "inputs": {}, "needs": {}, "matrix": {}, "steps": {}, "env": {}, "vars": {}, "runner": {},
    }


MERGE_GROUP = gh_ctx("merge_group", QUEUE_REF, event={"action": "checks_requested", "merge_group": {"base_ref": "refs/heads/v3/main", "head_ref": QUEUE_REF, "head_sha": "b" * 40, "base_sha": "c" * 40}})
PUSH_V3 = gh_ctx("push", "refs/heads/v3/main")


def job_runs(job, ctx):
    cond = job_key(job, "if")
    return True if cond is None else truthy(evaluate(cond, ctx))


def name_regex(job_id, job):
    name = job_key(job, "name") or job_id
    parts = re.split(r"\$\{\{.*?\}\}", name)
    return re.compile(".+".join(re.escape(p) for p in parts))


def load_workflows():
    out = {}
    for path in sorted(glob.glob(os.path.join(WF_DIR, "*.yml")) + glob.glob(os.path.join(WF_DIR, "*.yaml"))):
        with open(path, encoding="utf-8") as f:
            text = normalise_keys(f.read())
        out[os.path.basename(path)] = (text, triggers(text), jobs(text))
    return out


class MergeGroupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.required = tuple(load_gate().REQUIRED_CONTEXTS)
        cls.wfs = load_workflows()
        cls.req_jobs = {}  # (workflow, job_id) -> [contexts]
        for wf, (_, _, js) in cls.wfs.items():
            for jid, body in js.items():
                rx = name_regex(jid, body)
                hits = [c for c in cls.required if rx.fullmatch(c)]
                if hits:
                    cls.req_jobs[(wf, jid)] = hits

    # -- non-vacuity
    def test_every_required_context_is_a_job_name(self):
        produced = {c for cs in self.req_jobs.values() for c in cs}
        self.assertEqual(len(self.required), 10)
        self.assertEqual(sorted(set(self.required) - produced), [])
        self.assertIn(("ci.yml", "supabase-prelude-migrations"), self.req_jobs)
        self.assertEqual(len(self.req_jobs[("ci.yml", "supabase-prelude-migrations")]), 2)

    # -- triggers
    def test_every_required_check_workflow_has_merge_group_checks_requested(self):
        wfs = {wf for wf, _ in self.req_jobs}
        self.assertIn("ci.yml", wfs)
        for wf in wfs:
            trig = self.wfs[wf][1]
            self.assertIn("merge_group", trig, f"{wf} produces a required check but has no merge_group trigger")
            body = trig["merge_group"].strip()
            self.assertEqual(re.sub(r"\s+", " ", body), "types: [checks_requested]", f"{wf}: merge_group filter must be exactly checks_requested")

    def test_ci_keeps_push_and_pull_request_triggers(self):
        trig = self.wfs["ci.yml"][1]
        self.assertEqual(sorted(trig), ["merge_group", "pull_request", "push"])
        for ev in ("push", "pull_request"):
            self.assertEqual(re.sub(r"\s+", " ", trig[ev].strip()), "branches: [main, v3/main]", f"{ev}: no paths/other filters")

    # -- required jobs run on merge_group
    def test_required_jobs_and_their_needs_run_on_merge_group(self):
        for wf, jid in self.req_jobs:
            js = self.wfs[wf][2]
            seen, todo = set(), [jid]
            while todo:
                j = todo.pop()
                if j in seen:
                    continue
                seen.add(j)
                self.assertIn(j, js, f"{wf}:{jid} needs unknown job {j}")
                self.assertTrue(job_runs(js[j], MERGE_GROUP), f"{wf}:{j} (required, or needed by {jid}) is skipped on merge_group")
                todo.extend(needs(js[j]))

    def test_required_jobs_have_no_event_or_ref_gated_steps(self):
        for wf, jid in self.req_jobs:
            js = self.wfs[wf][2]
            seen, todo = set(), [jid]
            while todo:
                j = todo.pop()
                if j in seen:
                    continue
                seen.add(j)
                body = "\n".join(l for l in js[j].split("\n") if not re.match(r"^    (if|name):", l))
                if (wf, j) == PATH_FILTER_JOB:
                    lines = body.split("\n")
                    self.assertEqual(lines.count(PATH_FILTER_EVENT_LINE), 1, f"{wf}:{j} must pass the event name exactly once")
                    self.assertEqual(lines.count(PATH_FILTER_RUN_LINE), 1, f"{wf}:{j} must run scripts/ci_changes.py")
                    self.assertEqual(len(re.findall(r"^\s+(- )?run:", body, re.M)), 1, f"{wf}:{j} runs exactly one command")
                    body = "\n".join(l for l in lines if l != PATH_FILTER_EVENT_LINE)
                self.assertNotRegex(body, EVENT_RE, f"{wf}:{j} reads the event or ref in a step (if:, env: or run:)")
                self.assertIsNone(job_key(js[j], "concurrency"), f"{wf}:{j} job-level concurrency can cancel a queue entry's run")
                self.assertIsNone(job_key(js[j], "uses"), f"{wf}:{j} calls a reusable workflow; its inner `if:`s are not checked here")
                todo.extend(needs(js[j]))
            head = outside_jobs(self.wfs[wf][0])
            for k in ("env", "defaults"):
                self.assertNotRegex(top_block(head, k) or "", EVENT_RE, f"{wf}: workflow-level {k}: reads the event or ref")
            self.assertNotRegex(head, r"(?m)^(env|defaults):[ \t]*\S", f"{wf}: write workflow-level env/defaults as a block")

    # -- R6 path filter: the merge queue always runs every suite
    def test_path_filter_runs_everything_on_merge_group_and_push(self):
        spec = importlib.util.spec_from_file_location("ci_changes", os.path.join(ROOT, "scripts", "ci_changes.py"))
        cc = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cc)
        worker_only, web_only, docs_only = ["apps/worker/src/worker/x.py"], ["apps/web/src/x.ts"], ["docs/x.md"]
        for ev in ("merge_group", "push", "MERGE_GROUP", "pull_request_target", "workflow_dispatch", "", None):
            for changed in (worker_only, web_only, docs_only, None, []):
                self.assertEqual(cc.decide(ev, changed), {"web": True, "worker": True}, (ev, changed))
        # pull_request is the only filtered event (and the filter is not vacuous)
        self.assertEqual(cc.decide("pull_request", web_only), {"web": True, "worker": False})
        self.assertEqual(cc.decide("pull_request", docs_only), {"web": False, "worker": False})
        # The decision must come from EVENT_NAME alone: the script is outside the EVENT_RE scan of the jobs above,
        # so scan it here. No ref/event read, only two env keys, one environ access, no getenv, and git is only asked
        # for the parents and the diff (never the branch name, which would reveal gh-readonly-queue/).
        with open(os.path.join(ROOT, "scripts", "ci_changes.py"), encoding="utf-8") as f:
            src = f.read()
        self.assertNotRegex(src, EVENT_RE)
        self.assertEqual(sorted(set(re.findall(r'env\.get\(\s*"([A-Z_]+)"', src))), ["EVENT_NAME", "GITHUB_OUTPUT"])
        self.assertEqual(len(re.findall(r"\benv\b\s*(\.\s*get\s*\(|\[)", src)), 2)
        self.assertEqual(src.count("environ"), 1)
        self.assertNotRegex(src, r"getenv|environb|__import__|importlib|eval\(|exec\(|open\(\s*[\"']/proc")
        self.assertEqual(re.findall(r"(?m)^[ \t]*(?:import|from)[ \t]+.*$", src),
                         ["from __future__ import annotations", "import os", "import subprocess", "import sys"])
        self.assertEqual(re.findall(r'\[\s*"git"[^\]]*\]', src),
                         ['["git", "rev-list", "--parents", "-n", "1", "HEAD"]',
                          '["git", "diff", "-z", "--no-renames", "--ignore-submodules=none", "--name-only", "HEAD^1", "HEAD"]'])
        # and end to end: a queue-shaped env on a worker-only and a docs-only merge commit runs everything
        genv = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
                    GIT_COMMITTER_EMAIL="t@t", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        g = lambda cwd, *a: subprocess.run(["git", *a], cwd=cwd, env=genv, check=True, capture_output=True)
        for rel in ("apps/worker/a.py", "docs/a.md", "apps/web/a.ts"):
            with tempfile.TemporaryDirectory() as tmp:
                g(tmp, "init", "-q", "-b", "gh-readonly-queue/v3/main/pr-1-" + "a" * 40)
                for p in ("apps/web/a.ts", "apps/worker/a.py", "docs/a.md"):
                    os.makedirs(os.path.join(tmp, os.path.dirname(p)), exist_ok=True)
                    with open(os.path.join(tmp, p), "w") as f:
                        f.write("x\n")
                g(tmp, "add", "-A"); g(tmp, "commit", "-qm", "base"); g(tmp, "checkout", "-qb", "pr")
                with open(os.path.join(tmp, rel), "w") as f:
                    f.write("y\n")
                g(tmp, "commit", "-qam", "pr"); g(tmp, "checkout", "-q", "gh-readonly-queue/v3/main/pr-1-" + "a" * 40)
                with open(os.path.join(tmp, "moved.txt"), "w") as f:
                    f.write("m\n")
                g(tmp, "add", "-A"); g(tmp, "commit", "-qm", "moved"); g(tmp, "merge", "-q", "--no-ff", "--no-edit", "pr")
                out = os.path.join(tmp, ".out")
                qenv = {"EVENT_NAME": "merge_group", "GITHUB_EVENT_NAME": "merge_group", "GITHUB_OUTPUT": out,
                        "GITHUB_REF": "refs/heads/gh-readonly-queue/v3/main/pr-1-" + "a" * 40,
                        "GITHUB_REF_NAME": "gh-readonly-queue/v3/main/pr-1-" + "a" * 40, "GITHUB_BASE_REF": "",
                        "GITHUB_HEAD_REF": ""}
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(cc.main(env=qenv, cwd=tmp), 0)
                with open(out) as f:
                    self.assertEqual(f.read(), "web=true\nworker=true\n", rel)
                # non-vacuous: the same repo as a pull_request filters (docs-only skips both, web-only skips PG 17)
                os.remove(out)
                with contextlib.redirect_stdout(io.StringIO()):
                    cc.main(env=dict(qenv, EVENT_NAME="pull_request"), cwd=tmp)
                with open(out) as f:
                    want = {"apps/worker/a.py": "web=true\nworker=true\n", "docs/a.md": "web=false\nworker=false\n",
                            "apps/web/a.ts": "web=true\nworker=false\n"}[rel]
                    self.assertEqual(f.read(), want, rel)
        # the job that feeds the filter is a need of the gated required jobs, and runs on merge_group
        js = self.wfs["ci.yml"][2]
        self.assertIsNone(job_key(js["changes"], "if"))
        for jid in ("worker-tests-pg17", "browser-journeys-shard", "browser-journeys"):
            self.assertIn("changes", needs(js[jid]), jid)
            self.assertTrue(job_runs(js[jid], MERGE_GROUP), jid)

    # -- secrets
    def test_no_secret_job_runs_on_merge_group(self):
        checked = 0
        for wf, (_, trig, js) in self.wfs.items():
            if "merge_group" not in trig:
                continue
            n = lambda t: sum(1 for e in re.findall(r"\$\{\{.*?\}\}", t, re.S) if SECRET_RE.search(e))
            self.assertEqual(n(self.wfs[wf][0]), n(strip_comments(self.wfs[wf][0])), f"{wf}: a secret expression sits in a comment; GitHub still expands it inside run: text, delete it")
            self.assertNotRegex(outside_jobs(self.wfs[wf][0]), SECRET_RE, f"{wf}: a secret or the token outside `jobs:` reaches every job on merge_group")
            for jid, body in js.items():
                if not SECRET_RE.search(body):
                    continue
                checked += 1
                self.assertFalse(job_runs(body, MERGE_GROUP), f"{wf}:{jid} reads a secret, the token or an environment and runs on merge_group")
        self.assertGreaterEqual(checked, 3, "expected ci-stripe, TSD refs and shared-files to be checked")

    def test_ci_stripe_recon_is_push_to_v3_main_only(self):
        st = self.wfs["ci.yml"][2]["credit-pack-price-recon-stripe"]
        self.assertEqual(job_key(st, "environment"), "ci-stripe")
        self.assertFalse(job_runs(st, MERGE_GROUP))
        self.assertTrue(job_runs(st, PUSH_V3))
        self.assertFalse(job_runs(st, gh_ctx("push", "refs/heads/main")))
        self.assertFalse(job_runs(st, gh_ctx("pull_request", "refs/pull/1/merge")))

    # -- concurrency
    def test_ci_concurrency_never_cancels_or_shares_a_merge_group_run(self):
        conc = top_block(strip_comments(self.wfs["ci.yml"][0]), "concurrency")
        group = re.search(r"^  group:\s*(.+)$", conc, re.M).group(1)
        cancel = re.search(r"^  cancel-in-progress:\s*(.+)$", conc, re.M).group(1)
        self.assertFalse(truthy(evaluate(cancel, MERGE_GROUP)))

        def g(ctx):
            return re.sub(r"\$\{\{(.*?)\}\}", lambda m: str(evaluate(m.group(1), ctx)), group)

        a = g(MERGE_GROUP)
        b = g(gh_ctx("merge_group", QUEUE_REF, run_id="222"))
        self.assertEqual(a, "ci-run-111")
        self.assertNotEqual(a, b)
        pr = gh_ctx("pull_request", "refs/pull/7/merge", event={"pull_request": {"number": 7}})
        self.assertEqual(g(pr), "ci-pr-7")
        self.assertTrue(truthy(evaluate(cancel, pr)))

    # -- downstream workflows
    def test_auto_merge_post_ci_path_ignores_merge_group_ci_runs(self):
        _, trig, js = self.wfs["auto-merge.yml"]
        self.assertNotIn("merge_group", trig)
        for event, want in (("merge_group", False), ("push", False), ("pull_request", True)):
            ev = {"action": "completed", "workflow_run": {"event": event, "conclusion": "success", "head_repository": {"full_name": REPO}}}
            ctx = gh_ctx("workflow_run", "refs/heads/v3/main", event=ev)
            self.assertEqual(job_runs(js["enable-auto-merge"], ctx), want, event)
            self.assertFalse(job_runs(js["drop-stale-review"], ctx), event)

    def test_deploy_is_dispatch_only(self):
        self.assertEqual(sorted(self.wfs["deploy.yml"][1]), ["workflow_dispatch"])

    # -- the evaluator itself fails closed
    def test_evaluator_fails_closed_and_basics(self):
        for bad in ("fromJSON('x')", "github.event_name ==", "secretz.X", "github.event_name = 'push'"):
            with self.assertRaises(ExprError, msg=bad):
                evaluate(bad, MERGE_GROUP)
        self.assertTrue(evaluate("github.event_name == 'MERGE_GROUP'", MERGE_GROUP))
        self.assertFalse(evaluate("github.event_name == 'pull_request'", MERGE_GROUP))
        self.assertTrue(evaluate("!(github.ref == 'refs/heads/v3/main') && always()", MERGE_GROUP))
        self.assertEqual(evaluate("format('a-{0}', github.run_id)", MERGE_GROUP), "a-111")
        # unknown github.* keys and unmodelled contexts raise instead of reading as null
        for bad in ("github.no_such_key", "!github.no_such_key", "vars.QUEUE != 'on'", "needs.x.result == 'success'",
                    "github.event.sender.type != 'Bot'", "github.event.repository.full_name == github.repository",
                    "!github.event.merge_group.head_commit"):
            with self.assertRaises(ExprError, msg=bad):
                evaluate(bad, MERGE_GROUP)
        # GitHub loose equality: null/'' /false/0 compare equal across types; same-type compares stay strict
        self.assertFalse(evaluate("github.head_ref != ''", MERGE_GROUP))
        self.assertFalse(evaluate("github.event.pull_request.number != ''", MERGE_GROUP))
        self.assertTrue(evaluate("github.event.pull_request == false", MERGE_GROUP))
        self.assertTrue(evaluate("github.event.merge_group.head_sha != ''", MERGE_GROUP))
        self.assertTrue(evaluate("github.event.action == 'checks_requested'", MERGE_GROUP))
        # quoted and spaced keys are the same keys; secret and event spellings are seen
        self.assertEqual(normalise_keys("    \"if\": x\n    'needs' : [a]\n      - \"run\": y\n    if : z"),
                         "    if: x\n    needs: [a]\n      - run: y\n    if: z")
        for s in ("${{ format('https://{0}@h', secrets.T) }}", "${{ toJSON(secrets) }}", "${{ secrets['T'] }}", "${{ github.token }}"):
            self.assertRegex(s, SECRET_RE)
        for s in ("${{ toJSON(github) }}", "${{ github['event_name'] }}", "$GITHUB_WORKFLOW_REF", "github.workflow_ref"):
            self.assertRegex(s, EVENT_RE)
        self.assertTrue(evaluate("startsWith(github.ref_name, 'gh-readonly-queue/')", MERGE_GROUP))
        self.assertFalse(evaluate("'1' == 'true'", MERGE_GROUP))
        self.assertTrue(evaluate("'1' == 1", MERGE_GROUP))
        # needs: every YAML shape parses, an empty value fails closed
        self.assertEqual(needs("    needs: a\n    runs-on: x"), ["a"])
        self.assertEqual(needs("    needs: [a, b-c]\n"), ["a", "b-c"])
        self.assertEqual(needs("    needs: [a,\n            b]\n    steps:"), ["a", "b"])
        self.assertEqual(needs("    needs:\n      - a\n\n      - b_2\n    runs-on: x"), ["a", "b_2"])
        with self.assertRaises(AssertionError):
            needs("    needs:\n    runs-on: x")
        # jobs(): comments are dropped, every other shape fails closed, nothing is folded into the previous job
        ok = "on:\n  push:\njobs:\n  a:\n    if: false\n# col-0 comment\n  b:   # note\n    runs-on: x\n  # c\nenv:\n  E: 1\n"
        self.assertEqual(jobs(ok), {"a": "    if: false", "b": "    runs-on: x"})
        for bad, why in (("jobs:\n  a:\n    if: false\n  b: {runs-on: x}\n", "job header"),
                         ("jobs:\n  a:\n    if: false\n  b: &x\n    runs-on: x\n", "job header"),
                         ("jobs:\n    a:\n      runs-on: x\n", "before the first"), ("jobs:\n  a:\n    <<: *x\n", "job-level key"),
                         ("jobs:\n  a:\n    x: 1\n  a:\n    y: 2\n", "duplicate"), ("jobs: {a: {runs-on: x}}\n", "no block-style"),
                         ("on:\n  push:\n", "no block-style")):
            with self.assertRaisesRegex(AssertionError, why, msg=bad):
                jobs(bad)
        self.assertEqual(outside_jobs(ok), "on:\n  push:\nenv:\n  E: 1\n")
        for s in ("${{ Secrets.X }}", "${{ toJSON(github) }}", "${{ GITHUB.TOKEN }}"):
            self.assertRegex(s, SECRET_RE)
        for s in ("GitHub.Event_Name", "contains(github.*, 'x')", "$GITHUB_ACTOR_ID", "$GITHUB_EVENT_PATH", "github . ref"):
            self.assertRegex(s, EVENT_RE)
        self.assertTrue(evaluate("GitHub.Event_Name == 'merge_group'", MERGE_GROUP))


if __name__ == "__main__":
    unittest.main()
