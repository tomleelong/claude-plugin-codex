import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  ClaudeProcessError,
  ClaudeTimeoutError,
  DEFAULT_TIMEOUT_MS,
  buildClaudeArgs,
  getClaudeAuthStatus,
  parseClaudeCapabilities,
  parseClaudeJsonOutput,
  probeClaudeCapabilities,
  runClaudeReview,
} from "../plugins/claude-review/scripts/lib/claude.mjs";

const schemaPath = resolve("plugins/claude-review/schemas/review-output.schema.json");
const schema = JSON.parse(await readFile(schemaPath, "utf8"));
assert.equal(schema.$schema, undefined, "Claude CLI must not need a remote JSON Schema metaschema");
assert.equal(schema.allOf, undefined, "Claude structured output supports only a restricted JSON Schema subset");
const cleanReview = {
  verdict: "approve",
  summary: "No defects found.",
  findings: [],
  next_steps: [],
};

test("default Claude timeout allows up to ten minutes", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
});

async function fakeClaude(source) {
  const directory = await mkdtemp(join(tmpdir(), "fake-claude-"));
  const executable = join(directory, process.platform === "win32" ? "claude.cmd" : "claude");
  await writeFile(executable, `#!/usr/bin/env node\n${source}\n`, "utf8");
  await chmod(executable, 0o755);
  return executable;
}

test("capability probe discovers required and optional flags from help", async () => {
  const executable = await fakeClaude(`
    if (process.argv[2] === '--help') {
      console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
    }
  `);
  const capabilities = await probeClaudeCapabilities({ claudePath: executable });
  assert.equal(capabilities.required, true);
  assert.equal(capabilities.model, true);
  assert.equal(capabilities.effort, true);
  assert.equal(capabilities.promptTransport, "stdin");
});

test("capability parser reports missing isolation flags", () => {
  const capabilities = parseClaudeCapabilities("--print --output-format");
  assert.equal(capabilities.required, false);
  assert.ok(capabilities.missing.includes("--safe-mode"));
});

test("auth status is parsed and unauthenticated status is actionable", async () => {
  const executable = await fakeClaude(`
    console.log(JSON.stringify({loggedIn: false, authMethod: 'none', apiProvider: 'firstParty'}));
    process.exitCode = 1;
  `);
  const status = await getClaudeAuthStatus({ claudePath: executable });
  assert.equal(status.authenticated, false);
  assert.match(status.message, /claude auth login/);
});

test("argument construction is read-only, schema constrained, and model opt-in", () => {
  const capabilities = { required: true, missing: [], model: true, effort: true };
  const args = buildClaudeArgs({ schema, model: "sonnet", effort: "high", capabilities });
  assert.deepEqual(args.slice(0, 9), [
    "--print", "--safe-mode", "--no-session-persistence", "--permission-mode", "dontAsk",
    "--tools", "Read,Glob,Grep", "--output-format", "json",
  ]);
  assert.equal(args[args.indexOf("--json-schema") + 1], JSON.stringify(schema));
  assert.deepEqual(args.slice(-4), ["--model", "sonnet", "--effort", "high"]);
  assert.ok(!args.includes("Bash"));
  assert.ok(!args.includes("Write"));
});

test("unsupported model and effort options fail instead of being silently ignored", () => {
  assert.throws(() => buildClaudeArgs({ schema, model: "opus", capabilities: {
    required: true, missing: [], model: false, effort: false,
  } }), /does not support --model/);
});

test("JSON parser accepts direct and known structured wrappers", () => {
  assert.deepEqual(parseClaudeJsonOutput(JSON.stringify(cleanReview)), cleanReview);
  assert.deepEqual(parseClaudeJsonOutput(JSON.stringify({
    type: "result",
    structured_output: cleanReview,
    modelUsage: { sonnet: {} },
  })), cleanReview);
  assert.deepEqual(parseClaudeJsonOutput(JSON.stringify({ result: JSON.stringify(cleanReview) })), cleanReview);
});

test("JSON parser rejects malformed and non-contract output", () => {
  assert.throws(() => parseClaudeJsonOutput(""), /completed without structured output/);
  assert.throws(() => parseClaudeJsonOutput("not json"), ClaudeProcessError);
  assert.throws(() => parseClaudeJsonOutput(JSON.stringify({ result: "hello" })), /malformed JSON/);
  assert.throws(() => parseClaudeJsonOutput(JSON.stringify({ ...cleanReview, extra: true })), /expected exactly/);
});

test("runner sends the prompt on stdin and uses direct argument-array spawning", async () => {
  const executable = await fakeClaude(`
    const args = process.argv.slice(2);
    if (args[0] === '--help') {
      console.log('--print --safe-mode --no-session-persistence --permission-mode --tools --output-format --json-schema --model --effort');
    } else {
      let prompt = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => prompt += chunk);
      process.stdin.on('end', () => {
        if (args.some(arg => arg.includes('hostile; touch'))) process.exit(12);
        const review = {verdict:'approve',summary:prompt,findings:[],next_steps:[]};
        console.log(JSON.stringify({type:'result', model:'claude-fixture', structured_output:review}));
      });
    }
  `);
  const prompt = "hostile; touch /tmp/should-not-exist";
  const result = await runClaudeReview({ claudePath: executable, prompt, schema });
  assert.equal(result.review.summary, prompt);
  assert.ok(Number.isFinite(result.diagnostics.durationMs));
  assert.equal(result.diagnostics.model, 'claude-fixture');
});

test("runner preserves non-zero stderr but redacts environment values", async () => {
  const executable = await fakeClaude(`
    process.stdout.write('structured failure');
    process.stderr.write('token=' + process.env.TEST_SECRET);
    process.exit(7);
  `);
  await assert.rejects(
    runClaudeReview({
      claudePath: executable,
      prompt: "review",
      schema,
      env: { ...process.env, TEST_SECRET: "very-secret-value" },
      capabilities: { required: true, missing: [], model: true, effort: true },
    }),
    (error) => error.code === 7 && !error.stderr.includes("very-secret-value")
      && error.stderr.includes("[REDACTED]") && error.stdout === "structured failure",
  );
});

test("runner retains stderr when a successful Claude process omits structured output", async () => {
  const executable = await fakeClaude(`
    process.stderr.write('upstream diagnostic');
  `);
  await assert.rejects(
    runClaudeReview({
      claudePath: executable,
      prompt: "review",
      schema,
      capabilities: { required: true, missing: [], model: true, effort: true },
    }),
    (error) => error instanceof ClaudeProcessError
      && /did not return a valid structured report/.test(error.message)
      && error.stderr === 'upstream diagnostic'
      && error.stdout === '',
  );
});

test("runner times out and terminates a hung process", async () => {
  const executable = await fakeClaude(`setInterval(() => {}, 1000);`);
  await assert.rejects(
    runClaudeReview({
      claudePath: executable,
      prompt: "review",
      schema,
      timeoutMs: 30,
      capabilities: { required: true, missing: [], model: true, effort: true },
    }),
    ClaudeTimeoutError,
  );
});

test("runner forwards cancellation to the child", async () => {
  const executable = await fakeClaude(`setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const promise = runClaudeReview({
    claudePath: executable,
    prompt: "review",
    schema,
    signal: controller.signal,
    capabilities: { required: true, missing: [], model: true, effort: true },
  });
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(promise, /cancelled by test/);
});
