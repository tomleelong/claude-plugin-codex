# Claude Review for Codex

Claude Review is a Codex plugin that sends an explicitly selected Git working tree, linked worktree, branch, or GitHub PR diff to the locally installed Claude Code CLI for a second, structured code review. It returns Claude's findings without changing files, Git refs, Claude sessions, or credentials.

PR reviews use the authenticated GitHub CLI and never check out, fetch, or comment on the PR.

## Install

Prerequisites:

- Codex CLI with plugin support
- Node.js
- Git
- Claude Code CLI, authenticated with your existing account

Register the GitHub marketplace and install the plugin:

```bash
codex plugin marketplace add tomleelong/claude-plugin-codex
codex plugin add claude-review@claude-review
```

Start a new Codex thread after installation so the new skills are discovered. The installation is user-wide and makes the skills available from any repository.

To update later:

```bash
codex plugin marketplace upgrade claude-review
codex plugin add claude-review@claude-review
```

For local plugin development, substitute the absolute path to this checkout for `tomleelong/claude-plugin-codex`. Remove the GitHub marketplace first if it is already configured because both sources use the same marketplace name.

## Authenticate and check setup

Claude Review uses the `claude` executable and its existing authentication. It never reads, copies, or stores Claude credentials.

```bash
claude auth status
claude auth login  # only when status says login is required
node plugins/claude-review/scripts/claude-review.mjs setup
```

From Codex, run the same diagnostics with:

```text
$claude-review-setup check my local setup
```

Setup checks for Node.js, Git, the Claude Code CLI, authentication, and the non-interactive safety flags required by the review runner. It detects capabilities from `claude --help` instead of depending only on a version number.

## Use from Codex

The main skill is explicit-only because each invocation starts a separate Claude model call and may consume paid usage. Codex will not select it implicitly.

```text
$claude-review review my uncommitted changes
$claude-review review this branch against main
$claude-review review PR 482
$claude-review review PR https://github.com/org/repo/pull/482
$claude-review run an adversarial review focused on authorization boundaries
$claude-review review this branch against trunk with high effort
```

Claude Review reports a verdict, summary, severity-ordered findings with file and line evidence, recommendations, next steps, and diagnostic metadata. Codex returns that report faithfully and does not automatically fix findings. Ask in a later turn if you want Codex to assess or implement a recommendation.

## Use the runner directly

Run commands from the repository you want reviewed. When developing this plugin from its own checkout, the runner is:

```bash
node plugins/claude-review/scripts/claude-review.mjs setup

node plugins/claude-review/scripts/claude-review.mjs review \
  --scope working-tree \
  --mode standard

node plugins/claude-review/scripts/claude-review.mjs review \
  --scope branch \
  --base main \
  --mode adversarial \
  --focus "authorization and rollback safety" \
  --effort high
```

The review command accepts:

```text
--scope auto|working-tree|branch|pr
--pr <number|url>
--worktree <path>
--base <ref>
--mode standard|adversarial
--focus <text>
--model <alias>
--effort low|medium|high|xhigh|max
--max-patch-bytes <n>
--timeout-ms <n>
--json
```

`auto` reviews staged, unstaged, and untracked changes when the working tree is dirty. Otherwise, it compares the current branch with the detected default branch. Explicit branch review requires a clean working tree so Claude's read-only context cannot disagree with the commit diff. Default-branch detection tries `origin/HEAD`, then `main`, `master`, and `trunk`. The runner never fetches missing refs; it reports a command for the user to approve or run.

`--worktree <path>` points the review at a linked worktree without checking it out or modifying it. `--pr <number|url>` obtains PR metadata and the patch with `gh pr view` and `gh pr diff`; the PR's GitHub base is authoritative and cannot be overridden with `--base`.

The default total review bundle budget is 204,800 bytes (200 KiB). An oversized review fails before Claude is called and is never silently truncated, because a partial patch could produce a misleading approval. Small untracked text files may be included within bounded per-file and total limits; binary and oversized content is identified explicitly.

Use `--json` when another tool needs the validated structured result. Human-facing output defaults to stable Markdown.

## Read-only and security behavior

Repository content, diffs, file names, and commit messages are treated as untrusted input and are clearly delimited from the review instructions. They are passed to child processes as arguments or standard input, never through an interpolated shell command. Git textconv, external diff execution, configured filesystem monitors, and optional Git lock writes are disabled. Untracked symlinks are represented by their link-target text and are never dereferenced.

The nested Claude process runs once with safe mode and session persistence disabled. It receives only the `Read`, `Glob`, and `Grep` tools—never write/edit tools, Bash, web, MCP, browser, or background-agent tools. The runner fingerprints Git status before and after review and fails if the workspace changes unexpectedly.

No project files, Git refs, or Claude sessions should change during review. Claude Review does not post GitHub comments, check out PRs, fetch refs, apply fixes, or start an automatic review gate.

## Troubleshooting

`claude` is not found

: Install Claude Code and make sure `claude` is on the same `PATH` Codex or Node.js uses. Run `$claude-review-setup` again.

Claude is not authenticated

: Run `claude auth login` in your terminal, verify with `claude auth status`, and rerun setup. The plugin cannot and should not handle credentials itself.

A required Claude flag is unavailable

: Upgrade Claude Code, then rerun setup. The runner requires supported non-interactive, structured-output, safe-mode, permission, tool-restriction, and no-session-persistence capabilities.

The base ref is missing

: The runner will not fetch automatically. Review the exact fetch command it reports, run or approve it if appropriate, then retry. You can also choose an existing local ref with `--base`.

The review target is empty

: Create or select changes, or choose the intended scope. Empty targets fail instead of returning `approve`.

The review target exceeds 200 KiB

: Narrow the branch or working-tree change, or consciously increase `--max-patch-bytes`. The runner never silently drops diff content.

The workspace changed during review

: Treat the run as failed, inspect `git status`, and retry only after understanding the mutation. Findings from that run are not presented as a valid approval.

A PR number or URL was requested

: Ensure `gh` is installed and authenticated with `gh auth status`. The plugin does not check out or fetch the PR.

## License

Licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
