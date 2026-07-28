import { spawn } from "node:child_process";
import { validateReviewContract, redactDiagnosticText } from "./render.mjs";

export const REQUIRED_CLAUDE_FLAGS = Object.freeze([
  "--print",
  "--safe-mode",
  "--no-session-persistence",
  "--permission-mode",
  "--tools",
  "--output-format",
  "--json-schema",
]);

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

export class ClaudeProcessError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ClaudeProcessError";
    Object.assign(this, details);
  }
}

export class ClaudeTimeoutError extends ClaudeProcessError {
  constructor(timeoutMs, details = {}) {
    super(`Claude review timed out after ${timeoutMs}ms`, { ...details, timeoutMs });
    this.name = "ClaudeTimeoutError";
  }
}

function runProcess(command, args, options = {}) {
  const {
    cwd,
    env = process.env,
    input,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    spawnImpl = spawn,
  } = options;
  return new Promise((resolve, reject) => {
    let child;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer;
    let forceKillTimer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);
      callback(value);
    };
    const terminate = () => {
      if (!child || child.killed) return;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => child?.kill("SIGKILL"), 1_000);
      forceKillTimer.unref?.();
    };
    const onAbort = () => terminate();
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    try {
      child = spawnImpl(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(reject, error));
    child.on("close", (code, closeSignal) => {
      if (timedOut) {
        finish(reject, new ClaudeTimeoutError(timeoutMs, { stdout, stderr, code, signal: closeSignal }));
      } else if (signal?.aborted) {
        finish(reject, signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      } else {
        finish(resolve, { code, signal: closeSignal, stdout, stderr });
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

function supportsFlag(help, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?:[\\s,=]|$)`, "m").test(help);
}

export function parseClaudeCapabilities(help) {
  const flags = Object.fromEntries(
    [...REQUIRED_CLAUDE_FLAGS, "--model", "--effort"].map((flag) => [flag, supportsFlag(help, flag)]),
  );
  return {
    flags,
    required: REQUIRED_CLAUDE_FLAGS.every((flag) => flags[flag]),
    missing: REQUIRED_CLAUDE_FLAGS.filter((flag) => !flags[flag]),
    model: flags["--model"],
    effort: flags["--effort"],
    promptTransport: "stdin",
  };
}

export async function probeClaudeCapabilities(options = {}) {
  const result = await runProcess(options.claudePath ?? "claude", ["--help"], options);
  if (result.code !== 0) {
    throw new ClaudeProcessError("Unable to inspect Claude CLI capabilities", result);
  }
  return { ...parseClaudeCapabilities(`${result.stdout}\n${result.stderr}`), help: result.stdout };
}

export async function getClaudeAuthStatus(options = {}) {
  const result = await runProcess(options.claudePath ?? "claude", ["auth", "status", "--json"], options);
  let status;
  try {
    status = JSON.parse(result.stdout.trim());
  } catch {
    status = null;
  }
  const authenticated = result.code === 0 && status?.loggedIn === true;
  return {
    authenticated,
    loggedIn: authenticated,
    authMethod: status?.authMethod ?? null,
    apiProvider: status?.apiProvider ?? null,
    message: authenticated ? "Claude authentication is ready."
      : "Claude is not authenticated. Run `claude auth login`, then try again.",
    code: result.code,
    stderr: redactDiagnosticText(result.stderr, options.env),
  };
}

export const checkClaudeAuth = getClaudeAuthStatus;

export function buildClaudeArgs({ schema, model, effort, capabilities } = {}) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("schema must be a JSON Schema object");
  }
  if (capabilities && !capabilities.required) {
    throw new ClaudeProcessError(`Claude CLI is missing required flags: ${capabilities.missing.join(", ")}`);
  }
  if (model && capabilities?.model === false) {
    throw new ClaudeProcessError("This Claude CLI does not support --model");
  }
  if (effort && capabilities?.effort === false) {
    throw new ClaudeProcessError("This Claude CLI does not support --effort");
  }
  const args = [
    "--print",
    "--safe-mode",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--tools", "Read,Glob,Grep",
    "--output-format", "json",
    "--json-schema", JSON.stringify(schema),
  ];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

function parseJson(value, description) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new ClaudeProcessError(`Claude returned malformed JSON in ${description}`, { cause: error });
  }
}

function hasContractShape(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && "verdict" in value && "summary" in value && "findings" in value && "next_steps" in value;
}

/** Parse direct schema output and known wrappers emitted by Claude CLI releases. */
export function parseClaudeJsonOutput(stdout) {
  const output = stdout.trim();
  if (!output) {
    throw new ClaudeProcessError("Claude completed without structured output");
  }
  const root = parseJson(output, "stdout");
  const candidates = [
    root,
    root?.structured_output,
    root?.structuredOutput,
    root?.output,
    root?.result,
  ];
  if (Array.isArray(root?.message?.content)) {
    candidates.push(...root.message.content.map((item) => item?.input ?? item?.text));
  }
  let lastError;
  for (let candidate of candidates) {
    if (candidate == null) continue;
    try {
      candidate = parseJson(candidate, "Claude result wrapper");
      if (!hasContractShape(candidate)) continue;
      return validateReviewContract(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  throw new ClaudeProcessError("Claude JSON output did not contain the review contract");
}

function reportedModel(stdout) {
  try {
    const root = JSON.parse(stdout.trim());
    return root?.model ?? root?.model_name ?? root?.metadata?.model ?? null;
  } catch {
    return null;
  }
}

export async function runClaudeReview(options = {}) {
  const {
    prompt,
    schema,
    model,
    effort,
    claudePath = "claude",
    env = process.env,
  } = options;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new TypeError("prompt must be a non-empty string");
  }
  const capabilities = options.capabilities ?? await probeClaudeCapabilities({ ...options, claudePath, env });
  const args = buildClaudeArgs({ schema, model, effort, capabilities });
  const startedAt = Date.now();
  const result = await runProcess(claudePath, args, { ...options, env, input: prompt });
  const durationMs = Date.now() - startedAt;
  const stderr = redactDiagnosticText(result.stderr, env);
  const stdout = redactDiagnosticText(result.stdout, env);
  if (result.code !== 0) {
    throw new ClaudeProcessError(`Claude review failed with exit code ${result.code}`, {
      code: result.code,
      signal: result.signal,
      stderr,
      stdout,
      durationMs,
    });
  }
  let review;
  try {
    review = parseClaudeJsonOutput(result.stdout);
  } catch (error) {
    throw new ClaudeProcessError(`Claude review did not return a valid structured report: ${error.message}`, {
      code: result.code,
      signal: result.signal,
      stderr,
      stdout,
      durationMs,
      cause: error,
    });
  }
  return {
    review,
    diagnostics: { durationMs, stderr, model: reportedModel(result.stdout) },
  };
}
