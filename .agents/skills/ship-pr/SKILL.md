---
name: ship-pr
description: Take one task from a prompt to a pull request with passing CI and a description the owner can act on. Use when asked to ship, finish, or complete a task end to end and open a PR, usually from a fresh worktree session.
argument-hint: "What should the agent build or fix?"
---

# Ship a PR

Finish one task in the current worktree, open a pull request against `main` whose body follows `.github/pull_request_template.md`, and watch CI until it passes. If a requirement is unclear, ask and wait; don't guess at behavior, scope or product decisions.

1. **Confirm the task.** Treat the arguments as the task. If they are missing or vague, ask. Check it against the Cloud SWE project's Todo column in Linear; ask before starting unprioritized work.
2. **Prepare.** `git status` (keep unrelated changes), copy `.env` from the main checkout if missing (never commit it), `pnpm install`.
3. **Implement** under `AGENTS.md`. Keep notes as you go for the PR body, since they are hard to rebuild: each decision and the options rejected, anything out of scope you noticed, limits you accepted, what the owner must do before merging. For a visible change, capture the before state ahead of your first edit. Commit each logical chunk as it passes its checks.
4. **Verify** until clean: `pnpm lint`, `pnpm typecheck`, `pnpm fmt:check`, `pnpm knip`, `pnpm test`. Never run a billed flag unless the user asks; say under **How it was checked** what only Docker covered.
5. **Open the PR.** `git fetch origin main && git rebase origin/main` (rerun step 4 if anything changed), `git push -u origin HEAD`, then `gh pr create --base main --title "<commit-style title>" --body-file <file>`. `--body-file` skips GitHub's template, so write every heading of the template in order yourself, `None.` under one that doesn't apply. Score **Mergeability** from what you verified, not what you hope. Write **In short** last, as the owner who hasn't seen the code would read it. Upload images to the PR; never commit them.
6. **Watch CI** with `gh pr checks --watch --fail-fast`. On failure read `gh run view <run-id> --log-failed`, reproduce, fix, push, watch again. Stop after three failed rounds. Never skip, disable or weaken a check.
7. **Report** the PR URL, the CI status, and the PR's **Mergeability**, **In short** and **Before you merge** as written. Don't merge or remove the worktree: a push to `main` deploys both Workers.
