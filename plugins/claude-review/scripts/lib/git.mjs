import { createHash } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

/** The default combined diff/content budget used by review-target.mjs (200 KiB). */
export const DEFAULT_MAX_PATCH_BYTES = 200 * 1024;

/** Maximum size of one untracked text file included in a review (64 KiB). */
export const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 64 * 1024;

const SAFE_GIT_PREFIX = ['-c', 'core.fsmonitor=false'];

export class GitCommandError extends Error {
  constructor(args, result) {
    const detail = result.stderr.trim() || `git exited with status ${result.exitCode}`;
    super(`git ${args.join(' ')} failed: ${detail}`);
    this.name = 'GitCommandError';
    this.args = [...args];
    this.exitCode = result.exitCode;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

export class WorkspaceChangedError extends Error {
  constructor(before, after) {
    super('The Git working tree changed while the review was running. Review results were discarded.');
    this.name = 'WorkspaceChangedError';
    this.before = before;
    this.after = after;
  }
}

/**
 * Spawn Git without a shell. This is exported so callers can share the exact
 * process policy and tests can inject a spawn implementation.
 */
export function runGit(args, {
  cwd = process.cwd(),
  env = process.env,
  allowFailure = false,
  spawnImpl = nodeSpawn,
} = {}) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Git arguments must be an array of strings');
  }

  return new Promise((resolve, reject) => {
    const child = spawnImpl('git', [...SAFE_GIT_PREFIX, ...args], {
      cwd,
      env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];

    child.once('error', reject);
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.once('close', (exitCode, signal) => {
      const result = {
        exitCode: exitCode ?? 1,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      };
      if (result.exitCode !== 0 && !allowFailure) {
        reject(new GitCommandError(args, result));
      } else {
        resolve(result);
      }
    });
  });
}

/** Return the absolute top-level directory of the repository containing cwd. */
export async function findRepositoryRoot(cwd = process.cwd(), options = {}) {
  const result = await runGit(['rev-parse', '--show-toplevel'], { cwd, ...options });
  return result.stdout.trimEnd();
}

/** Return the current branch, or null for a detached HEAD. */
export async function getCurrentBranch(repositoryRoot, options = {}) {
  const result = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: repositoryRoot,
    allowFailure: true,
    ...options,
  });
  return result.exitCode === 0 ? result.stdout.trimEnd() : null;
}

/** Return porcelain status. The NUL-delimited representation is path-safe. */
export async function getPorcelainStatus(repositoryRoot, options = {}) {
  const result = await runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { cwd: repositoryRoot, ...options },
  );
  return result.stdout;
}

/** Capture a stable status digest before invoking an external reviewer. */
export async function captureStatusFingerprint(repositoryRoot, options = {}) {
  const [status, stagedDiff, unstagedDiff, untrackedOutput, headCommit, headRefResult] = await Promise.all([
    getPorcelainStatus(repositoryRoot, options),
    runGit(['diff', '--binary', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--'], {
      cwd: repositoryRoot,
      ...options,
    }).then((result) => result.stdout),
    runGit(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', '--'], {
      cwd: repositoryRoot,
      ...options,
    }).then((result) => result.stdout),
    runGit(['ls-files', '--others', '--exclude-standard', '-z', '--'], {
      cwd: repositoryRoot,
      ...options,
    }).then((result) => result.stdout),
    runGit(['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      ...options,
    }).then((result) => result.stdout.trimEnd()),
    runGit(['symbolic-ref', '--quiet', 'HEAD'], {
      cwd: repositoryRoot,
      allowFailure: true,
      ...options,
    }),
  ]);
  const headRef = headRefResult.exitCode === 0 ? headRefResult.stdout.trimEnd() : null;
  const hash = createHash('sha256')
    .update('head-commit\0').update(headCommit).update('\0')
    .update('head-ref\0').update(headRef ?? 'DETACHED').update('\0')
    .update('status\0').update(status)
    .update('staged\0').update(stagedDiff)
    .update('unstaged\0').update(unstagedDiff);

  for (const relativePath of untrackedOutput.split('\0').filter(Boolean).sort()) {
    const absolutePath = path.resolve(repositoryRoot, relativePath);
    const relative = path.relative(repositoryRoot, absolutePath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Git returned an untracked path outside the repository: ${relativePath}`);
    }
    const metadata = await lstat(absolutePath);
    hash.update('untracked\0').update(relativePath).update('\0');
    if (metadata.isSymbolicLink()) {
      hash.update('symlink\0').update(await readlink(absolutePath)).update('\0');
    } else if (metadata.isFile()) {
      hash.update('file\0').update(await readFile(absolutePath)).update('\0');
    } else {
      hash.update(`other:${metadata.mode}:${metadata.size}\0`);
    }
  }
  return {
    algorithm: 'sha256',
    digest: hash.digest('hex'),
    status,
    headCommit,
    headRef,
  };
}

/** Throw when two fingerprints differ. Intended for before/after review checks. */
export function assertStatusFingerprintUnchanged(before, after) {
  if (!before || !after || before.digest !== after.digest || before.status !== after.status) {
    throw new WorkspaceChangedError(before, after);
  }
}

/** Capture the after state and throw if it differs from a prior fingerprint. */
export async function verifyStatusFingerprint(repositoryRoot, before, options = {}) {
  const after = await captureStatusFingerprint(repositoryRoot, options);
  assertStatusFingerprintUnchanged(before, after);
  return after;
}

/**
 * Resolve a revision to a commit hash with option parsing terminated. This
 * makes user-provided refs such as hostile strings safe to pass to later Git
 * commands. Returns null when the revision does not exist.
 */
export async function resolveCommit(repositoryRoot, revision, options = {}) {
  if (typeof revision !== 'string' || revision.length === 0 || revision.includes('\0')) {
    throw new TypeError('revision must be a non-empty string without NUL bytes');
  }
  const result = await runGit(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`],
    { cwd: repositoryRoot, allowFailure: true, ...options },
  );
  return result.exitCode === 0 ? result.stdout.trimEnd() : null;
}

/**
 * Detect the default branch without fetching or mutating refs. Resolution
 * order is origin/HEAD, then local main, master, and trunk.
 */
export async function detectDefaultBranch(repositoryRoot, options = {}) {
  const originHead = await runGit(
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: repositoryRoot, allowFailure: true, ...options },
  );
  if (originHead.exitCode === 0) {
    const name = originHead.stdout.trimEnd();
    if (name && await resolveCommit(repositoryRoot, name, options)) return name;
  }

  for (const name of ['main', 'master', 'trunk']) {
    if (await resolveCommit(repositoryRoot, `refs/heads/${name}`, options)) return name;
  }
  return null;
}

/** Resolve the merge base between two already-safe commit hashes. */
export async function findMergeBase(repositoryRoot, leftCommit, rightCommit = 'HEAD', options = {}) {
  const left = await resolveCommit(repositoryRoot, leftCommit, options);
  const right = await resolveCommit(repositoryRoot, rightCommit, options);
  if (!left) throw new Error(`Base revision does not resolve to a commit: ${leftCommit}`);
  if (!right) throw new Error(`Revision does not resolve to a commit: ${rightCommit}`);
  const result = await runGit(['merge-base', left, right], { cwd: repositoryRoot, ...options });
  return result.stdout.trimEnd();
}
