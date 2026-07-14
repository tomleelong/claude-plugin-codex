import assert from "node:assert/strict";
import test from "node:test";

import {
  ReviewValidationError,
  dedupeFindings,
  normalizeReview,
  redactDiagnosticText,
  renderReviewMarkdown,
  validateReviewContract,
} from "../plugins/claude-review/scripts/lib/render.mjs";

function finding(overrides = {}) {
  return {
    severity: "medium",
    title: "Unchecked result",
    body: "The failed result is used.",
    file: "src/main.js",
    line_start: 10,
    line_end: 11,
    confidence: 0.9,
    recommendation: "Handle the failure before using the value.",
    ...overrides,
  };
}

function review(findings = []) {
  return {
    verdict: findings.length ? "needs-attention" : "approve",
    summary: findings.length ? "One issue needs attention." : "No issues found.",
    findings,
    next_steps: findings.length ? ["Add a regression test."] : [],
  };
}

test("strict validation rejects unknown properties and invalid locations", () => {
  const valid = review();
  assert.equal(validateReviewContract(valid), valid);
  assert.throws(() => validateReviewContract({ ...review(), extra: true }), ReviewValidationError);
  assert.throws(() => validateReviewContract(review([finding({ line_end: 9 })])), /line_start/);
  assert.throws(() => validateReviewContract(review([finding({ confidence: 2 })])), /0 to 1/);
  assert.throws(
    () => validateReviewContract({ ...review([finding()]), verdict: "approve" }),
    /cannot approve.*contains findings/,
  );
});

test("normalization marks files and line ranges outside the diff", () => {
  const normalized = normalizeReview(review([
    finding(),
    finding({ title: "Unchanged line", line_start: 2, line_end: 2 }),
    finding({ title: "Other file", file: "src/other.js" }),
  ]), {
    files: ["src/main.js"],
    changedLines: { "src/main.js": [[10, 15]] },
  });
  const byTitle = Object.fromEntries(normalized.findings.map((item) => [item.title, item]));
  assert.equal(byTitle["Unchecked result"].off_diff, false);
  assert.equal(byTitle["Unchanged line"].off_diff_reason, "line range does not overlap a changed line");
  assert.equal(byTitle["Other file"].off_diff_reason, "file is outside the review target");
});

test("overlapping duplicate findings are merged deterministically", () => {
  const deduped = dedupeFindings([
    finding({ severity: "low", line_start: 11, line_end: 13, confidence: 0.7 }),
    finding({ severity: "high", line_start: 10, line_end: 12, confidence: 0.95 }),
    finding({ title: "Different defect", line_start: 10, line_end: 12 }),
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].severity, "high");
  assert.equal(deduped[0].line_end, 13);
  assert.equal(deduped[0].confidence, 0.95);
});

test("renderer orders severity, separates off-diff findings, and reports no mutation", () => {
  const markdown = renderReviewMarkdown(review([
    finding({ severity: "low", title: "Later" }),
    finding({ severity: "critical", title: "First", line_start: 20, line_end: 20 }),
  ]), {
    target: { files: ["src/main.js"], changedLines: { "src/main.js": [10] } },
    diagnostics: { target: "working-tree", model: "sonnet", durationMs: 1250, diffOmitted: true },
    env: {},
  });
  assert.ok(markdown.indexOf("[LOW] Later") < markdown.indexOf("[CRITICAL] First"));
  assert.match(markdown, /## Off-diff observations/);
  assert.match(markdown, /duration 1\.3s/);
  assert.match(markdown, /diff content omitted/);
  assert.match(markdown, /No files were changed by this review\./);
});

test("renderer uses stable severity order for on-diff findings", () => {
  const markdown = renderReviewMarkdown(review([
    finding({ severity: "low", title: "Low" }),
    finding({ severity: "critical", title: "Critical" }),
    finding({ severity: "high", title: "High" }),
  ]), { target: { files: ["src/main.js"] }, env: {} });
  assert.ok(markdown.indexOf("[CRITICAL]") < markdown.indexOf("[HIGH]"));
  assert.ok(markdown.indexOf("[HIGH]") < markdown.indexOf("[LOW]"));
});

test("diagnostic redaction removes environment and common token values", () => {
  const redacted = redactDiagnosticText(
    "path=/private/work token=abc.def Bearer xyz-123",
    { WORKSPACE: "/private/work" },
  );
  assert.ok(!redacted.includes("/private/work"));
  assert.ok(!redacted.includes("abc.def"));
  assert.ok(!redacted.includes("xyz-123"));
  assert.match(redacted, /\[REDACTED\]/);
});
