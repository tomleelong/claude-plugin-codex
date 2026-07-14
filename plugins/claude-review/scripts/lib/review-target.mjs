import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_MAX_PATCH_BYTES,
  DEFAULT_MAX_UNTRACKED_FILE_BYTES,
  detectDefaultBranch,
  findMergeBase,
  findRepositoryRoot,
  getCurrentBranch,
  getPorcelainStatus,
  resolveCommit,
  runGit,
} from './git.mjs';

export class PatchTooLargeError extends Error {
  constructor(actualBytes, maxBytes) {
    super(`Review input is ${actualBytes} bytes, exceeding the configured ${maxBytes}-byte limit. Nothing was truncated; raise maxPatchBytes or narrow the review.`);
    this.name = 'PatchTooLargeError';
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

export class DefaultBranchNotFoundError extends Error {
  constructor() {
    super('No default branch was found. Specify --base <ref>, or create/fetch origin/HEAD, main, master, or trunk explicitly. No fetch was attempted.');
    this.name = 'DefaultBranchNotFoundError';
  }
}

export class UnsafeReviewPathError extends Error {
  constructor(filePath, reason) {
    super(`Unsafe untracked path ${JSON.stringify(filePath)}: ${reason}`);
    this.name = 'UnsafeReviewPathError';
    this.path = filePath;
  }
}

function validateBudget(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function parseNameStatus(output, source) {
  const fields = output.split('\0');
  const files = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    files.push({ status: fields[index], path: fields[index + 1], source });
  }
  return files;
}

function parseNumstatBinaryPaths(output) {
  const binary = [];
  for (const record of output.split('\0')) {
    if (!record) continue;
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    if (first === -1 || second === -1) continue;
    if (record.slice(0, first) === '-' && record.slice(first + 1, second) === '-') {
      binary.push(record.slice(second + 1));
    }
  }
  return binary;
}

function dedupeChangedFiles(files) {
  const seen = new Set();
  return files.filter((file) => {
    const key = `${file.source}\0${file.path}\0${file.status}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function gitText(repositoryRoot, args, gitOptions) {
  return (await runGit(args, { cwd: repositoryRoot, ...gitOptions })).stdout;
}

async function collectDiff(repositoryRoot, rangeArgs, source, gitOptions) {
  const shared = ['--no-ext-diff', '--no-renames'];
  const [patch, nameStatus, statText, numstat] = await Promise.all([
    gitText(repositoryRoot, ['diff', ...shared, ...rangeArgs, '--'], gitOptions),
    gitText(repositoryRoot, ['diff', '--name-status', '-z', ...shared, ...rangeArgs, '--'], gitOptions),
    gitText(repositoryRoot, ['diff', '--stat', ...shared, ...rangeArgs, '--'], gitOptions),
    gitText(repositoryRoot, ['diff', '--numstat', '-z', ...shared, ...rangeArgs, '--'], gitOptions),
  ]);
  const binaryPaths = parseNumstatBinaryPaths(numstat);
  return {
    patch,
    changedFiles: parseNameStatus(nameStatus, source),
    stat: statText,
    notes: binaryPaths.map((filePath) => `Binary content omitted by Git for ${JSON.stringify(filePath)}.`),
  };
}

async function listUntracked(repositoryRoot, gitOptions) {
  const output = await gitText(
    repositoryRoot,
    ['ls-files', '--others', '--exclude-standard', '-z', '--'],
    gitOptions,
  );
  return output.split('\0').filter(Boolean);
}

async function inspectUntracked(repositoryRoot, relativePath, maxFileBytes) {
  const absolutePath = path.resolve(repositoryRoot, relativePath);
  if (!isWithin(repositoryRoot, absolutePath)) {
    throw new UnsafeReviewPathError(relativePath, 'the path escapes the repository root');
  }

  const entry = await lstat(absolutePath);
  let dataPath = absolutePath;
  const notes = [];
  if (entry.isSymbolicLink()) {
    const target = await readlink(absolutePath);
    const lexicalTarget = path.resolve(path.dirname(absolutePath), target);
    if (!isWithin(repositoryRoot, lexicalTarget)) {
      throw new UnsafeReviewPathError(relativePath, `symlink target ${JSON.stringify(target)} escapes the repository`);
    }
    try {
      const resolvedTarget = await realpath(absolutePath);
      if (!isWithin(repositoryRoot, resolvedTarget)) {
        throw new UnsafeReviewPathError(relativePath, `symlink target ${JSON.stringify(target)} escapes the repository`);
      }
      dataPath = resolvedTarget;
    } catch (error) {
      if (error instanceof UnsafeReviewPathError) throw error;
      return {
        path: relativePath,
        bytes: Buffer.byteLength(target),
        content: target,
        note: `Untracked symlink is dangling; included link target ${JSON.stringify(target)} as text.`,
      };
    }
    notes.push(`Untracked symlink target stays inside the repository: ${JSON.stringify(target)}.`);
  }

  const metadata = entry.isSymbolicLink() ? await stat(dataPath) : entry;
  if (!metadata.isFile()) {
    return { path: relativePath, bytes: 0, content: null, note: 'Untracked entry is not a regular file; content was omitted.' };
  }
  if (metadata.size > maxFileBytes) {
    return {
      path: relativePath,
      bytes: metadata.size,
      content: null,
      note: `Untracked file is oversized (${metadata.size} bytes; per-file limit ${maxFileBytes} bytes); content was omitted.`,
    };
  }

  const content = await readFile(dataPath);
  if (content.includes(0)) {
    return {
      path: relativePath,
      bytes: content.length,
      content: null,
      note: 'Untracked file appears to be binary; content was omitted.',
    };
  }
  return {
    path: relativePath,
    bytes: content.length,
    content: content.toString('utf8'),
    note: notes.length ? notes.join(' ') : null,
  };
}

async function collectWorkingTree(repositoryRoot, maxUntrackedFileBytes, gitOptions) {
  const [staged, unstaged, paths] = await Promise.all([
    collectDiff(repositoryRoot, ['--cached'], 'staged', gitOptions),
    collectDiff(repositoryRoot, [], 'unstaged', gitOptions),
    listUntracked(repositoryRoot, gitOptions),
  ]);
  const untrackedFiles = [];
  for (const relativePath of paths) {
    untrackedFiles.push(await inspectUntracked(repositoryRoot, relativePath, maxUntrackedFileBytes));
  }
  return {
    patches: { staged: staged.patch, unstaged: unstaged.patch, branch: null },
    changedFiles: dedupeChangedFiles([
      ...staged.changedFiles,
      ...unstaged.changedFiles,
      ...paths.map((filePath) => ({ status: '??', path: filePath, source: 'untracked' })),
    ]),
    diffStats: { staged: staged.stat, unstaged: unstaged.stat, branch: null },
    untrackedFiles,
    notes: [...staged.notes, ...unstaged.notes, ...untrackedFiles.flatMap((file) => file.note ? [file.note] : [])],
  };
}

function reviewInputBytes(bundle) {
  return Object.values(bundle.patches).reduce(
    (total, patchText) => total + (patchText === null ? 0 : Buffer.byteLength(patchText)),
    bundle.untrackedFiles.reduce(
      (total, file) => total + (file.content === null ? 0 : Buffer.byteLength(file.content)),
      0,
    ),
  );
}

/**
 * Resolve and collect a local review target.
 *
 * Options:
 * - scope: "auto", "working-tree", or "branch" (default "auto")
 * - base: optional branch/commit-ish for branch scope
 * - maxPatchBytes: combined patch plus included untracked-text budget; defaults
 *   to DEFAULT_MAX_PATCH_BYTES. The resolver throws rather than truncating.
 * - maxUntrackedFileBytes: per-file inclusion limit (oversized files get notes)
 * - gitOptions: primarily for injected process implementations in tests
 *
 * The returned object is the CLI-facing bundle: repository metadata, changed
 * files, separate patches, diff stats, included untracked text, and notes.
 */
export async function resolveReviewTarget({
  cwd = process.cwd(),
  scope = 'auto',
  base = null,
  maxPatchBytes = DEFAULT_MAX_PATCH_BYTES,
  maxUntrackedFileBytes = DEFAULT_MAX_UNTRACKED_FILE_BYTES,
  gitOptions = {},
} = {}) {
  if (!['auto', 'working-tree', 'branch'].includes(scope)) {
    throw new TypeError(`Unsupported review scope: ${scope}`);
  }
  validateBudget('maxPatchBytes', maxPatchBytes);
  validateBudget('maxUntrackedFileBytes', maxUntrackedFileBytes);

  const repositoryRoot = await findRepositoryRoot(cwd, gitOptions);
  const [status, currentBranch] = await Promise.all([
    getPorcelainStatus(repositoryRoot, gitOptions),
    getCurrentBranch(repositoryRoot, gitOptions),
  ]);
  const resolvedScope = scope === 'auto' ? (status.length > 0 ? 'working-tree' : 'branch') : scope;

  let baseRef = null;
  let baseCommit = null;
  let mergeBase = null;
  let collected;
  if (resolvedScope === 'working-tree') {
    collected = await collectWorkingTree(repositoryRoot, maxUntrackedFileBytes, gitOptions);
  } else {
    baseRef = base || await detectDefaultBranch(repositoryRoot, gitOptions);
    if (!baseRef) throw new DefaultBranchNotFoundError();
    baseCommit = await resolveCommit(repositoryRoot, baseRef, gitOptions);
    if (!baseCommit) {
      throw new Error(`Base revision does not resolve to a local commit: ${baseRef}. Fetch or create it explicitly; no fetch was attempted.`);
    }
    mergeBase = await findMergeBase(repositoryRoot, baseCommit, 'HEAD', gitOptions);
    const branch = await collectDiff(repositoryRoot, [mergeBase, 'HEAD'], 'branch', gitOptions);
    collected = {
      patches: { staged: null, unstaged: null, branch: branch.patch },
      changedFiles: branch.changedFiles,
      diffStats: { staged: null, unstaged: null, branch: branch.stat },
      untrackedFiles: [],
      notes: branch.notes,
    };
  }

  const patchBytes = reviewInputBytes(collected);
  if (patchBytes > maxPatchBytes) throw new PatchTooLargeError(patchBytes, maxPatchBytes);

  return {
    scope: resolvedScope,
    repositoryRoot,
    currentBranch,
    baseRef,
    baseCommit,
    mergeBase,
    status,
    patchBytes,
    maxPatchBytes,
    ...collected,
  };
}
