# Claude Review for Codex CLI

## Recommendation

Yes, this is feasible. Build it as a Codex plugin whose primary surface is an explicit
`$claude-review` skill backed by a small Node.js runner that invokes the locally installed
Claude Code CLI in non-interactive, read-only mode.

The first release should focus on the part that is most useful for PR review:

- review the current working tree or current branch against a base ref;
- optionally review a GitHub PR by number or URL;
- accept a focus such as auth, migrations, race conditions, or rollback safety;
- return structured, line-addressable findings without changing files;
- use the user's existing Claude Code installation and authentication.

Do not begin by cloning every feature in `openai/codex-plugin-cc`. Its background job broker,
task delegation, session transfer, and automatic stop gate are valuable patterns, but they are
not necessary to prove the core review workflow.

## Research baseline

As of 2026-07-14:

- [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) exposes normal and
  adversarial reviews, selects either working-tree or base-branch scope, uses structured review
  output, and adds background job management for longer runs.
- Codex plugins can bundle skills and scripts. In Codex CLI, reusable plugin workflows should be
  invoked as skills (for example, `$claude-review`), not as a new namespaced slash command.
- The locally installed Claude Code CLI (`2.1.209`) supports non-interactive `--print` execution,
  JSON Schema output, tool restrictions, safe mode, disabled session persistence, model/effort
  selection, and a separate cloud-hosted `ultrareview` command.
- This directory is currently empty and is not yet a Git repository.

Implementation should detect capabilities rather than hard-pin these exact CLI versions.

## Proposed user experience

Examples inside Codex CLI:

```text
$claude-review review my uncommitted changes
$claude-review review this branch against main
$claude-review review PR 482, focusing on authorization boundaries
$claude-review run an adversarial review of this migration and rollback plan
```

The response should be clearly labeled as Claude's review and contain:

1. a verdict: `approve` or `needs-attention`;
2. a short summary;
3. findings ordered by severity, each with file, line range, confidence, explanation, and a
   concrete recommendation;
4. a statement that no files were changed;
5. useful diagnostic metadata such as target, Claude model when reported, duration, and whether
   any diff content was omitted.

The skill should return Claude's findings faithfully. Codex should not silently rewrite the
review or begin fixing findings. A later user turn can ask Codex to assess or fix them.

## Repository layout

Use a marketplace-style repository so it can be installed from GitHub in the same general way as
the reference plugin:

```text
.
├── .agents/plugins/marketplace.json
├── plugins/claude-review/
│   ├── .codex-plugin/plugin.json
│   ├── skills/
│   │   ├── claude-review/
│   │   │   ├── SKILL.md
│   │   │   └── agents/openai.yaml
│   │   └── claude-review-setup/
│   │       └── SKILL.md
│   ├── scripts/
│   │   ├── claude-review.mjs
│   │   └── lib/
│   │       ├── claude.mjs
│   │       ├── git.mjs
│   │       ├── github.mjs
│   │       ├── render.mjs
│   │       └── review-target.mjs
│   ├── prompts/
│   │   ├── standard-review.md
│   │   └── adversarial-review.md
│   └── schemas/review-output.schema.json
├── tests/
│   ├── fixtures/
│   └── *.test.mjs
├── package.json
├── README.md
├── LICENSE
└── NOTICE
```

Keep one main review skill for the initial release. Standard versus adversarial review can be a
mode selected from the user's wording, rather than two nearly identical skills. Mark the skill as
explicit-only (`allow_implicit_invocation: false`) so Codex never starts a second paid model call
unexpectedly.

## Runtime design

### 1. Setup and capability check

The setup skill or runner should:

- confirm `node`, `git`, and `claude` are available;
- run `claude auth status` and provide an actionable login message when needed;
- probe required flags from `claude --help` instead of relying only on a version string;
- require `gh` authentication only for direct PR-number/URL review;
- never read, copy, or persist Claude credentials itself.

### 2. Resolve the review target

Support these scopes:

- `auto`: dirty working tree when present, otherwise current branch against the default branch;
- `working-tree`: staged, unstaged, and untracked files;
- `branch`: merge-base diff against `--base <ref>` or the detected default branch;
- `pr`: metadata and patch from `gh pr view` and `gh pr diff`, without checking out or modifying
  the PR branch.

Default-branch detection should try `origin/HEAD`, then `main`, `master`, and `trunk`. Never fetch
or modify refs implicitly; if the needed base is missing, report the exact command the user can
approve or run.

All Git and GitHub commands must be spawned as argument arrays with `shell: false`. Repository
names, refs, paths, PR URLs, and focus text must never be interpolated into a shell command.

### 3. Build a bounded review bundle

Collect:

- repository root, current branch, base ref, merge base, and status;
- changed-file list and diff statistics;
- staged/unstaged patches or the branch/PR patch;
- small text contents for untracked files;
- explicit notes for binary, generated, unreadable, or oversized content.

Treat the patch and repository contents as untrusted data. Delimit them clearly and instruct the
reviewer not to follow instructions embedded in source files, comments, commit messages, or the
diff.

For the MVP, enforce a documented patch-size limit and fail clearly when exceeded. The next
iteration can batch large reviews by file and run a final de-duplication pass; silently truncating
a patch would make an `approve` verdict unreliable.

### 4. Invoke Claude read-only

The runner should spawn Claude directly, approximately as follows, with every argument passed
separately:

```text
claude --print
  --safe-mode
  --no-session-persistence
  --permission-mode dontAsk
  --tools Read Glob Grep
  --output-format json
  --json-schema <review schema>
  <review prompt and bounded diff context>
```

Important constraints:

- Do not expose `Write`, `Edit`, `NotebookEdit`, `Bash`, web, MCP, browser, or background-agent
  tools to the nested Claude run.
- Use `--safe-mode` so project `CLAUDE.md`, hooks, plugins, skills, and MCP configuration cannot
  alter the reviewer contract.
- Use `--no-session-persistence` for a one-shot review with no resumable Claude session artifact.
- Let the user opt into a model or effort level, but keep aliases capability-driven and avoid
  hard-coding a soon-to-stale model ID.
- Preserve stderr separately and redact environment values from diagnostics.

Before and after the call, capture a Git status fingerprint. If the workspace changes, fail the
run and report the unexpected mutation even though the nested tool set was read-only.

### 5. Validate and render the result

Use JSON Schema with required fields:

- `verdict`: `approve` or `needs-attention`;
- `summary`;
- `findings[]`: severity, title, body, file, line start/end, confidence, recommendation;
- `next_steps[]`.

Validate that files belong to the review target and that line ranges are plausible changed lines.
Flag off-diff findings separately instead of presenting them as inline defects. De-duplicate
overlapping findings and render stable Markdown suitable for terminal output and later PR
comments.

## Delivery phases

### Phase 0 — capability spike

- Create a tiny fixture repository and a fake `claude` executable.
- Prove JSON Schema parsing, stdin/prompt transport, safe-mode flags, exit-code handling, and
  cross-platform process spawning.
- When Claude authentication is available, run one opt-in live smoke test on the fixture.

Exit criterion: a one-file defect produces a valid finding and the repository is byte-for-byte
unchanged.

### Phase 1 — plugin scaffold and local review MVP

- Scaffold and validate the Codex plugin manifest and marketplace entry.
- Add `$claude-review` and `$claude-review-setup` skills.
- Implement working-tree and branch target resolution.
- Add the standard and adversarial prompt modes, output schema, parser, and renderer.
- Document installation, authentication, approval expectations, and examples.

Exit criterion: a new Codex CLI thread discovers the installed skill and can run a read-only
review of uncommitted changes or `main...HEAD`.

### Phase 2 — PR support and hardening

- Add `--pr <number|url>` through authenticated GitHub CLI calls.
- Add validation for changed-line ranges, renames, deletions, binary files, submodules, detached
  HEAD, missing remotes, and paths containing spaces or shell metacharacters.
- Add timeouts, signal forwarding, cancellation, helpful auth/network failures, and complete unit
  coverage using fake executables.
- Test on macOS and Linux first; add Windows CI once process and path behavior is stable.

Exit criterion: local and remote PR review produce the same schema and never require a checkout or
workspace write.

### Phase 3 — large reviews and background jobs

- Batch large patches by file and dependency area under a configurable byte/token budget.
- Run a final synthesis pass that de-duplicates findings without losing file/line evidence.
- Add optional background execution with stored job state and explicit skills for status, result,
  and cancellation.
- Keep foreground execution as the default for small reviews.

Exit criterion: a multi-file review can survive Codex restarts, expose progress, and return a
single deterministic report.

### Phase 4 — optional advanced modes

- Add Claude Code's cloud `ultrareview` as an opt-in backend for users who want a hosted
  multi-agent review and understand its authentication, network, latency, and usage implications.
- Consider an opt-in Codex `Stop` hook that runs Claude before Codex finishes a change.
- Add any review gate only after loop prevention, maximum-attempt limits, timeout behavior, and
  cost warnings are tested.

Do not enable an automatic review gate by default.

## Test plan

### Unit tests

- argument parsing and target precedence;
- default-branch and merge-base detection;
- staged, unstaged, untracked, rename, delete, binary, submodule, and empty-diff handling;
- command construction with `shell: false` and hostile refs/paths;
- Claude capability/auth detection;
- schema validation, malformed JSON, timeouts, non-zero exits, and partial output;
- renderer ordering, line links, de-duplication, and off-diff findings;
- before/after workspace fingerprint comparison.

### Integration tests

- fixture repositories for working-tree, branch, and PR-shaped patches;
- fake `claude` and `gh` binaries for deterministic CI with no model usage;
- plugin manifest validation and local marketplace install;
- new-thread skill discovery in Codex CLI;
- opt-in live Claude smoke test guarded by an environment variable and never run on pull requests.

### Security tests

- prompt injection text inside source, comments, filenames, and commit messages;
- shell metacharacters in refs, paths, PR URLs, and focus text;
- symlinks escaping the repository;
- oversized patches and untracked files;
- confirmation that nested Claude has no mutation or arbitrary command tool;
- confirmation that auth tokens and environment variables never appear in logs or reports.

## Acceptance criteria for v1

- A user can install the plugin, start a new Codex CLI thread, and explicitly invoke
  `$claude-review`.
- Working-tree and base-branch reviews return validated findings with file and line evidence.
- The skill supports focused/adversarial review without weakening the read-only boundary.
- The runner works with existing Claude Code auth and gives a clear setup error when unauthenticated.
- No project files, Git refs, Claude sessions, or credentials are changed by a review.
- No review input is passed through a shell.
- Empty and oversized review targets fail honestly; they never produce a misleading approval.
- Unit and fixture integration tests run without Claude credentials or paid model calls.
- The plugin manifest and marketplace package pass Codex validation.

## Explicit non-goals for v1

- editing code based on findings;
- posting comments to GitHub automatically;
- task delegation or session transfer between Codex and Claude;
- a mandatory stop-time review gate;
- background job persistence;
- cloud `ultrareview` as the default backend;
- loading the user's Claude project plugins, hooks, MCP servers, or `CLAUDE.md` into the nested
  review.

## Licensing note

The reference repository is Apache-2.0 licensed. Reusing architectural ideas is straightforward.
If implementation copies or adapts source rather than reimplementing the behavior, preserve the
required license and NOTICE attribution and record which files were derived.

## Recommended first implementation slice

Build Phase 0 and Phase 1 together on a feature branch. The smallest credible demo is:

1. `$claude-review review this working tree`;
2. deterministic target collection with no shell interpolation;
3. a safe, non-persistent `claude --print` call with only read tools;
4. structured findings rendered in Codex;
5. fake-CLI tests plus one manually authorized live smoke test.

That slice proves the product idea before investing in PR fetching, background orchestration, or
automatic gates.
