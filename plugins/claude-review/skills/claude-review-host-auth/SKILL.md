---
name: claude-review-host-auth
description: Run Claude Review with the authentication already configured for the host Claude Code CLI. Use when invoking $claude-review, checking Claude Review prerequisites, or handling an authentication failure where Codex must not start an interactive login or ask for credentials.
---

# Claude Review Host Auth

Use the host's existing `claude` CLI login. The runner must inherit the host environment and credential store; Codex does not authenticate Claude itself.

## Authentication workflow

1. Run the bundled Claude Review runner or its `setup` command from the requested repository. Let it invoke the host `claude` executable normally.
2. If a non-interactive status check is needed, use `claude auth status`. Treat it only as a read-only check.
3. Never run `claude auth login`, open an OAuth/browser flow, request an API key, ask the user to paste credentials, or substitute another Claude account/provider.
4. If the host CLI is unauthenticated or cannot access its existing login, stop and report the exact diagnostic as a blocker. Do not turn the failure into a review result and do not prompt the user to authenticate during this task.

## Invocation rules

- Prefer `$claude-review` for the actual review; this skill supplies the authentication policy around that invocation.
- Preserve the host `HOME`, credential-store context, executable resolution, and other authentication-related environment needed by `claude`.
- Do not read, print, copy, persist, or expose tokens, credential files, environment values, or login output beyond the minimum diagnostic needed to explain failure.
- Keep the review read-only and non-persistent as required by the Claude Review skill.

If authentication fails, preserve the runner's actionable error and end the attempt. The user can separately manage the host CLI login outside this skill; do not initiate or coach that login flow here.
