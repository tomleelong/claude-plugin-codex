---
name: claude-review
description: Run an explicit, structured, read-only code review through the locally installed Claude Code CLI. Use only when the user explicitly invokes $claude-review to review working-tree changes, a linked worktree, a current branch, or a GitHub PR, including focused or adversarial reviews. Never invoke implicitly because this starts a separate model call that may consume paid usage.
---

# Claude Review

Run the bundled review runner and return Claude's report faithfully. Treat this skill as explicit-only: never invoke it unless the user names `$claude-review`.

Authentication is delegated to the host `claude` executable and its existing login. Do not start an auth flow, ask for credentials, or ask the user to run `claude auth login`; if the host CLI is unauthenticated, preserve the diagnostic and stop.

## Run a review

Resolve `<plugin-root>` as two directories above this `SKILL.md`. Run the command from the repository the user wants reviewed:

```bash
node <plugin-root>/scripts/claude-review.mjs review \
  --host-output \
  [--scope auto|working-tree|branch|pr] \
  [--pr <number|url>] \
  [--worktree <path>] \
  [--base <ref>] \
  [--mode standard|adversarial] \
  [--focus <text>] \
  [--model <alias>] \
  [--effort low|medium|high|xhigh|max] \
  [--max-patch-bytes <n>] \
  [--timeout-ms <n>] \
  [--json]
```

Pass each argument separately. Do not interpolate refs, paths, or focus text into a shell expression.

`--host-output` is required when running through Codex. It preserves a failed-review diagnostic on stdout because the command host can otherwise omit streams from non-zero commands. It does not turn a failed review into an approval.

Translate the request into arguments:

- Use `--scope working-tree` for staged, unstaged, and untracked changes.
- Use `--worktree <path>` to inspect a linked worktree from another checkout; it does not switch or modify that worktree.
- Use `--scope branch` for the current branch compared with `--base <ref>`.
- Use `--pr <number|url>` for a GitHub PR. This uses `gh pr view` and `gh pr diff`, never checks out the PR, fetches refs, or posts comments. The checkout is used only for repository context.
- Use `--scope auto` when the user does not choose: it prefers a dirty working tree, then compares the branch with the detected default branch.
- Use `--mode adversarial` only when requested; otherwise use `standard`.
- Pass the user's stated concern unchanged with `--focus`.
- Pass `--model`, `--effort`, budget, timeout, or `--json` only when the user requests an override or raw structured output.

Branch scope requires a clean working tree. If local changes are present, explain that they would make Claude's checkout context disagree with the commit diff and ask the user to commit/stash them or use working-tree scope.

Run `node <plugin-root>/scripts/claude-review.mjs setup` when the runner reports a missing dependency, unsupported Claude capability, or authentication failure. The separate `$claude-review-setup` skill provides the full setup workflow.

## Preserve the safety boundary

- Do not fetch, checkout, modify refs, or change files. If a base ref is missing, report the runner's exact suggested command and ask before any fetch.
- PR review requires an authenticated GitHub CLI (`gh auth status`). If it fails, preserve the CLI's actionable error and do not fall back to a different target.
- Do not silently truncate, summarize away, reinterpret, downgrade, or add findings. Present the runner's Markdown as Claude's review. Return raw JSON only when requested.
- Do not begin fixing findings, even when the changes look straightforward. State that no files were changed and wait for a separate user request to assess or implement fixes.
- Treat an oversized target, empty target, malformed response, auth failure, timeout, or workspace fingerprint change as a failed review. Never convert failure into an `approve` verdict.
- Preserve diagnostics without exposing credentials or environment values.

The runner starts a separate Claude call in safe, non-persistent, read-only mode. It exposes only `Read`, `Glob`, and `Grep` to Claude and checks Git state before and after the call.
