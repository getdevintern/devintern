/**
 * Detect Claude/agent usage- or rate-limit exhaustion from CLI stdout/stderr.
 *
 * Unlike a generic failure, a usage limit must NOT be retried immediately —
 * the agent can't make progress until the limit window resets. Claude Code
 * prints messages like (verified against the CLI binary):
 *
 *   You've hit your session limit · resets 7:20pm (Asia/Ho_Chi_Minh)
 *   You've hit your fast limit · resets in 2h 15m
 *   You've hit your monthly spend limit.
 *   Claude usage limit reached
 *
 * so we also try to extract a human-readable reset hint for callers that want
 * to schedule a delayed retry. Note: a "monthly spend limit" / credit message
 * is reported as limited but generally carries no timer-based reset.
 *
 * Other harnesses surface the underlying model-provider error. opencode (via
 * the Vercel AI SDK) prints things like:
 *
 *   AI_RetryError: Failed after 4 attempts. Last error: Too Many Requests
 *   Too Many Requests: {"error":{"code":"1302","message":"Rate limit reached for req..."}}
 *   rate_limit_error / quota exceeded
 *   Free usage exceeded, subscribe to Go
 *   OpenCode Go usage limit reached (monthly, resets in 6d 23h). To keep going
 *     now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/...
 *   5 hour usage limit reached. It will reset in 5 hours 23 minutes. To continue
 *     using this model now, enable usage from your available balance
 *
 * which the subscription and provider-rate-limit patterns below cover.
 * Ref (opencode API rate-limit reporting):
 *   https://github.com/sst/opencode/issues/2398  (AI_RetryError: ... Too Many Requests)
 *   https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/session/retry.ts
 *
 * OpenCode may keep `run` alive after a provider error and only expose the
 * diagnostic through its logs. On v1 that is a `--print-logs --log-level ERROR`
 * line with an `error.error="AI_APICallError: ..."` field; on v2 the structured
 * log line carries the message under `message`/`cause`, and `--format json`
 * emits a `{"type":"error","error":{"message":...}}` envelope on stdout. A match
 * alone is not a reason to stop a child: callers classify the exited process
 * with `classifyUsageLimitAtExit` and watch hanging CLIs with
 * `createUsageLimitIdleWatch` (see `usage-limit-at-exit.ts`).
 */

import type { OutputLine } from "./output-lines.js";
import { isSourceOrDiffLine, outputLines } from "./output-lines.js";

const USAGE_LIMIT_PATTERNS = [
  // Keep subscription messages anchored to the whole line. Codex writes its
  // tool transcript to stderr, so a substring match also sees source such as
  // `super("Agent usage limit reached")` as though it were a CLI diagnostic.
  /^(?:error:\s*)?you(?:'|’)ve hit your (?:session|usage|account|weekly|monthly|fast|opus|sonnet|fable 5|usage credit|5[- ]?hour) (?:spend )?limit(?:\s*(?:[.·—-]\s*)?(?:resets?|try again|available again|retry[- ]after)\b[^\n]*)?[.!]?$/i,
  /^(?:error:\s*)?you(?: have|(?:'|’)ve) reached your (?:usage|session|account|weekly|monthly|fast|opus|sonnet|fable 5|usage credit) (?:spend )?limit(?:\s*(?:[.·—-]\s*)?(?:resets?|try again|available again|retry[- ]after)\b[^\n]*)?[.!]?$/i,
  /^(?:(?:AI_(?:APICall|Retry)Error|error):\s*)?(?:(?:\d+[- ]hour\s+)?(?:usage|session|account|fast|opus|sonnet|fable 5|usage credit) limit reached|claude (?:ai )?usage limit(?: reached)?)(?:\s*(?:[.·—-]\s*)?(?:resets?|try again|available again|retry[- ]after)\b[^\n]*)?[.!]?$/i,
  // Claude Code 2.1.218 exports these as USAGE_LIMIT_ERROR_PREFIXES.
  /^(?:error:\s*)?(?:you(?:'|’)re out of (?:usage credits|extra usage)|your org is out of usage\s*·\s*(?:add funds to continue|contact your admin)|your seat type doesn(?:'|’)t include usage credits|your usage allocation has been disabled by your admin|your group(?:'|’)s usage limit is set to \$0)(?:\s*(?:[.·—-]\s*)?(?:resets?|try again|available again|retry[- ]after)\b[^\n]*)?[.!]?$/i,
  // Codex UsageLimitReachedError Display (openai/codex protocol/src/error.rs).
  // Plan promo copy and the reset suffix (`try again at 4:27 PM` vs `later`)
  // vary; keep the distinctive prefix and allow the rest of the line. Codex
  // writes its complete tool transcript to stderr, often with an `ERROR:` prefix.
  /^(?:error:\s*)?you(?:'|’)ve hit your usage limit(?:\s+for [^.]+)?\.(?:\s+[^\n]*)?$/i,
  /^your workspace is out of credits\.\s+(?:add credits to continue|ask your workspace owner to (?:add credits|refill in order to continue))[.]?$/i,
  /^you hit your spend cap set (?:in your workspace|by the owner of your workspace)\.\s+(?:increase your spend cap to continue|ask (?:your workspace owner|an owner) to increase (?:your |the )?spend cap(?: to continue)?)[.]?$/i,
  /^quota exceeded\.\s+check your plan and billing details[.]?$/i,
  /^to use codex with your chatgpt plan, upgrade to plus\b[^\n]*$/i,
  // OpenCode Go (anomalyco/opencode session/retry.ts): FreeUsageLimitError and
  // GoUsageLimitError are rewritten into these headless retry messages.
  /^(?:error:\s*)?free usage exceeded(?:,\s*subscribe to go)?[.]?$/i,
  // OpenCode also emits this shorter Go quota error in its stderr and in the
  // cause of a structured "Failed to drain Session" log. Newer builds append the
  // window and an upsell, e.g. `OpenCode Go usage limit reached (monthly,
  // resets in 6d 23h). To keep going now, turn on Extra Usage ...`.
  /^(?:(?:AI\.)?error:\s*)?(?:opencode\s+)?go usage limit (?:exceeded|reached)(?:[.!]|\s*\([^)\n]*\)[.!]?)?(?:\s+to keep going now\b[^\n]*)?(?:\n|$)/i,
  /^(?:(?:AI_(?:APICall|Retry)Error|error):\s*)?(?:(?:\d+[-\s]?hour|weekly|daily|monthly)\s+)?usage limit reached\.(?:\s+it will reset in [^\n.]+(?:\.|$))?(?:\s+to continue using this model now, enable usage from your available balance\b[^\n]*)?$/i,
  /^subscription quota exceeded\.\s+you can continue using free models[.]?$/i,
  // Grok Build translates account/team exhaustion to these headless messages.
  /^you(?:'|’)ve hit the rate limit for your plan\.\s+upgrade your account or try again later[.]?$/i,
  /^you(?:'|’)ve hit your team(?:'|’)s api rate limit\.\s+ask a team admin to purchase more credits for higher limits, or try again later\.\s+see https:\/\/docs\.x\.ai\/developers\/rate-limits#rate-limit-tiers$/i,
  /^you(?:'|’)ve reached your free grok build usage limit for now\.\s+get supergrok for much higher limits, or try again later:\s+https:\/\/grok\.com\/supergrok\?referrer=grok-build$/i,
  /^resource-exhausted:\s+too many requests for team [^.]+\.\s+see https:\/\/console\.x\.ai\/team\/default\/rate-limits[.]?$/i,
  // Grok Build paid-balance exhaustion: headless CLI prints a pretty-printed
  // JSON Internal error (`"message": "API error (status 402 Payment Required): ..."`).
  // Allow a JSON `"...": "` prefix so the diagnostic still matches inside that object.
  /(?:^|:\s*")(?:api error \(status 402 payment required\):\s*)?grok build usage balance exhausted\b/i,
  // Goose maps provider HTTP 402 responses to this error and can exit zero.
  /^(?:error:\s*)?credits exhausted:\s+[^\n]+$/i,
  /^(?:⚠\s*)?individual quota reached\.\s+please upgrade your subscription to increase your limits[.]?$/i,
  /^resource_exhausted\s*\(code 429\):\s*individual quota reached\.\s+contact your administrator to enable overages(?:\.\s+resets?\b[^\n]*)?[.]?$/i,
  // OpenAI's insufficient_quota message, which Cline prints behind `error:`.
  /^error:\s*you exceeded your current quota, please check your plan and billing details[.]?$/i,
  // Cursor prints a failed request as its Connect status code and the backend's message.
  /^(?:retriable)?error:\s*\[resource_exhausted\]\s+\S[^\n]*$/i,
  // DeepSeek Harness (`dsh headless`) prints its error code and the provider's message.
  /^dsh:\s+(?:QUOTA|RATE_LIMIT):\s+\S[^\n]*$/,
] as const;

// These are intentionally evaluated line-by-line and only when the line looks
// like a provider diagnostic. Agent transcripts routinely contain source code,
// diffs, test counts, and docs that mention HTTP 429 / "Too Many Requests".
const PROVIDER_LIMIT_PATTERNS = [
  // Covers "rate limit error/exceeded/reached" and rate_limit_error (AI SDK).
  /rate[ _-]?limit(?: error| exceeded| reached)/i,
  /\brate_limit(?:_error)?\b/i,
  /\btoo many requests\b/i,
  /\bquota exceeded\b/i,
  /\binsufficient balance\b/i,
  // Require an HTTP/status/error context below before accepting a 429.
  /\b429\b/,
] as const;

const RESET_PATTERNS = [
  // "resets 7:20pm (Asia/Ho_Chi_Minh)", "resets at 9am", "resets in 2 hours"
  /resets?\s+(?:at\s+|in\s+)?([0-9][^\n.]*?)(?:\.|\n|$)/i,
  // "try again at 9am", "try again after 2h", "try again in 30 minutes"
  /try again\s+(?:at|after|in)\s+([^\n.]+?)(?:\.|\n|$)/i,
  // "retry after 30s", "retry-after: 60"
  /retry[- ]after:?\s+([^\n.]+?)(?:\.|\n|$)/i,
  // "available again at ...", "available again in ..."
  /available again\s+(?:at|in)\s+([^\n.]+?)(?:\.|\n|$)/i,
] as const;

/** Quota period named by a limit message (`monthly usage limit reached`). */
export type UsageLimitPeriod = "daily" | "weekly" | "monthly";

export interface UsageLimitResult {
  /** True when output indicates a usage/rate limit was hit. */
  limited: boolean;
  /** Human-readable reset hint when present, e.g. `7:20pm (Asia/Ho_Chi_Minh)`. */
  resetsAt?: string;
  /**
   * Quota period the message names, if any. Lets callers pick a long cooldown
   * for a monthly quota that does not say when it resets.
   */
  period?: UsageLimitPeriod;
  /** The line that matched the limit pattern, for logging. */
  matchedLine?: string;
  /** How the limit was detected; text matches can be quotes. */
  source?: UsageLimitSource;
}

/**
 * How a usage limit was detected: `text` matched a message in the agent's
 * output (which can be a quote), `event` came from a structured signal.
 */
export type UsageLimitSource = "text" | "event";

/** Error raised when a harness reaches an account-wide usage or rate limit. */
export class UsageLimitError extends Error {
  constructor(
    public readonly resetHint?: string,
    public readonly period?: UsageLimitPeriod,
    public readonly source: UsageLimitSource = "text",
    /** Harness the limited run used, when the thrower knows it. */
    public readonly harness?: string,
  ) {
    super(`Agent usage limit reached${resetHint ? ` (resets ${resetHint})` : ""}`);
    this.name = "UsageLimitError";
  }
}

/**
 * Drop a closing paren the hint borrowed from its surrounding text, as in
 * `limit reached (monthly, resets in 7d)`, while keeping a balanced one such
 * as `7:20pm (Asia/Ho_Chi_Minh)`.
 *
 * @param hint - Trimmed reset hint
 */
function stripUnbalancedParen(hint: string): string {
  const opens = hint.split("(").length - 1;
  const closes = hint.split(")").length - 1;
  return hint.endsWith(")") && closes > opens ? hint.slice(0, -1).trimEnd() : hint;
}

/**
 * Read the quota period a limit diagnostic names (`monthly`, `weekly`, ...).
 *
 * @param text - The matched diagnostic line
 */
function extractPeriod(text: string): UsageLimitPeriod | undefined {
  const match = text.match(/\b(daily|weekly|monthly)\b/i);
  return match?.[1] ? (match[1].toLowerCase() as UsageLimitPeriod) : undefined;
}

/**
 * Extract a human-readable reset hint from limit output, if present.
 *
 * @param text - One diagnostic line
 */
function extractResetHint(text: string): string | undefined {
  for (const pattern of RESET_PATTERNS) {
    const match = text.match(pattern);
    if (match?.[1]) {
      return stripUnbalancedParen(match[1].trim());
    }
  }
  return undefined;
}

/**
 * Provider rate-limit phrases need stronger evidence than a subscription
 * limit phrase. In particular, a bare `429` or `Too Many Requests` in agent
 * stdout is often just text from a file the agent inspected.
 */
/** Provider limit terms accepted inside a JSON error envelope. */
const JSON_LIMIT_TERMS =
  /rate_limit|quota|insufficient balance|add credits|payment required|usage balance exhausted/i;

/**
 * Whether a line is a JSON error envelope that names a provider limit, e.g.
 * `{"type":"rate_limit_error"}`, `{"type":"error","error":{...}}`, or
 * `{"error":{"message":"Insufficient balance..."}}`.
 *
 * Only the error part is searched. Agents also print ordinary JSON (review
 * verdicts, structured reports) that may quote limit vocabulary such as
 * `rate_limit:*`; matching the whole line killed an approved verify run and
 * paused a healthy harness for an hour. A line that does not parse is accepted
 * only when it visibly carries an error key and the term.
 */
function isJsonErrorEnvelope(trimmed: string): boolean {
  if (!/^[{[]/.test(trimmed) || !/[}\]]$/.test(trimmed)) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return (
      /^\{\s*"(?:error"\s*:|type"\s*:\s*"[^"]*error")/i.test(trimmed) &&
      JSON_LIMIT_TERMS.test(trimmed)
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  const errorPart =
    record.error ??
    (typeof record.type === "string" && /error/i.test(record.type) ? record : undefined);
  return errorPart !== undefined && JSON_LIMIT_TERMS.test(JSON.stringify(errorPart));
}

function isLikelyProviderDiagnostic(line: OutputLine): boolean {
  const trimmed = line.normalized.trim();
  if (isSourceOrDiffLine(trimmed)) {
    return false;
  }

  // Accept structured or explicitly diagnostic output from SDK-backed
  // harnesses (for example AI_RetryError and JSON error responses). Do not
  // inherently trust stderr: Codex uses it for its complete tool transcript.
  if (
    /^(?:(?:api|provider)\s+)?(?:error|fatal|warning)\b/i.test(trimmed) ||
    /^\[API Error:\s*429\b[^\n]*\]$/i.test(trimmed) ||
    /^(?:AI_RetryError|Too Many Requests)\b/i.test(trimmed) ||
    // A bare `HTTP 429` prefix is not enough: agent transcripts often contain
    // prose that starts with it (for example this package's own readme,
    // "HTTP 429 — accepted only on lines that look like real diagnostics").
    // Accept a status line, optionally with a status phrase, but not arbitrary
    // text that merely begins with the code.
    /^HTTP\s*429(?:\s*(?:[:(]\s*[^)\n]*\)?|[-–—]\s*too many requests|too many requests))?\s*[.!]?$/i.test(
      trimmed,
    ) ||
    /^(?:internal error|error:\s*internal error)\b/i.test(trimmed) ||
    isJsonErrorEnvelope(trimmed) ||
    /\b(?:last error|provider (?:error|response)|response status|returned (?:an? )?(?:error|status)|request failed)\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }

  // Preserve concise provider messages such as "rate limit exceeded" while
  // rejecting longer prose/source lines that merely mention the phrase.
  // A bare `429` is not a diagnostic: numbered listings (`cat -n`, code blocks)
  // routinely produce a line that trims to just the number 429.
  return /^(?:rate[ _-]?limit(?: error| exceeded| reached)|rate_limit(?:_error)?|too many requests|quota exceeded|(?:error:\s*)?insufficient balance\.\s+please add credits to continue|429\s+too many requests)\s*[.!]?$/i.test(
    trimmed,
  );
}

/**
 * Whether an error message is a known subscription or credit message, as
 * opposed to one that only mentions provider rate-limit vocabulary.
 */
export function isSubscriptionLimitMessage(message: string): boolean {
  return outputLines(message).some((line) => {
    const text = line.normalized.trim().replace(/^(?:error:\s*)/i, "");
    return (
      /\binsufficient balance\b/i.test(text) ||
      USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(text) || pattern.test(`ERROR: ${text}`))
    );
  });
}

/** Read a reset-only line immediately following the matched diagnostic. */
function extractAdjacentResetHint(
  stdout: string,
  stderr: string,
  matchedLine: OutputLine,
): string | undefined {
  for (const stream of [stderr, stdout]) {
    const lines = outputLines(stream);
    const index = lines.findIndex((line) => line.raw === matchedLine.raw);
    const nextLine = index >= 0 ? lines[index + 1]?.normalized.trim() : undefined;
    if (nextLine && /^resets?\s+(?:at\s+|in\s+)?[0-9][^\n]*[.]?$/i.test(nextLine)) {
      return extractResetHint(nextLine);
    }
  }
  return undefined;
}

/**
 * Find a usage-limit line without scanning arbitrary transcript content as if
 * it were a provider diagnostic.
 */
function findUsageLimitLine(stdout: string, stderr: string): OutputLine | undefined {
  // Check stderr first because it is the conventional diagnostic channel, then
  // inspect stdout for explicit subscription-limit and structured SDK errors.
  const lines = [...outputLines(stderr), ...outputLines(stdout)].flatMap((line) => {
    // Structured diagnostics hide the provider message inside a wrapper:
    //   v1 opencode  → `... level=ERROR ... error.error="AI_APICallError: ..."`
    //   v2 opencode  → `... level=ERROR ... message="..."`
    //   v2 --format json → `{"type":"error","error":{"message":"..."}}`
    // Surface the extracted message as its own candidate line so the anchored
    // subscription patterns can match it without weakening the source/diff
    // safeguards for ordinary agent transcript lines.
    const candidates = structuredLogCandidates(line.normalized);
    if (candidates.length === 0) {
      return [line];
    }
    return [line, ...candidates.map((value) => ({ raw: line.raw, normalized: value }))];
  });

  return lines.find((line) => {
    const normalized = line.normalized.trim();
    // Codex (and some other CLIs) prefix diagnostics with `ERROR:`. Strip it
    // only for subscription-limit matching so a prefixed Codex message is
    // still detected without treating arbitrary transcript lines as errors.
    const diagnostic = normalized.replace(/^(?:error:\s*)/i, "");
    if (!normalized || isSourceOrDiffLine(normalized) || isSourceOrDiffLine(diagnostic)) {
      return false;
    }

    if (
      USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(diagnostic) || pattern.test(normalized))
    ) {
      return true;
    }

    return (
      PROVIDER_LIMIT_PATTERNS.some((pattern) => pattern.test(normalized)) &&
      isLikelyProviderDiagnostic(line)
    );
  });
}

/** Structured-log keys that carry the provider diagnostic message. */
const STRUCTURED_LOG_KEYS = ["error.error", "error.message", "message", "cause"] as const;

/**
 * Shape of a structured harness log line: `level=ERROR` opens the line, after
 * an optional logfmt `timestamp=`.
 *
 * Matching `level=ERROR` anywhere also matched *source code that quotes* a log
 * line — a test fixture containing `level=ERROR message="…"` was parsed as a
 * live diagnostic and killed a healthy run with a fake 4-hour usage window.
 * Real logger output always starts with its fields, so anchor the shape.
 */
const STRUCTURED_LOG_LINE_PATTERN = /^(?:timestamp=\S+\s+)?level=ERROR\b/;

/**
 * Extract candidate diagnostic strings from a structured harness log line.
 *
 * Handles both the v1 opencode `error.error="..."` field and the v2 field set
 * (`message`/`cause`/`error.message`), plus the v2 `--format json` error
 * envelope. Returns an empty array when the line carries no diagnostic value.
 *
 * @param line - A single normalized output line.
 * @returns Extracted, unescaped diagnostic strings (possibly empty).
 */
function structuredLogCandidates(line: string): string[] {
  const candidates: string[] = [];

  if (STRUCTURED_LOG_LINE_PATTERN.test(line.trim())) {
    for (const key of STRUCTURED_LOG_KEYS) {
      const pattern = new RegExp(`\\b${key.replace(/\./g, "\\.")}="((?:\\\\.|[^"\\\\])*)"`);
      const match = line.match(pattern);
      if (match?.[1]) {
        candidates.push(unescapeStructuredValue(match[1]));
      }
    }
  }

  const json = jsonErrorCandidate(line);
  if (json) {
    candidates.push(json);
  }

  return candidates;
}

/**
 * Extract the message from an Opencode v2 `--format json` error envelope
 * (`{"type":"error",...,"error":{"type":"unknown","message":"..."}}`).
 *
 * Gated on `type === "error"` so arbitrary JSON the agent prints is not treated
 * as a diagnostic.
 *
 * @param line - A single normalized output line.
 * @returns The error message, or `undefined`.
 */
function jsonErrorCandidate(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      type?: unknown;
      error?: { message?: unknown };
    };
    if (parsed.type !== "error" || typeof parsed.error?.message !== "string") {
      return undefined;
    }
    return parsed.error.message;
  } catch {
    return undefined;
  }
}

/**
 * Unescape a value captured from a structured log line.
 *
 * @param value - Quoted field contents with JSON-style escapes.
 */
function unescapeStructuredValue(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\n/g, "\n");
}

/**
 * Convert a human-readable reset hint into an absolute epoch (ms).
 *
 * Handles relative durations ("2h 15m", "in 30 minutes") and clock times
 * ("7:20pm", "9am"). A clock time is read in the IANA zone named by a label in
 * the hint (`2am (Asia/Ho_Chi_Minh)`, `(UTC)`) and in host local time when the
 * label is missing or not a zone the runtime knows. A clock time at or before
 * `nowMs` means its next occurrence (tomorrow), so the result is always within
 * (now, now + 24h]. Returns `null` when the hint can't be parsed, so the caller
 * can apply its own fallback cooldown.
 *
 * @param hint - Reset hint from {@link UsageLimitResult.resetsAt}
 * @param nowMs - Current time in epoch ms (injected for testability)
 */
export function resetHintToMs(hint: string | undefined, nowMs: number): number | null {
  if (!hint) {
    return null;
  }
  // Absolute time from a typed event: "2026-12-17T15:50:26.000Z".
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(hint)) {
    const at = Date.parse(hint);
    return Number.isNaN(at) || at <= nowMs ? null : at;
  }

  const text = hint.toLowerCase();

  // Relative duration: "2h 15m", "in 30 minutes", "45m", "2 hours", "30s", "1 day"
  const dayMatch = text.match(/(\d+)\s*(?:d|days?)\b/);
  const hourMatch = text.match(/(\d+)\s*(?:h|hrs?|hours?)\b/);
  const minMatch = text.match(/(\d+)\s*(?:m|mins?|minutes?)\b/);
  const secMatch = text.match(/(\d+)\s*(?:s|secs?|seconds?)\b/);
  if (dayMatch || hourMatch || minMatch || secMatch) {
    const ms =
      (dayMatch ? Number(dayMatch[1]) * 86_400_000 : 0) +
      (hourMatch ? Number(hourMatch[1]) * 3_600_000 : 0) +
      (minMatch ? Number(minMatch[1]) * 60_000 : 0) +
      (secMatch ? Number(secMatch[1]) * 1_000 : 0);
    if (ms > 0) {
      return nowMs + ms;
    }
  }

  // Clock time: "7:20pm", "9am", optionally labelled with an IANA zone.
  const clock = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/);
  if (clock) {
    let hour = Number(clock[1]) % 12;
    if (clock[3] === "pm") {
      hour += 12;
    }
    const minute = clock[2] ? Number(clock[2]) : 0;
    const timeZone = hintTimeZone(hint);
    return timeZone
      ? nextZonedClockTime(hour, minute, timeZone, nowMs)
      : nextLocalClockTime(hour, minute, nowMs);
  }

  return null;
}

/**
 * Return the IANA zone named by a parenthesized label in a reset hint
 * (`7:20pm (Asia/Ho_Chi_Minh)`), or `undefined` when there is none or the
 * runtime does not recognize it.
 *
 * @param hint - Reset hint in its original case.
 */
function hintTimeZone(hint: string): string | undefined {
  const label = hint.match(/\(\s*([A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)\s*\)/)?.[1];
  if (!label) {
    return undefined;
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: label }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * Next occurrence after `nowMs` of a wall-clock time in host local time.
 *
 * @param hour - Hour of day, 0-23.
 * @param minute - Minute, 0-59.
 * @param nowMs - Current time in epoch ms.
 */
function nextLocalClockTime(hour: number, minute: number, nowMs: number): number {
  const target = new Date(nowMs);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= nowMs) {
    // Recompute on the next calendar day instead of adding 24h, so a DST
    // change overnight still lands on the stated wall-clock time.
    target.setDate(target.getDate() + 1);
    target.setHours(hour, minute, 0, 0);
  }
  return target.getTime();
}

/**
 * Next occurrence after `nowMs` of a wall-clock time in `timeZone`.
 *
 * @param hour - Hour of day, 0-23.
 * @param minute - Minute, 0-59.
 * @param timeZone - A valid IANA zone name.
 * @param nowMs - Current time in epoch ms.
 */
function nextZonedClockTime(hour: number, minute: number, timeZone: string, nowMs: number): number {
  const today = zonedParts(nowMs, timeZone);
  const resetAt = zonedWallTimeToMs(today.year, today.month, today.day, hour, minute, timeZone);
  if (resetAt > nowMs) {
    return resetAt;
  }
  return zonedWallTimeToMs(today.year, today.month, today.day + 1, hour, minute, timeZone);
}

interface ZonedParts {
  year: number;
  /** 0-based month, as `Date.UTC` expects. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/**
 * Calendar fields of an instant as read on a wall clock in `timeZone`.
 *
 * @param ms - Epoch ms.
 * @param timeZone - A valid IANA zone name.
 */
function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(ms));
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: field("year"),
    month: field("month") - 1,
    day: field("day"),
    hour: field("hour") % 24,
    minute: field("minute"),
    second: field("second"),
  };
}

/**
 * UTC offset (ms) of `timeZone` at instant `ms`.
 *
 * @param ms - Epoch ms.
 * @param timeZone - A valid IANA zone name.
 */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Epoch ms of a wall-clock time in `timeZone`. Day overflow (`day + 1`)
 * normalizes like `Date.UTC`.
 *
 * @param year - Full year.
 * @param month - 0-based month.
 * @param day - Day of month (may overflow).
 * @param hour - Hour, 0-23.
 * @param minute - Minute, 0-59.
 * @param timeZone - A valid IANA zone name.
 */
function zonedWallTimeToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wallAsUtc = Date.UTC(year, month, day, hour, minute, 0, 0);
  // Two passes settle the offset when the first guess straddles a DST change.
  const firstGuess = wallAsUtc - zoneOffsetMs(wallAsUtc, timeZone);
  return wallAsUtc - zoneOffsetMs(firstGuess, timeZone);
}

/**
 * Return whether agent output indicates a usage/rate limit, plus a reset hint.
 *
 * @param stdout - Captured standard output
 * @param stderr - Captured standard error
 */
export function detectUsageLimit(stdout: string, stderr: string): UsageLimitResult {
  const matchedLine = findUsageLimitLine(stdout, stderr);
  if (!matchedLine) {
    return { limited: false };
  }

  const period = extractPeriod(matchedLine.normalized);
  return {
    limited: true,
    ...(period ? { period } : {}),
    // Only extract a reset hint from the matched diagnostic line. Searching
    // the entire transcript can borrow an unrelated "try again" from source
    // code or a tool result, as happened with the Cloudflare tunnel bundle.
    resetsAt:
      extractResetHint(matchedLine.normalized) ||
      extractAdjacentResetHint(stdout, stderr, matchedLine),
    matchedLine: matchedLine.raw.trim(),
    source: "text",
  };
}
