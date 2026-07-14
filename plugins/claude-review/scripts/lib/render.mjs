const REVIEW_KEYS = ["verdict", "summary", "findings", "next_steps"];
const FINDING_KEYS = [
  "severity",
  "title",
  "body",
  "file",
  "line_start",
  "line_end",
  "confidence",
  "recommendation",
];

const SEVERITIES = new Map([
  ["critical", 0],
  ["high", 1],
  ["medium", 2],
  ["low", 3],
]);

export class ReviewValidationError extends Error {
  constructor(message, path = "$") {
    super(`${path}: ${message}`);
    this.name = "ReviewValidationError";
    this.path = path;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(value, expected, path) {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length || keys.some((key, index) => key !== wanted[index])) {
    throw new ReviewValidationError(`expected exactly: ${wanted.join(", ")}`, path);
  }
}

function assertNonemptyString(value, path) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReviewValidationError("expected a non-empty string", path);
  }
}

/** Strictly validate the public review contract without mutating it. */
export function validateReviewContract(review) {
  if (!isObject(review)) throw new ReviewValidationError("expected an object");
  assertExactKeys(review, REVIEW_KEYS, "$");

  if (review.verdict !== "approve" && review.verdict !== "needs-attention") {
    throw new ReviewValidationError('expected "approve" or "needs-attention"', "$.verdict");
  }
  assertNonemptyString(review.summary, "$.summary");
  if (!Array.isArray(review.findings)) {
    throw new ReviewValidationError("expected an array", "$.findings");
  }
  review.findings.forEach((finding, index) => {
    const path = `$.findings[${index}]`;
    if (!isObject(finding)) throw new ReviewValidationError("expected an object", path);
    assertExactKeys(finding, FINDING_KEYS, path);
    if (!SEVERITIES.has(finding.severity)) {
      throw new ReviewValidationError("expected critical, high, medium, or low", `${path}.severity`);
    }
    for (const key of ["title", "body", "file", "recommendation"]) {
      assertNonemptyString(finding[key], `${path}.${key}`);
    }
    for (const key of ["line_start", "line_end"]) {
      if (!Number.isInteger(finding[key]) || finding[key] < 1) {
        throw new ReviewValidationError("expected an integer >= 1", `${path}.${key}`);
      }
    }
    if (finding.line_end < finding.line_start) {
      throw new ReviewValidationError("must be >= line_start", `${path}.line_end`);
    }
    if (typeof finding.confidence !== "number" || !Number.isFinite(finding.confidence)
      || finding.confidence < 0 || finding.confidence > 1) {
      throw new ReviewValidationError("expected a number from 0 to 1", `${path}.confidence`);
    }
  });
  if (review.verdict === "approve" && review.findings.length > 0) {
    throw new ReviewValidationError('cannot approve a review that contains findings', "$.verdict");
  }
  if (!Array.isArray(review.next_steps)) {
    throw new ReviewValidationError("expected an array", "$.next_steps");
  }
  review.next_steps.forEach((step, index) => assertNonemptyString(step, `$.next_steps[${index}]`));
  return review;
}

function normalizedPath(file) {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function targetFileSet(target) {
  const files = target?.files ?? target?.changedFiles ?? target?.targetFiles ?? target;
  if (files instanceof Set) return new Set([...files].map(normalizedPath));
  if (Array.isArray(files)) {
    return new Set(files.map((item) => normalizedPath(typeof item === "string" ? item : item.path)));
  }
  return null;
}

function linesForFile(changedLines, file) {
  if (!changedLines) return null;
  if (changedLines instanceof Map) return changedLines.get(file) ?? changedLines.get(normalizedPath(file));
  return changedLines[file] ?? changedLines[normalizedPath(file)] ?? null;
}

function containsChangedLine(spec, start, end) {
  if (spec == null) return null;
  const values = spec instanceof Set ? [...spec] : Array.isArray(spec) ? spec : [spec];
  for (const value of values) {
    if (Number.isInteger(value) && value >= start && value <= end) return true;
    if (Array.isArray(value) && value.length >= 2 && value[1] >= start && value[0] <= end) return true;
    if (isObject(value)) {
      const rangeStart = value.start ?? value.line_start ?? value.line;
      const rangeEnd = value.end ?? value.line_end ?? rangeStart;
      if (Number.isInteger(rangeStart) && Number.isInteger(rangeEnd)
        && rangeEnd >= start && rangeStart <= end) return true;
    }
  }
  return false;
}

function semanticKey(finding) {
  return `${normalizedPath(finding.file)}\0${finding.title.trim().toLowerCase()}`;
}

function overlaps(left, right) {
  return left.line_start <= right.line_end && right.line_start <= left.line_end;
}

export function sortFindings(findings) {
  return [...findings].sort((left, right) =>
    SEVERITIES.get(left.severity) - SEVERITIES.get(right.severity)
    || normalizedPath(left.file).localeCompare(normalizedPath(right.file))
    || left.line_start - right.line_start
    || left.line_end - right.line_end
    || left.title.localeCompare(right.title));
}

/** Remove same-title findings whose cited ranges overlap, retaining the strongest/most confident. */
export function dedupeFindings(findings) {
  const deduped = [];
  for (const finding of sortFindings(findings)) {
    const duplicate = deduped.find((candidate) =>
      semanticKey(candidate) === semanticKey(finding) && overlaps(candidate, finding));
    if (!duplicate) {
      deduped.push({ ...finding });
    } else {
      duplicate.line_start = Math.min(duplicate.line_start, finding.line_start);
      duplicate.line_end = Math.max(duplicate.line_end, finding.line_end);
      if (finding.confidence > duplicate.confidence) duplicate.confidence = finding.confidence;
    }
  }
  return deduped;
}

/** Validate locations against the bounded target and annotate, rather than discard, off-diff findings. */
export function normalizeReview(review, target = {}) {
  validateReviewContract(review);
  const files = targetFileSet(target);
  const changedLines = target?.changedLines;
  const findings = dedupeFindings(review.findings).map((finding) => {
    const file = normalizedPath(finding.file);
    let off_diff = false;
    let off_diff_reason = null;
    if (files && !files.has(file)) {
      off_diff = true;
      off_diff_reason = "file is outside the review target";
    } else {
      const plausible = containsChangedLine(linesForFile(changedLines, file), finding.line_start, finding.line_end);
      if (plausible === false) {
        off_diff = true;
        off_diff_reason = "line range does not overlap a changed line";
      }
    }
    return { ...finding, file, off_diff, off_diff_reason };
  });
  return { ...review, findings };
}

function replacementValues(env) {
  return Object.values(env ?? {})
    .filter((value) => typeof value === "string" && value.length >= 4)
    .sort((left, right) => right.length - left.length);
}

/** Redact environment values and common credential forms before diagnostics are displayed. */
export function redactDiagnosticText(value, env = process.env) {
  let text = String(value ?? "");
  for (const secret of replacementValues(env)) text = text.replaceAll(secret, "[REDACTED]");
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]");
}

function code(value) {
  return `\`${String(value).replaceAll("`", "\\`")}\``;
}

function renderFinding(finding) {
  const location = finding.line_start === finding.line_end
    ? `${finding.file}:${finding.line_start}`
    : `${finding.file}:${finding.line_start}-${finding.line_end}`;
  return [
    `### [${finding.severity.toUpperCase()}] ${finding.title}`,
    "",
    `${code(location)} · confidence ${Math.round(finding.confidence * 100)}%`,
    "",
    finding.body,
    "",
    `Recommendation: ${finding.recommendation}`,
  ].join("\n");
}

export function renderReviewMarkdown(review, options = {}) {
  const normalized = normalizeReview(review, options.target ?? {});
  const diagnostics = options.diagnostics ?? {};
  const lines = [
    "# Claude Review",
    "",
    `**Verdict:** ${normalized.verdict}`,
    "",
    normalized.summary,
  ];
  const metadata = [];
  if (diagnostics.target) metadata.push(`target ${code(redactDiagnosticText(diagnostics.target, options.env))}`);
  if (diagnostics.model) metadata.push(`model ${code(redactDiagnosticText(diagnostics.model, options.env))}`);
  if (Number.isFinite(diagnostics.durationMs)) metadata.push(`duration ${(diagnostics.durationMs / 1000).toFixed(1)}s`);
  if (diagnostics.diffOmitted === true) metadata.push("diff content omitted");
  if (metadata.length) lines.push("", `Diagnostics: ${metadata.join(" · ")}`);

  const onDiff = normalized.findings.filter((finding) => !finding.off_diff);
  const offDiff = normalized.findings.filter((finding) => finding.off_diff);
  lines.push("", "## Findings", "");
  if (onDiff.length === 0) lines.push("No actionable on-diff findings.");
  else lines.push(onDiff.map(renderFinding).join("\n\n"));
  if (offDiff.length) {
    lines.push("", "## Off-diff observations", "",
      "These observations are not presented as inline defects because their locations could not be validated against the target.", "");
    for (const finding of offDiff) {
      lines.push(renderFinding(finding), "", `Location note: ${finding.off_diff_reason}.`, "");
    }
    if (lines.at(-1) === "") lines.pop();
  }
  if (normalized.next_steps.length) {
    lines.push("", "## Next steps", "", ...normalized.next_steps.map((step) => `- ${step}`));
  }
  lines.push("", "> No files were changed by this review.");
  return lines.join("\n");
}

export const renderReview = renderReviewMarkdown;
