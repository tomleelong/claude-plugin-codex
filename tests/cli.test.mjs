import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../plugins/claude-review/scripts/claude-review.mjs';

test('parseArgs accepts the documented review surface', () => {
  assert.deepEqual(parseArgs([
    'review', '--scope', 'branch', '--base', 'main', '--mode', 'adversarial',
    '--focus', 'authorization', '--model', 'opus', '--effort', 'high',
    '--max-patch-bytes', '4096', '--timeout-ms', '5000', '--json',
  ]), {
    command: 'review', scope: 'branch', base: 'main', mode: 'adversarial',
    focus: 'authorization', model: 'opus', effort: 'high', maxPatchBytes: 4096,
    timeoutMs: 5000, json: true, hostOutput: false,
  });
});

test('review is the default command', () => {
  assert.equal(parseArgs(['--scope', 'working-tree']).command, 'review');
});

test('host output is accepted for reviews but not setup', () => {
  assert.equal(parseArgs(['review', '--host-output']).hostOutput, true);
  assert.throws(() => parseArgs(['setup', '--host-output']), /setup accepts only/);
});

test('a base ref selects branch scope and conflicts with working-tree scope', () => {
  assert.equal(parseArgs(['review', '--base', 'main']).scope, 'branch');
  assert.throws(
    () => parseArgs(['review', '--scope', 'working-tree', '--base', 'main']),
    /only be used with branch scope/,
  );
});

test('setup rejects review-only options', () => {
  assert.throws(() => parseArgs(['setup', '--focus', 'auth']), /setup accepts only/);
});

test('numeric and enum arguments are validated', () => {
  assert.throws(() => parseArgs(['review', '--max-patch-bytes', '0']), /positive integer/);
  assert.throws(() => parseArgs(['review', '--effort', 'extreme']), /Unsupported effort/);
  assert.equal(parseArgs(['review', '--pr', '12']).scope, 'pr');
  assert.equal(parseArgs(['review', '--scope', 'working-tree', '--worktree', '../other']).worktree, '../other');
});

test('PR and base/worktree target combinations are rejected', () => {
  assert.throws(() => parseArgs(['review', '--scope', 'pr']), /requires --pr/);
  assert.throws(() => parseArgs(['review', '--pr', '12', '--base', 'main']), /branch scope/);
  assert.throws(() => parseArgs(['review', '--pr', '12', '--worktree', '../other']), /cannot be combined/);
});
