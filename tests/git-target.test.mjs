import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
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
  DirtyBranchReviewError,
  PatchTooLargeError,
  resolveReviewTarget,
} from '../plugins/claude-review/scripts/lib/review-target.mjs';
import { parsePullRequestPatch } from '../plugins/claude-review/scripts/lib/github.mjs';

test('GitHub PR patches expose changed files and binary omissions', () => {
  const files = parsePullRequestPatch([
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js', '+++ b/src/a.js', '@@ -1 +1 @@', '-old', '+new',
    'diff --git a/image.png b/image.png',
    'new file mode 100644', 'Binary files /dev/null and b/image.png differ',
  ].join('\n'));
  assert.deepEqual(files, [
    { path: 'src/a.js', status: 'M', source: 'pr' },
    { path: 'image.png', status: 'A', source: 'pr', binary: true },
  ]);
});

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
  assert.deepEqual(invocation.args, [
    '-c', 'core.fsmonitor=false', 'rev-parse', '--end-of-options', hostile,
  ]);
  assert.equal(invocation.options.shell, false);
  assert.equal(invocation.options.env.GIT_OPTIONAL_LOCKS, '0');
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

test('working-tree scope can target a linked worktree without changing cwd', async () => {
  const repository = await fixture();
  const linkedParent = await mkdtemp(path.join(os.tmpdir(), 'claude-review-linked-parent-'));
  const linked = path.join(linkedParent, 'linked-worktree');
  git(repository, 'worktree', 'add', '-b', 'linked', linked, 'main');
  await writeFile(path.join(linked, 'tracked.txt'), 'linked change\n');
  const target = await resolveReviewTarget({ cwd: repository, scope: 'working-tree', worktree: linked });
  assert.ok(target.repositoryRoot.endsWith('/linked-worktree'));
  assert.match(target.patches.unstaged, /linked change/);
  assert.equal((await readFile(path.join(repository, 'tracked.txt'), 'utf8')), 'base\n');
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

test('untracked symlinks include only link text and never dereference ignored files', { skip: process.platform === 'win32' }, async () => {
  const repository = await fixture();
  await writeFile(path.join(repository, '.gitignore'), '.env\n');
  await writeFile(path.join(repository, '.env'), 'TOP_SECRET_VALUE\n');
  git(repository, 'add', '.gitignore');
  git(repository, 'commit', '-m', 'ignore secrets');
  await symlink('.env', path.join(repository, 'secret-link'));
  const target = await resolveReviewTarget({ cwd: repository, scope: 'working-tree' });
  const link = target.untrackedFiles.find((file) => file.path === 'secret-link');
  assert.equal(link.content, '.env');
  assert.doesNotMatch(link.content, /TOP_SECRET_VALUE/);
  assert.match(link.note, /without dereferencing/);
});

test('diff collection and fingerprints never execute configured textconv commands', async () => {
  const repository = await fixture();
  const marker = path.join(repository, 'TEXTCONV_RAN');
  const textconv = path.join(repository, 'textconv.mjs');
  await writeFile(path.join(repository, '.gitattributes'), 'tracked.txt diff=hostile\n');
  await writeFile(textconv, `#!/usr/bin/env node\nimport { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nprocess.stdout.write(readFileSync(process.argv[2]));\n`);
  await chmod(textconv, 0o755);
  git(repository, 'add', '.gitattributes');
  git(repository, 'commit', '-m', 'configure attributes');
  git(repository, 'config', 'diff.hostile.textconv', textconv);
  await writeFile(path.join(repository, 'tracked.txt'), 'changed without textconv\n');

  await captureStatusFingerprint(repository);
  const target = await resolveReviewTarget({ cwd: repository, scope: 'working-tree' });
  assert.match(target.patches.unstaged, /changed without textconv/);
  await assert.rejects(readFile(marker));
});

test('branch scope rejects a dirty checkout whose context would contradict the commit diff', async () => {
  const repository = await fixture();
  git(repository, 'switch', '-c', 'feature');
  await writeFile(path.join(repository, 'tracked.txt'), 'dirty context\n');
  await assert.rejects(
    resolveReviewTarget({ cwd: repository, scope: 'branch', base: 'main' }),
    (error) => error instanceof DirtyBranchReviewError && /clean working tree/.test(error.message),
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

test('status fingerprints detect checkout changes even when HEAD commit and status match', async () => {
  const repository = await fixture();
  git(repository, 'branch', 'same-commit');
  const before = await captureStatusFingerprint(repository);
  git(repository, 'switch', 'same-commit');
  const after = await captureStatusFingerprint(repository);
  assert.equal(before.headCommit, after.headCommit);
  assert.notEqual(before.headRef, after.headRef);
  assert.notEqual(before.digest, after.digest);
  assert.throws(() => assertStatusFingerprintUnchanged(before, after), /working tree changed/i);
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
