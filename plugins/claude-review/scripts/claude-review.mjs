#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  getClaudeAuthStatus,
  probeClaudeCapabilities,
  runClaudeReview,
} from './lib/claude.mjs';
import {
  captureStatusFingerprint,
  findRepositoryRoot,
  runGit,
  verifyStatusFingerprint,
} from './lib/git.mjs';
import { normalizeReview, renderReview } from './lib/render.mjs';
import { buildReviewPrompt, addUntrackedChangedLines, extractChangedLines } from './lib/review-prompt.mjs';
import { resolveReviewTarget } from './lib/review-target.mjs';

const HELP = `Claude Review for Codex

Usage:
  claude-review.mjs setup [--json]
  claude-review.mjs review [options]

Review options:
  --scope <auto|working-tree|branch|pr>  Target selection (default: auto)
  --pr <number|url>                   Review a GitHub PR without checking it out
  --worktree <path>                   Review a linked worktree path
  --base <ref>                        Local base ref for branch review
  --mode <standard|adversarial>       Review style (default: standard)
  --focus <text>                      User-supplied review focus
  --model <alias>                     Optional Claude model or alias
  --effort <level>                    low, medium, high, xhigh, or max
  --max-patch-bytes <n>               Input budget (default: 204800)
  --timeout-ms <n>                    Claude timeout (default: 600000)
  --host-output                       Return failed-review diagnostics on stdout for Codex hosts
  --json                              Emit validated JSON instead of Markdown
  -h, --help                          Show this help

The runner never fetches refs, checks out branches, writes files, or posts comments.`;

const VALUE_OPTIONS = new Map([
  ['--scope', 'scope'], ['--base', 'base'], ['--mode', 'mode'], ['--focus', 'focus'],
  ['--model', 'model'], ['--effort', 'effort'], ['--max-patch-bytes', 'maxPatchBytes'],
  ['--timeout-ms', 'timeoutMs'], ['--pr', 'pr'], ['--worktree', 'worktree'],
]);

export function parseArgs(argv) {
  const args = [...argv];
  let command = 'review';
  if (args[0] === 'review' || args[0] === 'setup') command = args.shift();
  const options = { command, scope: 'auto', mode: 'standard', json: false, hostOutput: false };
  while (args.length) {
    const argument = args.shift();
    if (argument === '--json') options.json = true;
    else if (argument === '--host-output') options.hostOutput = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (VALUE_OPTIONS.has(argument)) {
      if (!args.length) throw new TypeError(`${argument} requires a value`);
      options[VALUE_OPTIONS.get(argument)] = args.shift();
    } else {
      throw new TypeError(`Unknown argument: ${argument}`);
    }
  }
  if (!['auto', 'working-tree', 'branch', 'pr'].includes(options.scope)) {
    throw new TypeError(`Unsupported scope: ${options.scope}`);
  }
  if (options.scope === 'pr' && !options.pr) {
    throw new TypeError('--scope pr requires --pr <number|url>');
  }
  if (!['standard', 'adversarial'].includes(options.mode)) {
    throw new TypeError(`Unsupported mode: ${options.mode}`);
  }
  if (options.effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(options.effort)) {
    throw new TypeError(`Unsupported effort: ${options.effort}`);
  }
  for (const key of ['maxPatchBytes', 'timeoutMs']) {
    if (options[key] !== undefined) {
      const number = Number(options[key]);
      if (!Number.isSafeInteger(number) || number <= 0) throw new TypeError(`${key} must be a positive integer`);
      options[key] = number;
    }
  }
  if (options.base && options.scope === 'auto') options.scope = 'branch';
  if (options.base && options.scope !== 'branch') {
    throw new TypeError('--base can only be used with branch scope');
  }
  if (options.pr && options.scope === 'branch') {
    throw new TypeError('--pr cannot be combined with branch scope; use --scope pr or omit --scope');
  }
  if (options.pr) options.scope = 'pr';
  if (options.worktree && options.scope === 'pr') {
    throw new TypeError('--worktree cannot be combined with --pr');
  }
  if (command === 'setup') {
    const invalid = ['base', 'pr', 'worktree', 'focus', 'model', 'effort', 'maxPatchBytes', 'timeoutMs', 'hostOutput']
      .filter((key) => options[key] !== undefined);
    if (options.scope !== 'auto' || options.mode !== 'standard' || invalid.length) {
      throw new TypeError('setup accepts only --json or --help');
    }
  }
  return options;
}

async function runSetup(options, signal) {
  const git = await runGit(['--version'], { cwd: process.cwd() });
  const capabilities = await probeClaudeCapabilities({ cwd: process.cwd(), signal });
  const auth = await getClaudeAuthStatus({ cwd: process.cwd(), signal });
  const report = {
    node: { ok: true, version: process.version },
    git: { ok: true, version: git.stdout.trim() },
    claude: {
      ok: capabilities.required,
      missing_flags: capabilities.missing,
      authenticated: auth.authenticated,
      auth_method: auth.authMethod,
      message: auth.message,
    },
  };
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write([
      'Claude Review setup',
      `- Node: ${report.node.version}`,
      `- Git: ${report.git.version}`,
      `- Claude required flags: ${report.claude.ok ? 'available' : `missing ${report.claude.missing_flags.join(', ')}`}`,
      `- Authentication: ${report.claude.message}`,
    ].join('\n') + '\n');
  }
  return report.claude.ok && report.claude.authenticated ? 0 : 1;
}

function targetLabel(target) {
  if (target.scope === 'pr') {
    const pr = target.pullRequest;
    return `PR #${pr?.number ?? 'unknown'} (${pr?.baseRefName ?? 'base'} <- ${pr?.headRefName ?? 'head'})`;
  }
  return target.scope === 'branch'
    ? `${target.baseRef}@${target.mergeBase}...HEAD`
    : `working tree on ${target.currentBranch ?? 'detached HEAD'}`;
}

async function runReview(options, signal) {
  const reviewCwd = options.worktree ? path.resolve(process.cwd(), options.worktree) : process.cwd();
  const repositoryRoot = await findRepositoryRoot(reviewCwd);
  const before = await captureStatusFingerprint(repositoryRoot);
  const target = await resolveReviewTarget({
    cwd: repositoryRoot,
    scope: options.scope,
    base: options.base,
    pr: options.pr,
    worktree: options.worktree,
    maxPatchBytes: options.maxPatchBytes,
  });
  if (target.patchBytes === 0) {
    throw new Error('The selected review target is empty. No Claude call was made.');
  }

  const capabilities = await probeClaudeCapabilities({ cwd: target.repositoryRoot, signal });
  if (!capabilities.required) {
    throw new Error(`Claude CLI is missing required flags: ${capabilities.missing.join(', ')}`);
  }
  const auth = await getClaudeAuthStatus({ cwd: target.repositoryRoot, signal });
  if (!auth.authenticated) throw new Error(auth.message);

  const schema = JSON.parse(await readFile(new URL('../schemas/review-output.schema.json', import.meta.url), 'utf8'));
  const prompt = await buildReviewPrompt({ mode: options.mode, focus: options.focus, target });
  await verifyStatusFingerprint(target.repositoryRoot, before);
  let result;
  let reviewError;
  try {
    result = await runClaudeReview({
      prompt,
      schema,
      model: options.model,
      effort: options.effort,
      cwd: target.repositoryRoot,
      timeoutMs: options.timeoutMs,
      signal,
      capabilities,
    });
  } catch (error) {
    reviewError = error;
  }
  await verifyStatusFingerprint(target.repositoryRoot, before);
  if (reviewError) throw reviewError;

  const changedLines = addUntrackedChangedLines(extractChangedLines(target.patches), target.untrackedFiles);
  const diagnostics = {
    ...result.diagnostics,
    target: targetLabel(target),
    model: result.diagnostics.model ?? options.model,
    diffOmitted: target.notes.some((note) => /omitted|oversized/i.test(note)),
  };
  const normalized = normalizeReview(result.review, { changedFiles: target.changedFiles, changedLines });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      label: 'Claude Review',
      ...normalized,
      diagnostics,
      target: { scope: target.scope, changed_files: target.changedFiles, patch_bytes: target.patchBytes, pull_request: target.pullRequest ?? null },
      no_files_changed: true,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderReview(result.review, {
      target: { changedFiles: target.changedFiles, changedLines },
      diagnostics,
    })}\n`);
  }
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const controller = new AbortController();
  const abort = (name) => controller.abort(new Error(`Review cancelled by ${name}`));
  const onSigint = () => abort('SIGINT');
  const onSigterm = () => abort('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  try {
    return options.command === 'setup'
      ? await runSetup(options, controller.signal)
      : await runReview(options, controller.signal);
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const hostOutput = process.argv.includes('--host-output');
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      const message = error?.code === 'ENOENT'
        ? `Required executable not found: ${error.path ?? error.message}`
        : error?.message ?? String(error);
      const diagnostic = [error?.stderr, error?.stdout].filter((value) => value?.trim()).join('\n');
      const output = `claude-review: ${message}${diagnostic ? `\n${diagnostic.trimEnd()}` : ''}\n`;
      // The Codex command host surfaces stdout for failed skill commands but can omit stderr.
      // Keep stderr for terminal users while mirroring the actionable diagnostic for the host.
      process.stderr.write(output);
      process.stdout.write(output);
      // Codex's command host can discard output from non-zero commands. This mode is
      // intentionally opt-in and makes the failed-review diagnostic observable there.
      process.exitCode = hostOutput ? 0 : 1;
    },
  );
}
