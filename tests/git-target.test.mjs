import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  DEFAULT_MAX_PATCH_BYTES,
  assertStatusFingerprintUnchanged,
  captureStatusFingerprint,
  detectDefaultBranch,
  runGit,
  verifyStatusFingerprint,
} from '../plugins/claude-review/scripts/lib/git.mjs';
import {
  PatchTooLargeError,
  UnsafeReviewPathError,
  resolveReviewTarget,
} from '../plugins/claude-review/scripts/lib/review-target.mjs';

function git(repository, ...args) {
  return execFileSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function fixture(initialBranch = 'main') {
  const repository = await mkdtemp(path.join(os.tmpdir(), 'claude-review-git-'));
  git(repository, 'init', '--initial-branch', initialBranch);
  git(repository, 'config', 'user.email', 'review@example.invalid');
  git(repository, 'config', 'user.name', 'Review Test');
  await writeFile(path.join(repository, 'tracked.txt'), 'base\n');
  git(repository, 'add', 'tracked.txt');
  git(repository, 'commit', '-m', 'base');
  return repository;
}

test('runGit always uses an argument array and shell:false', async () => {
  let invocation;
  const spawnImpl = (command, args, options) => {
    invocation = { command, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end('ok\n');
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };
  const hostile = '$(touch should-not-exist); --help';
  const result = await runGit(['rev-parse', '--end-of-options', hostile], { spawnImpl });
  assert.equal(result.stdout, 'ok\n');
  assert.equal(invocation.command, 'git');
  assert.deepEqual(invocation.args, ['rev-parse', '--end-of-options', hostile]);
  assert.equal(invocation.options.shell, false);
});

test('auto scope collects staged, unstaged, and safe untracked text without shell interpolation', async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, 'tracked.txt'), 'staged\n');
  git(repository, 'add', 'tracked.txt');
  await writeFile(path.join(repository, 'tracked.txt'), 'staged\nunstaged\n');
  const hostileName = 'new;$(touch PWNED).txt';
  await writeFile(path.join(repository, hostileName), 'review this text\n');

  const target = await resolveReviewTarget({ cwd: repository, scope: 'auto' });
  assert.equal(target.scope, 'working-tree');
  assert.match(target.patches.staged, /\+staged/);
  assert.match(target.patches.unstaged, /\+unstaged/);
  assert.deepEqual(
    target.changedFiles.map(({ source, path: filePath }) => [source, filePath]),
    [['staged', 'tracked.txt'], ['unstaged', 'tracked.txt'], ['untracked', hostileName]],
  );
  assert.equal(target.untrackedFiles[0].content, 'review this text\n');
  assert.equal(await readFile(path.join(repository, hostileName), 'utf8'), 'review this text\n');
  await assert.rejects(readFile(path.join(repository, 'PWNED')));
});

test('untracked binary and oversized files are explicitly noted and not included', async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, 'binary.dat'), Buffer.from([1, 0, 2]));
  await writeFile(path.join(repository, 'large.txt'), 'x'.repeat(10));

  const target = await resolveReviewTarget({
    cwd: repository,
    scope: 'working-tree',
    maxUntrackedFileBytes: 5,
  });
  const byPath = Object.fromEntries(target.untrackedFiles.map((entry) => [entry.path, entry]));
  assert.equal(byPath['binary.dat'].content, null);
  // Size is checked first, so use a binary file under the per-file cap.
  assert.match(byPath['binary.dat'].note, /binary/);
  assert.equal(byPath['large.txt'].content, null);
  assert.match(byPath['large.txt'].note, /oversized.*10 bytes/);
});

test('tracked binary patches omit payload and include an explicit note', async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, 'blob.bin'), Buffer.from([1, 0, 2]));
  git(repository, 'add', 'blob.bin');
  git(repository, 'commit', '-m', 'binary base');
  await writeFile(path.join(repository, 'blob.bin'), Buffer.from([4, 0, 5]));

  const target = await resolveReviewTarget({ cwd: repository, scope: 'working-tree' });
  assert.match(target.patches.unstaged, /Binary files .* differ/);
  assert.doesNotMatch(target.patches.unstaged, /GIT binary patch/);
  assert.ok(target.notes.some((note) => note.includes('Binary content omitted') && note.includes('blob.bin')));
});

test('branch scope diffs HEAD from the merge base, not the base branch tip', async () => {
  const repository = await fixture();
  git(repository, 'switch', '-c', 'feature');
  await writeFile(path.join(repository, 'feature.txt'), 'feature\n');
  git(repository, 'add', 'feature.txt');
  git(repository, 'commit', '-m', 'feature');
  git(repository, 'switch', 'main');
  await writeFile(path.join(repository, 'main-only.txt'), 'main\n');
  git(repository, 'add', 'main-only.txt');
  git(repository, 'commit', '-m', 'main moved');
  git(repository, 'switch', 'feature');

  const target = await resolveReviewTarget({ cwd: repository, scope: 'branch', base: 'main' });
  assert.equal(target.scope, 'branch');
  assert.equal(target.baseRef, 'main');
  assert.match(target.patches.branch, /feature\.txt/);
  assert.doesNotMatch(target.patches.branch, /main-only\.txt/);
  assert.equal(target.changedFiles[0].path, 'feature.txt');
  assert.ok(target.mergeBase);
});

test('default branch detection prefers origin/HEAD, then main/master/trunk', async () => {
  const repository = await fixture('trunk');
  assert.equal(await detectDefaultBranch(repository), 'trunk');
  git(repository, 'branch', 'main');
  assert.equal(await detectDefaultBranch(repository), 'main');
  git(repository, 'update-ref', 'refs/remotes/origin/release', 'HEAD');
  git(repository, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release');
  assert.equal(await detectDefaultBranch(repository), 'origin/release');
});

test('escaping untracked symlinks are rejected', { skip: process.platform === 'win32' }, async () => {
  const repository = await fixture();
  await symlink('../outside-secret', path.join(repository, 'escape-link'));
  await assert.rejects(
    resolveReviewTarget({ cwd: repository, scope: 'working-tree' }),
    UnsafeReviewPathError,
  );
});

test('patch budget fails honestly instead of truncating', async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, 'tracked.txt'), `base\n${'line\n'.repeat(20)}`);
  await assert.rejects(
    resolveReviewTarget({ cwd: repository, scope: 'working-tree', maxPatchBytes: 8 }),
    (error) => error instanceof PatchTooLargeError
      && error.actualBytes > error.maxBytes
      && /Nothing was truncated/.test(error.message),
  );
  assert.equal(DEFAULT_MAX_PATCH_BYTES, 204800);
});

test('status fingerprints detect content-only tracked and untracked mutations', async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, 'tracked.txt'), 'first same status\n');
  await writeFile(path.join(repository, 'untracked.txt'), 'first\n');
  const before = await captureStatusFingerprint(repository);
  await writeFile(path.join(repository, 'tracked.txt'), 'second same status\n');
  await writeFile(path.join(repository, 'untracked.txt'), 'second\n');
  const after = await captureStatusFingerprint(repository);
  assert.notEqual(before.digest, after.digest);
  assert.equal(before.status, after.status);
  assert.throws(() => assertStatusFingerprintUnchanged(before, after), /working tree changed/i);
  await assert.rejects(verifyStatusFingerprint(repository, before), /working tree changed/i);
});

test('hostile base revisions are data, not commands or options', async () => {
  const repository = await fixture();
  const marker = path.join(repository, 'REF_PWNED');
  await assert.rejects(
    resolveReviewTarget({
      cwd: repository,
      scope: 'branch',
      base: `--help;touch ${marker}`,
    }),
    /does not resolve to a local commit/,
  );
  await assert.rejects(readFile(marker));
});
