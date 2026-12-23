---
name: deploy-dispatch
description: "Use before dispatching the stem-loops deploy.yml workflow (Jon, or an orchestrator under D-7 or A2). Covers when to dispatch, why an early dispatch blocks merges, and how deploy runs serialize."
---

# Deploy dispatch (AGENTS.md M-SA "After each merge", "Deploy dispatch")

The rule is in AGENTS.md ("Deploy dispatch" and the D-7 worker-deploy text in M-SA "After each merge"); this file holds the full paragraph, moved whole from AGENTS.md (AMD step 2). Where this file and AGENTS.md differ, AGENTS.md wins.

**Deploy dispatch (26A, LEDGER-26A rows 232, 234, 246).** Whoever dispatches `deploy.yml` (Jon, or an orchestrator under D-7 or A2) does so only after every required check of `v3/main` CI is complete and green at the head being deployed, and dispatches once. An early dispatch is refused by the CI green gate and leaves a failed check-run on `v3/main` that the merge gate reads as red. `deploy.yml` serializes each deploy job per target (job-level groups `deploy-web` and `deploy-worker`, cancel-in-progress false) and the worker job skips an already-deployed SHA; at most one run per group is pending, so a later dispatch can cancel a pending one: still check the Actions list for an in-flight deploy run first.
