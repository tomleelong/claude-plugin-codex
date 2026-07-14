---
name: claude-review
description: Run an explicit, structured, read-only code review through the locally installed Claude Code CLI. Use only when the user explicitly invokes $claude-review to review uncommitted changes or compare the current branch with a base ref, including focused or adversarial reviews. Never invoke implicitly because this starts a separate model call that may consume paid usage.
---

# Claude Review

Run the bundled review runner and return Claude's report faithfully. Treat this skill as explicit-only: never invoke it unless the user names `$claude-review`.

## Run a review

Resolve `<plugin-root>` as two directories above this `SKILL.md`. Run the command from the repository the user wants reviewed:

```bash
node <plugin-root>/scripts/claude-review.mjs review \
  [--scope auto|working-tree|branch] \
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

Translate the request into arguments:

- Use `--scope working-tree` for staged, unstaged, and untracked changes.
- Use `--scope branch` for the current branch compared with `--base <ref>`.
- Use `--scope auto` when the user does not choose: it prefers a dirty working tree, then compares the branch with the detected default branch.
- Use `--mode adversarial` only when requested; otherwise use `standard`.
- Pass the user's stated concern unchanged with `--focus`.
- Pass `--model`, `--effort`, budget, timeout, or `--json` only when the user requests an override or raw structured output.

Branch scope requires a clean working tree. If local changes are present, explain that they would make Claude's checkout context disagree with the commit diff and ask the user to commit/stash them or use working-tree scope.

Run `node <plugin-root>/scripts/claude-review.mjs setup` when the runner reports a missing dependency, unsupported Claude capability, or authentication failure. The separate `$claude-review-setup` skill provides the full setup workflow.

## Preserve the safety boundary

- Do not fetch, checkout, modify refs, or change files. If a base ref is missing, report the runner's exact suggested command and ask before any fetch.
- Do not attempt PR-number or PR-URL review. Explain that direct PR review is not supported in this release; review a local branch only if the user chooses to prepare one.
- Do not silently truncate, summarize away, reinterpret, downgrade, or add findings. Present the runner's Markdown as Claude's review. Return raw JSON only when requested.
- Do not begin fixing findings, even when the changes look straightforward. State that no files were changed and wait for a separate user request to assess or implement fixes.
- Treat an oversized target, empty target, malformed response, auth failure, timeout, or workspace fingerprint change as a failed review. Never convert failure into an `approve` verdict.
- Preserve diagnostics without exposing credentials or environment values.

The runner starts a separate Claude call in safe, non-persistent, read-only mode. It exposes only `Read`, `Glob`, and `Grep` to Claude and checks Git state before and after the call.
