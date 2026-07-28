import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const runner = fileURLToPath(new URL('../plugins/claude-review/scripts/claude-review.mjs', import.meta.url));

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', shell: false, ...options });
}

test('assembled CLI reviews a fixture through a fake Claude executable without mutation', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'claude-review-e2e-'));
  const repository = path.join(fixture, 'repository');
  const bin = path.join(fixture, 'bin');
  const log = path.join(fixture, 'claude-args.json');
  await mkdir(repository);
  await mkdir(bin);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 1;\n');
  assert.equal(run('git', ['init', '-q', '-b', 'main'], { cwd: repository }).status, 0);
  assert.equal(run('git', ['add', 'hello.js'], { cwd: repository }).status, 0);
  assert.equal(run('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '-q', '-m', 'initial',
  ], { cwd: repository }).status, 0);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 2;\n');

  const fakeClaude = path.join(bin, 'claude');
  await writeFile(fakeClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture', apiProvider: 'fixture' }));
  process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt }));
console.log(JSON.stringify({ structured_output: {
  verdict: 'needs-attention',
  summary: 'The fixture change needs review.',
  findings: [{
    severity: 'high', title: 'Changed fixture value', body: 'The changed value demonstrates the review path.',
    file: 'hello.js', line_start: 1, line_end: 1, confidence: 0.99,
    recommendation: 'Verify the intended value.'
  }],
  next_steps: ['Confirm the fixture behavior.']
} }));
`);
  await chmod(fakeClaude, 0o755);

  const before = await readFile(path.join(repository, 'hello.js'), 'utf8');
  const result = run(process.execPath, [runner, 'review', '--scope', 'working-tree'], {
    cwd: repository,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_CLAUDE_LOG: log },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Claude Review/);
  assert.match(result.stdout, /needs-attention/);
  assert.match(result.stdout, /hello\.js:1/);
  assert.match(result.stdout, /No files were changed/);
  assert.equal(await readFile(path.join(repository, 'hello.js'), 'utf8'), before);

  const invocation = JSON.parse(await readFile(log, 'utf8'));
  assert.ok(invocation.args.includes('--safe-mode'));
  assert.ok(invocation.args.includes('--no-session-persistence'));
  assert.equal(invocation.args[invocation.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.match(invocation.prompt, /BEGIN_UNTRUSTED_REVIEW_DATA/);
  assert.doesNotMatch(invocation.args.join(' '), /Bash|Write|Edit/);
});

test('assembled CLI mirrors an empty structured-output diagnostic to stdout', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'claude-review-empty-output-'));
  const repository = path.join(fixture, 'repository');
  const bin = path.join(fixture, 'bin');
  await mkdir(repository);
  await mkdir(bin);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 1;\n');
  assert.equal(run('git', ['init', '-q', '-b', 'main'], { cwd: repository }).status, 0);
  assert.equal(run('git', ['add', 'hello.js'], { cwd: repository }).status, 0);
  assert.equal(run('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '-q', '-m', 'initial',
  ], { cwd: repository }).status, 0);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 2;\n');

  const fakeClaude = path.join(bin, 'claude');
  await writeFile(fakeClaude, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
} else {
  process.stderr.write('Claude produced no structured response');
}
`);
  await chmod(fakeClaude, 0o755);

  const result = run(process.execPath, [runner, 'review', '--scope', 'working-tree'], {
    cwd: repository,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Claude completed without structured output/);
  assert.match(result.stdout, /Claude produced no structured response/);
  assert.match(result.stderr, /Claude completed without structured output/);
});

test('host output mode returns an observable failed-review diagnostic', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'claude-review-host-output-'));
  const repository = path.join(fixture, 'repository');
  const bin = path.join(fixture, 'bin');
  await mkdir(repository);
  await mkdir(bin);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 1;\n');
  assert.equal(run('git', ['init', '-q', '-b', 'main'], { cwd: repository }).status, 0);
  assert.equal(run('git', ['add', 'hello.js'], { cwd: repository }).status, 0);
  assert.equal(run('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '-q', '-m', 'initial',
  ], { cwd: repository }).status, 0);
  await writeFile(path.join(repository, 'hello.js'), 'export const value = 2;\n');

  const fakeClaude = path.join(bin, 'claude');
  await writeFile(fakeClaude, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
} else {
  process.stderr.write('upstream failed');
}
`);
  await chmod(fakeClaude, 0o755);

  const result = run(process.execPath, [runner, 'review', '--scope', 'working-tree', '--host-output'], {
    cwd: repository,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Claude review did not return a valid structured report/);
  assert.match(result.stdout, /upstream failed/);
});

test('CLI rejects a target changed during capability probes before Claude review starts', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'claude-review-stale-'));
  const repository = path.join(fixture, 'repository');
  const bin = path.join(fixture, 'bin');
  const reviewed = path.join(fixture, 'review-started');
  await mkdir(repository);
  await mkdir(bin);
  const changedFile = path.join(repository, 'hello.js');
  await writeFile(changedFile, 'export const value = 1;\n');
  assert.equal(run('git', ['init', '-q', '-b', 'main'], { cwd: repository }).status, 0);
  assert.equal(run('git', ['add', 'hello.js'], { cwd: repository }).status, 0);
  assert.equal(run('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '-q', '-m', 'initial',
  ], { cwd: repository }).status, 0);
  await writeFile(changedFile, 'export const value = 2;\n');

  const fakeClaude = path.join(bin, 'claude');
  await writeFile(fakeClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  writeFileSync(process.env.CHANGED_FILE, 'export const value = 3;\\n');
  console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'fixture' }));
  process.exit(0);
}
writeFileSync(process.env.REVIEW_STARTED, 'unexpected');
`);
  await chmod(fakeClaude, 0o755);

  const result = run(process.execPath, [runner, 'review', '--scope', 'working-tree'], {
    cwd: repository,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CHANGED_FILE: changedFile,
      REVIEW_STARTED: reviewed,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /working tree changed/i);
  await assert.rejects(readFile(reviewed));
});
