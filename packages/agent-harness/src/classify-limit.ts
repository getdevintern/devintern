/**
 * Per-harness usage-limit classifiers ({@link AgentHarness.classifyLimit}).
 *
 * Every change here or in `detect-usage-limit.ts` needs a fixture in
 * `tests/fixtures/usage-limits/` (see the readme there).
 */

import { detectUsageLimit, isSubscriptionLimitMessage } from "./detect-usage-limit.js";
import type { UsageLimitPeriod, UsageLimitResult } from "./detect-usage-limit.js";
import type { AgentLimitEvent, AgentTaskEvents, HarnessLimitExit } from "./limit-types.js";
import { outputLines } from "./output-lines.js";
import type { AgentHarness } from "./types.js";
import {
  classifyUsageLimitAtExit,
  finalLines,
  withoutSandboxReport,
} from "./usage-limit-at-exit.js";

const NOT_LIMITED: UsageLimitResult = { limited: false };

/** Usage limit of a finished process, by the harness's classifier or the shared detector. */
export function classifyHarnessLimit(
  harness: Pick<AgentHarness, "classifyLimit">,
  exit: HarnessLimitExit,
): UsageLimitResult {
  return harness.classifyLimit ? harness.classifyLimit(exit) : classifyUsageLimitAtExit(exit);
}

function periodOfWindow(window: string | undefined): UsageLimitPeriod | undefined {
  if (window?.startsWith("seven_day")) return "weekly";
  return undefined;
}

type FailedTurn = Extract<AgentLimitEvent, { type: "turn-failed" }>;
type RateLimit = Extract<AgentLimitEvent, { type: "rate-limit" }>;

/** How the last turn ended, and the rate-limit status reported up to then. */
function lastTurn(events: readonly AgentLimitEvent[]) {
  let rateLimit: RateLimit | undefined;
  let end: { turn: AgentLimitEvent; rateLimit: RateLimit | undefined } | undefined;
  for (const event of events) {
    if (event.type === "rate-limit") rateLimit = event;
    else end = { turn: event, rateLimit };
  }
  return end;
}

/**
 * Limit a failed request's error message names. It is read as the error line
 * plain mode prints, but that prefix is ours, so a bare `429` in it counts only
 * with a reported 429. With any other status only a known subscription or
 * credit message counts. A message is text, never an `event`.
 */
function errorMessageLimit(message: string, apiStatus: number | undefined): UsageLimitResult {
  if (apiStatus !== undefined && apiStatus !== 429 && !isSubscriptionLimitMessage(message)) {
    return NOT_LIMITED;
  }
  const searched =
    apiStatus === 429 ? message : message.replace(/\b429\b(?!\s+too many requests)/gi, "");
  return detectUsageLimit("", `ERROR: ${searched}`);
}

/**
 * Whether a rejected subscription window is what stops requests. A per-minute
 * 429 is rejected too, but names no window, or comes while usage credits are
 * already carrying the run past the rejected one.
 */
function blocksOnWindow(rateLimit: RateLimit | undefined): boolean {
  return (
    rateLimit?.status === "rejected" && rateLimit.window !== undefined && !rateLimit.isUsingOverage
  );
}

function classifyFailedTurn(failed: FailedTurn, rateLimit: RateLimit | undefined) {
  const message = errorMessageLimit(failed.message, failed.apiStatus);
  const windowRejected = failed.apiStatus === 429 && blocksOnWindow(rateLimit);
  const limitCode = failed.code === "usage_limit_reached" || failed.code === "usage_limit_exceeded";
  if (!message.limited && !limitCode && !windowRejected) {
    return NOT_LIMITED;
  }
  const typed = limitCode || windowRejected;
  const reported = typed && rateLimit?.status === "rejected" ? rateLimit : undefined;
  // The event's timestamp beats a clock time from the message: it has a date.
  const resetsAt =
    reported?.resetsAtMs === undefined
      ? message.resetsAt
      : new Date(reported.resetsAtMs).toISOString();
  const period = periodOfWindow(reported?.window) ?? message.period;
  return {
    limited: true,
    source: typed ? "event" : "text",
    matchedLine: failed.message.split("\n")[0]?.trim(),
    ...(resetsAt ? { resetsAt } : {}),
    ...(period ? { period } : {}),
  } satisfies UsageLimitResult;
}

/**
 * Classify a run of a harness with typed event output. A rejected request
 * counts only when the last turn failed: usage credits can carry it on.
 */
function classifyTaskEvents(exitCode: number | null, events: AgentTaskEvents): UsageLimitResult {
  const end = lastTurn(events.events);
  if (end?.turn.type === "turn-failed") return classifyFailedTurn(end.turn, end.rateLimit);
  if (end) return NOT_LIMITED;
  // The stream stopped before any turn ended (crash, kill, changed format).
  // Only what the CLI wrote outside the events is left to read, as text.
  return classifyUsageLimitAtExit({
    exitCode,
    stdout: events.rawStdout,
    stderr: events.rawStderr,
    isComplete: () => false,
  });
}

/**
 * Classifier of Claude Code: typed events and error results when the
 * run has them, the shared text detector for a plain-text run.
 */
export function classifyEventHarnessLimit(exit: HarnessLimitExit): UsageLimitResult {
  return exit.events
    ? classifyTaskEvents(exit.exitCode, exit.events)
    : classifyUsageLimitAtExit(exit);
}

/** A line with which plain `codex exec` opens an assistant or tool block on stderr. */
const CODEX_BLOCK_START = /^(?:exec|codex|apply patch|mcp: .*|web search:.*)$/;
/** A header of a block that holds other text: a message, or a tool's output. */
const CODEX_TEXT_BLOCK_START = /^(?:exec|codex|apply patch)$/;
/** Lines after which codex is between blocks. A finished command block ends with a blank line. */
const CODEX_BETWEEN_BLOCKS = /^(?:$|warning: |mcp: .*\((?:completed|failed)\)$)/;
const CODEX_TOKEN_FOOTER = /(^|\n)tokens used\r?\n[\d,.]+[ \t]*(?:\r?\n)*$/;

/**
 * The `ERROR:` lines a plain codex transcript ends with, when they are the
 * CLI's own. Codex prints a failed turn's error twice, so one error line is
 * the end of a message or of a command's output, wherever a blank line falls
 * in it. A repeated error counts between blocks or under an assistant
 * message, but not in a command or patch block that no blank line has closed.
 * One-line entries (`web search:`, `mcp:`, a reasoning summary) own no text.
 */
function codexFinalErrors(lines: readonly string[]): string | undefined {
  let start = lines.length;
  while (start > 0 && /^(?:error:|resets?\b)/i.test(lines[start - 1] ?? "")) start--;
  const run = lines.slice(start);
  const errors = run.filter((line) => /^error:/i.test(line));
  if (errors.length < 2 || errors.at(-1) !== errors.at(-2)) return undefined;
  const before = start > 0 ? (lines[start - 1] ?? "") : "";
  if (CODEX_BETWEEN_BLOCKS.test(before)) return run.join("\n");
  const above = lines.slice(0, start);
  const header = above.reduce((at, line, i) => (CODEX_TEXT_BLOCK_START.test(line) ? i : at), -1);
  const toolOpen = header >= 0 && above[header] !== "codex" && !above.slice(header).includes("");
  return toolOpen ? undefined : run.join("\n");
}

/**
 * Classifier of Codex. Without a turn result from the session log, the run's
 * stderr is the whole plain transcript, assistant messages and command output
 * included, so only the error lines the CLI ended it with count. Output without
 * any such block has nothing to mistake and goes to the shared detector.
 */
export function classifyCodexLimit(exit: HarnessLimitExit): UsageLimitResult {
  if (exit.events) return classifyTaskEvents(exit.exitCode, exit.events);
  const lines = outputLines(withoutSandboxReport(exit.stderr)).map((line) => line.normalized);
  if (!lines.some((line) => CODEX_BLOCK_START.test(line))) return classifyUsageLimitAtExit(exit);
  // A killed codex did not report a failed turn: a message or command block is
  // still open, and whatever it ends with is that block's text.
  if (exit.exitCode === 0 || exit.exitCode === null || exit.exitCode > 128) return NOT_LIMITED;
  const text = lines.join("\n").replace(CODEX_TOKEN_FOOTER, "$1");
  const errors = codexFinalErrors(text.replace(/\n$/, "").split("\n"));
  if (errors === undefined) return NOT_LIMITED;
  // Codex prints a completed turn's answer on stdout, and nothing for a failed one.
  const last = errors
    .split("\n")
    .filter((line) => /^error:/i.test(line))
    .at(-1);
  if (last !== undefined && exit.stdout.includes(last)) return NOT_LIMITED;
  return detectUsageLimit("", errors);
}

/** The message in the `error` field of a CLI's JSON error envelope. Other fields hold agent text. */
function envelopeError(text: string): string | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || !("error" in value)) return undefined;
    const error = value.error;
    if (typeof error === "string") return error;
    if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
    return typeof error.message === "string" ? error.message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifier for a CLI with a known set of limit messages: the shared exit
 * rules, but only a message in `messages` counts. Source stays `text`.
 *
 * @param messages - Patterns matched against single output lines, without ANSI
 *   codes or a leading `Error:`. A JSON error envelope is matched by its error.
 */
export function classifyOwnMessages(messages: readonly RegExp[]) {
  const isOwn = (text: string): boolean =>
    messages.some((pattern) => pattern.test(text.trim().replace(/^error:\s*/i, "")));
  const ownLines = (captured: string): string => {
    const enveloped = envelopeError(withoutSandboxReport(captured).trim());
    if (enveloped !== undefined) return isOwn(enveloped) ? `ERROR: ${enveloped}` : "";
    const lines = outputLines(finalLines(captured));
    const own = (index: number): string | undefined => {
      const line = lines[index];
      if (!line) return undefined;
      const error = envelopeError(line.normalized.trim());
      if (error !== undefined) return isOwn(error) ? `ERROR: ${error}` : undefined;
      return isOwn(line.normalized) ? line.raw : undefined;
    };
    return lines
      .map((line, i) => {
        const resetHint = own(i - 1) !== undefined && /^resets?\b/i.test(line.normalized.trim());
        return own(i) ?? (resetHint ? line.raw : undefined);
      })
      .filter((line) => line !== undefined)
      .join("\n");
  };
  return (exit: HarnessLimitExit): UsageLimitResult => {
    const ownStdout = ownLines(exit.stdout);
    const ownStderr = ownLines(exit.stderr);
    // A one-object envelope reads as a finished JSON answer, so the exit rules
    // are applied to the error it carries.
    const stdout = envelopeError(exit.stdout.trim()) === undefined ? exit.stdout : ownStdout;
    if (!classifyUsageLimitAtExit({ ...exit, stdout }).limited) return NOT_LIMITED;
    return detectUsageLimit(ownStdout, ownStderr);
  };
}

/**
 * Classifier for a CLI that prints its own limit messages on stderr and exits
 * non-zero. Only a message in `messages` among the final stderr lines of a
 * failed run counts, whether or not the shared detector knows it; stdout is
 * assistant text and is not read. Source stays `text`.
 *
 * @param messages - Patterns matched against single output lines, without ANSI
 *   codes or a leading `Error:`
 */
export function classifyOwnStderrMessages(messages: readonly RegExp[]) {
  return (exit: HarnessLimitExit): UsageLimitResult => {
    if (exit.exitCode === 0) return NOT_LIMITED;
    const line = outputLines(finalLines(exit.stderr))
      .map((entry) => entry.normalized.trim())
      .filter((text) => messages.some((pattern) => pattern.test(text.replace(/^error:\s*/i, ""))))
      .at(-1);
    if (line === undefined) return NOT_LIMITED;
    // The shared detector reads the reset time and period of messages it knows.
    const known = detectUsageLimit("", line);
    return known.limited ? known : { limited: true, source: "text", matchedLine: line };
  };
}

type OpencodeEvent =
  | { kind: "error"; type: string; message: string; status?: number }
  /** Output of a model step that worked: text, or a step that finished. */
  | { kind: "progress" }
  | { kind: "other" };

function opencodeFinishReason(event: object): string | undefined {
  if (!("part" in event) || typeof event.part !== "object" || event.part === null) return undefined;
  const part = event.part;
  return "reason" in part && typeof part.reason === "string" ? part.reason : undefined;
}

function parseOpencodeEvent(line: string): OpencodeEvent | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
    if ("error" in value && typeof value.error === "object" && value.error !== null) {
      const error = value.error;
      const message = "message" in error && typeof error.message === "string" ? error.message : "";
      if (!message) return { kind: "other" };
      const type = "type" in error && typeof error.type === "string" ? error.type : "";
      const status =
        "status" in error && typeof error.status === "number" ? error.status : undefined;
      return { kind: "error", type, message, status };
    }
    if (value.type === "error") return undefined;
    if (value.type === "text") return { kind: "progress" };
    if (value.type === "step_finish" && opencodeFinishReason(value) !== "error") {
      return { kind: "progress" };
    }
    return { kind: "other" };
  } catch {
    return undefined;
  }
}

/**
 * The error that ended an `opencode run --format json` stdout: its last error
 * event, unless text or a finished step followed it (the run recovered).
 * Undefined too when stdout is not such a stream. A plain run's stdout is
 * assistant text, so one JSON-looking line in it proves nothing: every line
 * must be an event.
 */
function opencodeFinalError(stdout: string) {
  let last: Extract<OpencodeEvent, { kind: "error" }> | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/"sessionID"\s*:/.test(line)) return undefined;
    const event = parseOpencodeEvent(line.trim());
    if (!event) return undefined;
    if (event.kind === "error") last = event;
    else if (event.kind === "progress") last = undefined;
  }
  return last;
}

/**
 * Classifier of opencode: the JSON error event that ended the run, or the error
 * log lines and `Error:` message it writes to stderr. Plain stdout is assistant
 * text and is not read.
 */
export function classifyOpencodeLimit(exit: HarnessLimitExit): UsageLimitResult {
  const error = opencodeFinalError(exit.stdout);
  if (error) {
    const quota = error.type === "provider.quota";
    const message = quota
      ? detectUsageLimit("", `ERROR: ${error.message}`)
      : errorMessageLimit(error.message, error.status);
    if (message.limited || quota) {
      return {
        ...message,
        limited: true,
        source: quota ? "event" : "text",
        matchedLine: error.message,
      };
    }
  }
  return classifyUsageLimitAtExit({
    ...exit,
    stdout: "",
    stderr: withoutSandboxReport(exit.stderr),
  });
}
