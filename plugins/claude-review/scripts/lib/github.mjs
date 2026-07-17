import { spawn as nodeSpawn } from 'node:child_process';

export class GitHubCommandError extends Error {
  constructor(args, result) {
    const detail = result.stderr.trim() || `gh exited with status ${result.exitCode}`;
    super(`gh ${args.join(' ')} failed: ${detail}`);
    this.name = 'GitHubCommandError';
    this.args = [...args];
    this.exitCode = result.exitCode;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

export function runGh(args, { cwd = process.cwd(), env = process.env, spawnImpl = nodeSpawn } = {}) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('GitHub CLI arguments must be an array of strings');
  }
  return new Promise((resolve, reject) => {
    const child = spawnImpl('gh', args, {
      cwd, env: { ...env, GH_PAGER: 'cat', GH_FORCE_TTY: '0' }, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.once('error', reject);
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.once('close', (exitCode, signal) => {
      const result = { exitCode: exitCode ?? 1, signal,
        stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
      if (result.exitCode !== 0) reject(new GitHubCommandError(args, result));
      else resolve(result);
    });
  });
}

function decodeGitPath(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"')) return trimmed.replace(/^b\//, '');
  try { return JSON.parse(trimmed).replace(/^b\//, ''); }
  catch { return trimmed.replace(/^"b\//, '').replace(/"$/, ''); }
}

/** Parse file/status metadata from a GitHub CLI unified patch. */
export function parsePullRequestPatch(patch) {
  const files = [];
  let current = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git (.+) (.+)$/.exec(line);
      current = match ? { oldPath: decodeGitPath(match[1]), path: decodeGitPath(match[2]), status: 'M' } : null;
      if (current) files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode ')) current.status = 'A';
    else if (line.startsWith('deleted file mode ')) current.status = 'D';
    else if (line.startsWith('similarity index ')) current.status = 'R';
    else if (line.startsWith('Binary files ')) current.binary = true;
    else if (line.startsWith('rename to ')) current.path = line.slice('rename to '.length);
  }
  return files.map(({ path, status, binary }) => ({ path, status, source: 'pr', ...(binary ? { binary: true } : {}) }));
}

function validateSelector(selector) {
  if (typeof selector !== 'string' || selector.trim() === '' || selector.includes('\0') || selector.startsWith('-')) {
    throw new TypeError('PR selector must be a non-empty number or URL without NUL bytes');
  }
  return selector;
}

export async function resolvePullRequest(selector, options = {}) {
  selector = validateSelector(selector);
  const metadataArgs = ['pr', 'view', selector, '--json', 'number,title,url,baseRefName,headRefName,headRefOid,headRepositoryOwner,headRepository'];
  const metadataResult = await runGh(metadataArgs, options);
  let metadata;
  try { metadata = JSON.parse(metadataResult.stdout); }
  catch (error) {
    throw new GitHubCommandError(metadataArgs, { ...metadataResult, stderr: `invalid JSON from gh: ${error.message}` });
  }
  const diffArgs = ['pr', 'diff', selector, '--patch'];
  const diffResult = await runGh(diffArgs, options);
  const changedFiles = parsePullRequestPatch(diffResult.stdout);
  return {
    selector, metadata, patch: diffResult.stdout, changedFiles, stat: null,
    notes: changedFiles.filter((file) => file.binary)
      .map((file) => `Binary content omitted by GitHub for ${JSON.stringify(file.path)}.`),
  };
}
