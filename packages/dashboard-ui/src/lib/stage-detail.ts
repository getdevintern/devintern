/**
 * Stage-detail parsing for the run-detail timeline.
 *
 * Stage `detail` is a JSON-stringified blob produced by `@getdevintern/code`
 * (see `lib/run-recorder.ts` -> `recordRunStage`). Each pipeline stage has a
 * known shape; this module turns a raw detail string into a friendly view
 * model — a markdown prose section (if any) plus a list of structured fields
 * — so the dashboard can render scannable label/value pairs instead of a
 * raw JSON blob. The original text is always preserved as `raw` so the UI
 * can offer a "show raw" toggle.
 *
 * Designed to be pure (no React) so it is unit-testable.
 */

import { shortSha } from "@/lib/sha";

export type RunStage =
  | "feasibility"
  | "plan_approval"
  | "implementation"
  | "verify"
  | "auto_review"
  | "change_request"
  | "delivery"
  | "outcome"
  | "defect_report";

/** A single structured field, rendered as label + value by the UI. */
export interface DetailField {
  label: string;
  value: FieldValue;
}

/** Tagged union of renderable field values. */
export type FieldValue =
  | { kind: "text"; text: string }
  | { kind: "markdown"; text: string }
  | { kind: "bool"; value: boolean; yes?: string; no?: string }
  | { kind: "duration"; ms: number }
  | { kind: "score"; value: number; max?: number }
  | { kind: "count"; n: number; noun?: string }
  | { kind: "list"; items: FieldValue[] }
  | { kind: "fields"; fields: DetailField[] }
  | { kind: "issues"; items: Issue[] }
  | { kind: "reviewItems"; items: ReviewItem[] };

export interface Issue {
  category: string;
  description: string;
  severity: string;
}

/** One item from a self-review (auto_review) feedback round. */
export interface ReviewItem {
  priority: string;
  category: string;
  file?: string;
  line?: string;
  issue: string;
  suggestion?: string;
}

export interface ParsedStageDetail {
  /** Markdown prose to render formatted (e.g. agent report). */
  markdown?: string;
  /** Structured fields, each rendered as label + value. */
  fields?: DetailField[];
  /** Raw original (pretty JSON or original text) for the "raw" toggle. */
  raw?: string;
  /** Non-JSON text to show in a `<pre>` as-is (no friendly view). */
  fallback?: string;
}

/**
 * Commit a verification, self-review, or delivery stage examined, when the
 * record has one.
 *
 * Older stage records predate SHA capture and return `undefined`, so they keep
 * rendering exactly as before. Auto-review details also carry per-round SHAs;
 * the last round is the code that review left behind.
 *
 * @param stage - Pipeline stage name
 * @param detail - Raw stage `detail` value
 */
export function stageCommitSha(stage: RunStage, detail: string | undefined): string | undefined {
  if (!detail || (stage !== "verify" && stage !== "auto_review" && stage !== "delivery")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return undefined;
  }
  return isObject(parsed) ? commitShaFromObject(parsed) : undefined;
}

/** Final SHA recorded on a stage detail object (directly or on its last round). */
function commitShaFromObject(obj: Record<string, unknown>): string | undefined {
  const direct = optionalString(obj.commitSha);
  if (direct) return direct;
  if (Array.isArray(obj.rounds)) {
    for (let i = obj.rounds.length - 1; i >= 0; i--) {
      const round = obj.rounds[i];
      if (isObject(round)) {
        const sha = optionalString(round.commitSha);
        if (sha) return sha;
      }
    }
  }
  return undefined;
}

/**
 * Parse a stage's raw detail string into a friendly view model.
 *
 * @param stage - Pipeline stage name (drives known-shape handling)
 * @param detail - Raw `detail` column value (JSON string or plain text)
 */
export function parseStageDetail(stage: RunStage, detail: string): ParsedStageDetail {
  if (detail.trim() === "") {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    // Not JSON — show as-is in a <pre>. Keep the original as raw too.
    return { fallback: detail, raw: detail };
  }

  // Primitives (string/number/boolean) — treat a bare string as markdown if it
  // looks markdown-ish, otherwise as text.
  if (typeof parsed === "string") {
    return looksLikeMarkdown(parsed)
      ? { markdown: parsed, raw: detail }
      : { fallback: parsed, raw: detail };
  }
  if (typeof parsed === "number" || typeof parsed === "boolean") {
    return { fallback: String(parsed), raw: detail };
  }
  if (parsed === null || !isObject(parsed)) {
    return { fallback: detail, raw: detail };
  }

  const raw = JSON.stringify(parsed, null, 2);
  const known = parseKnownShape(stage, parsed as Record<string, unknown>);
  if (known) {
    return { ...known, raw };
  }

  // Unknown object shape — render generically as fields.
  return { fields: genericFields(parsed as Record<string, unknown>), raw };
}

// ---------------------------------------------------------------------------
// Known stage shapes
// ---------------------------------------------------------------------------

function parseKnownShape(
  stage: RunStage,
  obj: Record<string, unknown>,
): { markdown?: string; fields?: DetailField[] } | null {
  switch (stage) {
    case "feasibility":
      return parseFeasibility(obj);
    case "plan_approval":
      return typeof obj.plan === "string" ? { markdown: obj.plan } : null;
    case "implementation":
      return parseImplementation(obj);
    case "verify":
      return parseVerify(obj);
    case "auto_review":
      return parseAutoReview(obj);
    case "change_request":
      return parseChangeRequest(obj);
    case "defect_report":
      return parseDefectReport(obj);
    case "delivery":
      return parseDelivery(obj);
    default:
      return null;
  }
}

interface ClarityAssessment {
  isImplementable?: unknown;
  clarityScore?: unknown;
  summary?: unknown;
  issues?: unknown;
  recommendations?: unknown;
}

/**
 * Size and traits the feasibility check predicted. `@getdevintern/code` drops
 * invalid values before storing them, so trait ids are shown as recorded.
 */
function predictionFields(obj: Record<string, unknown>): DetailField[] {
  const fields: DetailField[] = [];
  const size = optionalString(obj.size);
  if (size) {
    const confidence = optionalString(obj.sizeConfidence);
    fields.push({
      label: "Predicted size",
      value: { kind: "text", text: confidence ? `${size} (${confidence} confidence)` : size },
    });
    const reason = optionalString(obj.sizeReason);
    if (reason) fields.push({ label: "Size reason", value: { kind: "text", text: reason } });
  }
  if (Array.isArray(obj.traits)) {
    const traits = obj.traits.filter((id): id is string => typeof id === "string");
    fields.push({ label: "Traits", value: { kind: "text", text: traits.join(", ") || "none" } });
  }
  return fields;
}

type KnownShape = { markdown?: string; fields?: DetailField[] };

/** Return null when a key-presence match produced nothing useful. */
function knownShapeResult(markdown: string | undefined, fields: DetailField[]): KnownShape | null {
  if (!markdown && fields.length === 0) {
    return null;
  }
  return {
    markdown,
    fields: fields.length > 0 ? fields : undefined,
  };
}

function parseFeasibility(obj: Record<string, unknown>): KnownShape | null {
  const a = obj as ClarityAssessment;
  if (
    typeof a.isImplementable !== "boolean" &&
    typeof a.clarityScore !== "number" &&
    typeof a.summary !== "string"
  ) {
    return null;
  }

  const fields: DetailField[] = [];
  if (typeof a.isImplementable === "boolean") {
    fields.push({
      label: "Implementable",
      value: { kind: "bool", value: a.isImplementable, yes: "yes", no: "no" },
    });
  }
  if (typeof a.clarityScore === "number") {
    fields.push({
      label: "Clarity score",
      value: { kind: "score", value: a.clarityScore, max: 10 },
    });
  }
  fields.push(...predictionFields(obj));
  if (Array.isArray(a.issues) && a.issues.length > 0) {
    const issues: Issue[] = a.issues.filter(isObject).map((item) => ({
      category: String((item as { category?: unknown }).category ?? "—"),
      description: String((item as { description?: unknown }).description ?? ""),
      severity: String((item as { severity?: unknown }).severity ?? "minor"),
    }));
    if (issues.length > 0) {
      fields.push({ label: "Issues", value: { kind: "issues", items: issues } });
    }
  }
  if (Array.isArray(a.recommendations) && a.recommendations.length > 0) {
    const items = a.recommendations
      .filter((r): r is string => typeof r === "string")
      .map((text) => ({ kind: "text", text }) as FieldValue);
    if (items.length > 0) {
      fields.push({ label: "Recommendations", value: { kind: "list", items } });
    }
  }

  const markdown = typeof a.summary === "string" && a.summary.trim() !== "" ? a.summary : undefined;
  return knownShapeResult(markdown, fields);
}

function parseImplementation(obj: Record<string, unknown>): KnownShape | null {
  if (!("harness" in obj) && !("durationMs" in obj) && !("report" in obj)) {
    return null;
  }
  const fields: DetailField[] = [];
  if (typeof obj.harness === "string") {
    fields.push({ label: "Harness", value: { kind: "text", text: obj.harness } });
  }
  if (typeof obj.durationMs === "number") {
    fields.push({ label: "Duration", value: { kind: "duration", ms: obj.durationMs } });
  }
  const markdown = typeof obj.report === "string" ? obj.report : undefined;
  return knownShapeResult(markdown, fields);
}

const AUTO_REVIEW_STOP_REASONS: Record<string, string> = {
  approved: "approved",
  no_blocking: "nothing blocking",
  cap: "review limit reached",
  non_convergent: "stopped early, not converging",
  branch_mismatch: "left the PR branch",
  error: "loop errored",
};

const NON_CONVERGENCE_SIGNALS: Record<string, string> = {
  flat_blocking_count: "blocking count stopped decreasing",
  repeated_findings: "mostly repeated findings",
};

/**
 * Auto-review detail from `@getdevintern/code` (`AutoReviewLoopResult` subset):
 * `{ iterations, success, stopReason, nonConvergence?, finalFeedback: ReviewFeedback }`.
 * A loop that errored records only `{ stopReason: "error" }`.
 * `finalFeedback` may historically be a markdown string; prefer the object shape.
 */
function parseAutoReview(obj: Record<string, unknown>): KnownShape | null {
  if (
    !("iterations" in obj) &&
    !("success" in obj) &&
    !("finalFeedback" in obj) &&
    !("stopReason" in obj) &&
    !("commitSha" in obj) &&
    !("rounds" in obj)
  ) {
    return null;
  }
  const fields: DetailField[] = [];
  if (typeof obj.iterations === "number") {
    fields.push({
      label: "Iterations",
      value: { kind: "count", n: obj.iterations, noun: "iteration" },
    });
  }
  if (typeof obj.success === "boolean") {
    fields.push({
      label: "Outcome",
      value: { kind: "bool", value: obj.success, yes: "approved", no: "incomplete" },
    });
  }
  if (typeof obj.stopReason === "string") {
    const label = AUTO_REVIEW_STOP_REASONS[obj.stopReason] ?? obj.stopReason;
    const signal =
      typeof obj.nonConvergence === "string"
        ? (NON_CONVERGENCE_SIGNALS[obj.nonConvergence] ?? obj.nonConvergence)
        : undefined;
    fields.push({
      label: "Stop reason",
      value: { kind: "text", text: signal ? `${label} (${signal})` : label },
    });
  }
  const commitSha = commitShaFromObject(obj);
  if (commitSha) {
    fields.push({ label: "Reviewed commit", value: { kind: "text", text: shortSha(commitSha) } });
  }

  let markdown: string | undefined;
  const ff = obj.finalFeedback;
  if (typeof ff === "string") {
    markdown = ff;
  } else if (isObject(ff)) {
    const summary = (ff as { summary?: unknown }).summary;
    if (typeof summary === "string" && summary.trim() !== "") {
      markdown = summary;
    }
    const items = (ff as { items?: unknown }).items;
    // Records with per-round detail show the final findings on the last round.
    if (Array.isArray(items) && !hasRoundDetail(obj)) {
      const reviewItems = toReviewItems(items);
      if (reviewItems.length > 0) {
        fields.push({ label: "Feedback", value: { kind: "reviewItems", items: reviewItems } });
      }
    }
  }

  return knownShapeResult(markdown, fields);
}

/** Whether an auto-review detail records each round's findings (newer records). */
export function hasRoundDetail(obj: Record<string, unknown>): boolean {
  return (
    Array.isArray(obj.rounds) &&
    obj.rounds.some((round) => isObject(round) && typeof round.total === "number")
  );
}

/**
 * Verification detail from `@getdevintern/code` (`verifyImplementation`):
 * `{ approved, summary, blocking, total, items }`, or `{ error, attempts }`
 * when the agent produced no parseable verdict.
 */
function parseVerify(obj: Record<string, unknown>): KnownShape | null {
  if (!("approved" in obj) && !("summary" in obj) && !("error" in obj) && !("commitSha" in obj)) {
    return null;
  }
  const fields: DetailField[] = [];
  if (typeof obj.error === "string") {
    fields.push({ label: "Error", value: { kind: "text", text: obj.error } });
  }
  if (typeof obj.approved === "boolean") {
    fields.push({
      label: "Approved",
      value: { kind: "bool", value: obj.approved, yes: "yes", no: "no" },
    });
  }
  if (typeof obj.blocking === "number") {
    fields.push({
      label: "Blocking findings",
      value: { kind: "count", n: obj.blocking, noun: "finding" },
    });
  }
  if (typeof obj.total === "number") {
    fields.push({
      label: "All findings",
      value: { kind: "count", n: obj.total, noun: "finding" },
    });
  }
  const commitSha = commitShaFromObject(obj);
  if (commitSha) {
    fields.push({ label: "Reviewed commit", value: { kind: "text", text: shortSha(commitSha) } });
  }
  const items = obj.items;
  if (Array.isArray(items)) {
    const reviewItems = toReviewItems(items);
    if (reviewItems.length > 0) {
      fields.push({ label: "Findings", value: { kind: "reviewItems", items: reviewItems } });
    }
  }
  const markdown =
    typeof obj.summary === "string" && obj.summary.trim() !== "" ? obj.summary : undefined;
  return knownShapeResult(markdown, fields);
}

/** Map raw review/verification findings to the shared render model. */
export function toReviewItems(items: unknown[]): ReviewItem[] {
  return items.filter(isObject).map((item) => ({
    priority: String((item as { priority?: unknown }).priority ?? "info"),
    category: String((item as { category?: unknown }).category ?? "—"),
    file: optionalString((item as { file?: unknown }).file),
    line: optionalString((item as { line?: unknown }).line),
    issue: String((item as { issue?: unknown }).issue ?? ""),
    suggestion: optionalString((item as { suggestion?: unknown }).suggestion),
  }));
}

/**
 * Delivery detail from `@getdevintern/code` (`run-delivery-head.ts`):
 * `{ commitSha, commitsAfterVerify? }` — the commit the run pushed and how far
 * it moved past the commit verification approved.
 */
function parseDelivery(obj: Record<string, unknown>): KnownShape | null {
  const commitSha = commitShaFromObject(obj);
  if (!commitSha) return null;
  const fields: DetailField[] = [
    { label: "Delivered commit", value: { kind: "text", text: shortSha(commitSha) } },
  ];
  if (typeof obj.commitsAfterVerify === "number") {
    fields.push({
      label: "Commits after verification",
      value: { kind: "count", n: obj.commitsAfterVerify, noun: "commit" },
    });
  }
  return knownShapeResult(undefined, fields);
}

function parseChangeRequest(obj: Record<string, unknown>): KnownShape | null {
  if (!("reviewer" in obj) && !("reviewComments" in obj) && !("conversationComments" in obj)) {
    return null;
  }
  const fields: DetailField[] = [];
  if (typeof obj.reviewer === "string") {
    fields.push({ label: "Reviewer", value: { kind: "text", text: obj.reviewer } });
  }
  if (typeof obj.reviewComments === "number") {
    fields.push({
      label: "Review comments",
      value: { kind: "count", n: obj.reviewComments, noun: "comment" },
    });
  }
  if (typeof obj.conversationComments === "number") {
    fields.push({
      label: "Conversation comments",
      value: { kind: "count", n: obj.conversationComments, noun: "comment" },
    });
  }
  return knownShapeResult(undefined, fields);
}

/** Automatic DevIntern defect report: whether one was sent, and a link to it. */
function parseDefectReport(obj: Record<string, unknown>): KnownShape | null {
  if (typeof obj.reported !== "boolean") {
    return null;
  }
  const fields: DetailField[] = [
    {
      label: "Reported",
      value: {
        kind: "bool",
        value: obj.reported,
        yes: obj.duplicate === true ? "Already reported" : "Yes",
        no: "No",
      },
    },
  ];
  if (typeof obj.url === "string" && obj.url.startsWith("https://")) {
    fields.push({ label: "Issue", value: { kind: "markdown", text: `[${obj.url}](${obj.url})` } });
  } else if (typeof obj.reportId === "string") {
    fields.push({ label: "Report id", value: { kind: "text", text: obj.reportId } });
  }
  if (typeof obj.verdict === "string") {
    fields.push({ label: "Verdict", value: { kind: "text", text: obj.verdict } });
  }
  if (typeof obj.rationale === "string") {
    fields.push({ label: "Reason", value: { kind: "text", text: obj.rationale } });
  }
  if (typeof obj.error === "string") {
    fields.push({ label: "Error", value: { kind: "text", text: obj.error } });
  }
  if (typeof obj.savedPath === "string") {
    fields.push({
      label: "Retry",
      value: { kind: "text", text: `devintern report --from ${obj.savedPath}` },
    });
  }
  return knownShapeResult(undefined, fields);
}

// ---------------------------------------------------------------------------
// Generic fallback for unknown object shapes
// ---------------------------------------------------------------------------

function genericFields(obj: Record<string, unknown>): DetailField[] {
  const fields: DetailField[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    fields.push({ label: prettifyLabel(key), value: genericValue(value) });
  }
  return fields;
}

function genericValue(value: unknown): FieldValue {
  if (typeof value === "string") {
    return looksLikeMarkdown(value)
      ? { kind: "markdown", text: value }
      : { kind: "text", text: value };
  }
  if (typeof value === "number") {
    return { kind: "text", text: String(value) };
  }
  if (typeof value === "boolean") {
    return { kind: "bool", value };
  }
  if (Array.isArray(value)) {
    const items = value.map(genericValue);
    return { kind: "list", items };
  }
  if (isObject(value)) {
    return { kind: "fields", fields: genericFields(value as Record<string, unknown>) };
  }
  return { kind: "text", text: String(value) };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stringify only if the value is a non-empty string; otherwise return undefined. */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Heuristic: does this string look like markdown (vs. plain prose)? */
function looksLikeMarkdown(text: string): boolean {
  return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|>\s|\*\*|`|\[.+\]\(.+\))/m.test(text);
}

/** `clarityScore` -> `Clarity score`. */
function prettifyLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}
