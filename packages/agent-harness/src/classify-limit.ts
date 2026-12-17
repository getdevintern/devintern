/**
 * Per-harness usage-limit classifiers ({@link AgentHarness.classifyLimit}).
 *
 * Every change here or in `detect-usage-limit.ts` needs a fixture in
 * `tests/fixtures/usage-limits/` (see the readme there).
 */

import { detectUsageLimit } from "./detect-usage-limit.js";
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

function classifyFailedTurn(failed: FailedTurn, rateLimit: RateLimit | undefined) {
  // The message is the CLI's own, so the known limit messages decide what the
  // typed fields do not: it is read as the error line plain mode prints.
  const message = detectUsageLimit("", `ERROR: ${failed.message}`);
  // A per-minute 429 is rejected too, but names no subscription window.
  const windowRejected =
    rateLimit?.status === "rejected" && rateLimit.window !== undefined && failed.apiStatus === 429;
  if (!message.limited && failed.code !== "usage_limit_reached" && !windowRejected) {
    return NOT_LIMITED;
  }
  const reported = rateLimit?.status === "rejected" ? rateLimit : undefined;
  // The event's timestamp beats a clock time from the message: it has a date.
  const resetsAt =
    reported?.resetsAtMs === undefined
      ? message.resetsAt
      : new Date(reported.resetsAtMs).toISOString();
  const period = periodOfWindow(reported?.window) ?? message.period;
  return {
    limited: true,
    source: "event",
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
 * Classifier of Claude Code and Codex: typed events and error results when the
 * run has them, the shared text detector for a plain-text run.
 */
export function classifyEventHarnessLimit(exit: HarnessLimitExit): UsageLimitResult {
  return exit.events
    ? classifyTaskEvents(exit.exitCode, exit.events)
    : classifyUsageLimitAtExit(exit);
}

/**
 * Classifier for a CLI with a known set of limit messages: the shared exit
 * rules, but only a message in `messages` counts. Source stays `text`.
 *
 * @param messages - Patterns matched against single output lines, without ANSI codes
 */
export function classifyOwnMessages(messages: readonly RegExp[]) {
  const ownLines = (captured: string): string => {
    const lines = outputLines(finalLines(captured));
    const own = (index: number): boolean =>
      messages.some((pattern) => pattern.test((lines[index]?.normalized ?? "").trim()));
    return lines
      .filter((line, i) => own(i) || (own(i - 1) && /^resets?\b/i.test(line.normalized.trim())))
      .map((line) => line.raw)
      .join("\n");
  };
  return (exit: HarnessLimitExit): UsageLimitResult => {
    if (!classifyUsageLimitAtExit(exit).limited) return NOT_LIMITED;
    return detectUsageLimit(ownLines(exit.stdout), ownLines(exit.stderr));
  };
}

function parseOpencodeErrorEvent(line: string): { kind: string; message: string } | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
    if (!("error" in value) || typeof value.error !== "object" || value.error === null) {
      return value.type === "error" ? undefined : { kind: "", message: "" };
    }
    const error = value.error;
    return {
      kind: "type" in error && typeof error.type === "string" ? error.type : "",
      message: "message" in error && typeof error.message === "string" ? error.message : "",
    };
  } catch {
    return undefined;
  }
}

/**
 * The error events of an `opencode run --format json` stdout, or undefined
 * when stdout is not such a stream. A plain run's stdout is assistant text, so
 * one JSON-looking line in it proves nothing: every line must be an event.
 */
function opencodeJsonErrors(stdout: string) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) return undefined;
  const errors: { kind: string; message: string }[] = [];
  for (const line of lines) {
    if (!/"sessionID"\s*:/.test(line)) return undefined;
    const event = parseOpencodeErrorEvent(line.trim());
    if (!event) return undefined;
    if (event.message) errors.push(event);
  }
  return errors;
}

/**
 * Classifier of opencode: its JSON error events, or the error log lines and
 * `Error:` message it writes to stderr. Plain stdout is assistant text and is
 * not read.
 */
export function classifyOpencodeLimit(exit: HarnessLimitExit): UsageLimitResult {
  const error = opencodeJsonErrors(exit.stdout)?.at(-1);
  if (error) {
    const message = detectUsageLimit("", `ERROR: ${error.message}`);
    if (message.limited || error.kind === "provider.quota") {
      return { ...message, limited: true, source: "event", matchedLine: error.message };
    }
  }
  return classifyUsageLimitAtExit({
    ...exit,
    stdout: "",
    stderr: withoutSandboxReport(exit.stderr),
  });
}
