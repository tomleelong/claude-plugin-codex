---
name: claude-review-setup
description: Check and troubleshoot local prerequisites for the Claude Review Codex plugin. Use when the user explicitly invokes $claude-review-setup, asks to prepare Claude Review, or a review reports missing Node.js, Git, Claude Code CLI authentication, or required Claude CLI capabilities.
---

# Set up Claude Review

Resolve `<plugin-root>` as two directories above this `SKILL.md`, then run from any directory:

```bash
node <plugin-root>/scripts/claude-review.mjs setup
```

Report each dependency, authentication check, and required capability exactly as the runner reports it. Do not claim setup is complete unless the command succeeds.

When a check fails:

- Install or select a compatible `node` when Node.js is missing.
- Install `git` when Git is missing.
- Install the Claude Code CLI when `claude` is missing.
- Ask the user to run `claude auth login` when Claude is unauthenticated, then rerun setup.
- Upgrade Claude Code when required non-interactive or safety flags are unavailable.

Never read, copy, print, or persist Claude credentials. The plugin delegates authentication to the user's `claude` executable. GitHub CLI authentication is not required because direct PR review is not part of this release.
