---
name: session-start
description: Use at the start of every stem-loops session (AGENTS.md M-10) to get GitHub API access for JDC000000/stem-loops, clone once, register the repo root, and use the REST API instead of GraphQL.
---

# Session start: GitHub API access (AGENTS.md M-10)

The rule is AGENTS.md "M-10 (hard)"; this file holds its procedure, moved whole from AGENTS.md (AMD step 2). Where this file and AGENTS.md differ, AGENTS.md wins. Operations that Anthropic's agent-side controls block: `docs/reference/agent-blocked-ops.md` (AGENTS.md M-8).

**Added 2026-11-07, at Jon's instruction.** Without it an agent is blind to
PR state, check runs and CI logs, and every CI question costs Jon a
screenshot. With it the agent reads them directly.

**This cannot be made automatic.** Attachment is per-session and is gated by
Anthropic's agent-side classifier, which **refuses when the agent asks for
it as a means to something else** — it did so twice on 2026-11-06, with
reason `[Access Added As A Means]`. It is granted when the request is the
user's own. So the procedure is:

**Jon sends this, verbatim, as his own message:**

> Attach the GitHub repo JDC000000/stem-loops to this session with push access.

**Ask for `push`, not `read`.** Read access to a public repo is already
available via anonymous clone, and the tool says so — but **GitHub API tools
do not cover an unattached repo**. The API is the whole point, and only the
push-level attachment carries it. Note it does NOT let an agent push the
worktree branches in Jon's local repo; those live on his machine and the
attachment is container-side. Pushing those stays with Jon either way.

**If the classifier refuses again:** do not route around it, and do not ask
Jon to configure a PAT to obtain the same capability by a side door. Either
he re-sends the request himself, or he approves it from a non-auto
permission mode, or the session proceeds without it — which is workable, as
session 9 showed.

**Once granted, in the same turn:**

1. One clone, not in a subagent and not in parallel — the proxy caps this
   repo at two concurrent smart-HTTP operations and a second clone 429s both.
   Give it a generous timeout; `git index-pack` looks stalled while
   unpacking and is not.
2. Call `register_repo_root` so the repo's `CLAUDE.md`, skills and plugins
   load on the next turn. Do not read `CLAUDE.md` directly.

**Then use the REST API, never GraphQL.** GraphQL returns HTTP 403 from
these sessions, and that takes several `gh` subcommands with it:
`gh pr list`, `gh pr create` and `gh pr view` all fail. `gh auth status`
also reports a FAILED token while `gh api` works perfectly — do not read
that as "no access". Use:

```
gh api "repos/JDC000000/stem-loops/pulls?state=open" --jq '.[] | "#\(.number) \(.head.ref)"'
gh api "repos/JDC000000/stem-loops/commits/<sha>/check-runs?per_page=60"
gh api "repos/JDC000000/stem-loops/actions/jobs/<job_id>/logs"
gh api --method POST repos/JDC000000/stem-loops/pulls --input body.json
```

Auto-merge, review threads and draft state use the CCR routes under
`/repos/{owner}/{repo}/pulls/{n}/ccr/...`.

(history: docs/history/AGENTS-history.md#m10-what-it-bought)
