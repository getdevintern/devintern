/**
 * Decide whether a finished agent process hit a usage limit.
 *
 * The limit detector reads the same text the agent writes, so a match proves
 * little while the agent runs: it may be quoting a message from a file, a test
 * or a log. Callers therefore let the process run and classify it once it has
 * exited: a run that finished its result is not limited, and otherwise only a
 * message among the last lines of a stream counts.
 */

import { detectUsageLimit } from "./detect-usage-limit.js";
import type { UsageLimitResult } from "./detect-usage-limit.js";
import {
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "./implementation-summary.js";
import type { AgentHarness } from "./types.js";

/**
 * Non-blank lines at the end of each stream that are searched for the limit
 * message. Room for a multi-line error object and a reset or stack line under
 * it, without reaching back into the transcript.
 */
const FINAL_LINES = 8;

/** How long a flagged harness may stay silent after its limit message. */
export const USAGE_LIMIT_IDLE_MS = 60_000;

/** A reset hint printed on its own line under a limit message. */
const RESET_HINT_LINE = /^(?:resets?|try again|available again|retry[- ]after)\b/i;

/**
 * First line of the report nono prints on stderr after a command that failed
 * or was stopped. The report ends with the whole command line, prompt included.
 */
const SANDBOX_REPORT_START =
  /^(?:\[nono\] Session stopped\.\s+)?(?:\[nono\] )?Command (?:exited with code \d+|killed by signal [^\n]*)\.?[ \t]*$/gm;

/**
 * `text` without nono's closing report, so what the agent printed last is last
 * again. The report's copy of the prompt may itself mention usage limits.
 */
export function withoutSandboxReport(text: string): string {
  const start = [...text.matchAll(SANDBOX_REPORT_START)].at(-1)?.index;
  if (start === undefined || !/\bnono (?:run|why) /.test(text.slice(start))) return text;
  return text.slice(0, start);
}

/** The last `count` non-blank lines the agent wrote to a stream. */
export function finalLines(captured: string, count: number = FINAL_LINES): string {
  const text = withoutSandboxReport(captured);
  const kept: string[] = [];
  let end = text.length;
  while (end > 0 && kept.length < count) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(start, end);
    if (line.trim()) kept.push(line);
    end = start - 1;
  }
  return kept.reverse().join("\n");
}

/** {@link detectUsageLimit} on the end of each stream only. */
export function detectFinalUsageLimit(stdout: string, stderr: string): UsageLimitResult {
  return detectUsageLimit(finalLines(stdout), finalLines(stderr));
}

/** A line of the summary template from the prompt: an echoed prompt is not a report. */
const TEMPLATE_LINE = "Explain the problem and the resulting behavior.";

function hasClosedSummary(lines: readonly string[]): boolean {
  let open: number | undefined;
  let closed = false;
  let fenced = false;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    if (trimmed === SUMMARY_START) {
      open = index;
      closed = false;
    } else if (trimmed === SUMMARY_END && open !== undefined) {
      const body = lines.slice(open + 1, index);
      closed = body.join("").trim() !== "" && !body.some((entry) => entry.trim() === TEMPLATE_LINE);
      open = undefined;
    }
  });
  return closed;
}

/** Whether a parsed JSON value can be an agent's answer (and not a provider error). */
function isAnswerObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if ("error" in value || "http_status" in value) return false;
  if ("is_error" in value && value.is_error === true) return false;
  return !("type" in value && typeof value.type === "string" && /error/i.test(value.type));
}

function parsesAsAnswer(text: string): boolean {
  try {
    return isAnswerObject(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * Whether stdout ends with a JSON answer: an object that starts on its own
 * line or sits in a closing fence. Lines after it must not report a limit.
 */
function endsWithJsonAnswer(lines: readonly string[]): boolean {
  let end = lines.length - 1;
  while (end >= 0 && !/(?:\}|```)\s*$/.test(lines[end] ?? "")) end--;
  if (end < 0) return false;
  if (detectUsageLimit(lines.slice(end + 1).join("\n"), "").limited) return false;
  for (let start = end; start >= 0; start--) {
    if (!/^\s*\{/.test(lines[start] ?? "")) continue;
    const candidate = lines
      .slice(start, end + 1)
      .join("\n")
      .replace(/```\s*$/, "");
    if (parsesAsAnswer(candidate)) return true;
  }
  return false;
}

/**
 * Whether stdout holds a complete agent result: a closed implementation
 * summary block, or a JSON answer (such as a review verdict) at its end.
 * Callers that know the stage's own result format pass their own check.
 */
export function hasCompleteAgentResult(stdout: string): boolean {
  const lines = stdout.split(/\r?\n/);
  return hasClosedSummary(lines) || endsWithJsonAnswer(lines);
}

/** How an agent process ended, as far as usage-limit classification cares. */
export interface AgentExitOutput {
  /** Exit code, or null when the process was killed by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Whether stdout is a complete result. Default {@link hasCompleteAgentResult}. */
  isComplete?: (stdout: string) => boolean;
}

/**
 * Usage limit of a process that has exited. A failed exit is limited when the
 * message is among the last lines of stdout or stderr. A zero exit is limited
 * only when a stream ends with the message and the result is not complete:
 * some CLIs exit 0 after a limit, but an agent that went on printing did not
 * hit one.
 */
export function classifyUsageLimitAtExit(exit: AgentExitOutput): UsageLimitResult {
  const usage = detectFinalUsageLimit(exit.stdout, exit.stderr);
  if (!usage.limited || exit.exitCode !== 0) return usage;
  const endsLimited = endsWithLimitMessage(exit.stdout) || endsWithLimitMessage(exit.stderr);
  const isComplete = exit.isComplete ?? hasCompleteAgentResult;
  return endsLimited && !isComplete(exit.stdout) ? usage : { limited: false };
}

/** Timer functions of {@link createUsageLimitIdleWatch}, injectable in tests. */
export interface UsageLimitTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const systemTimers: UsageLimitTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Whether a captured stream still ends with a limit message: the last line is
 * one, the last line is its reset hint, or it closes a multi-line error object
 * that starts with one. New output after the message ends the match.
 */
function endsWithLimitMessage(captured: string): boolean {
  // Only the end matters, and this runs on every chunk of a watched process.
  const lines = finalLines(captured, 12)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined) return false;
  if (detectUsageLimit(last, "").limited) return true;
  if (RESET_HINT_LINE.test(last.trim())) {
    const previous = lines.at(-2);
    if (previous !== undefined && detectUsageLimit(previous, "").limited) return true;
  }
  // A pretty-printed JSON or provider error object ends on its closing brace;
  // the limit line is near the top of that same object.
  if (/^[}\]]/.test(last.trim())) {
    for (let i = lines.length - 2; i >= Math.max(0, lines.length - 12); i--) {
      const line = lines[i] ?? "";
      if (!line.includes("{")) continue;
      return detectUsageLimit(lines.slice(i).join("\n"), "").limited;
    }
  }
  return false;
}

/** Watches a running agent's output for a limit message it never exits after. */
export interface UsageLimitIdleWatch {
  /** Call after each chunk, with everything captured from the stream it arrived on. */
  onOutput(stream: "stdout" | "stderr", captured: string): void;
  /** Disarm; call when the process has exited. */
  dispose(): void;
}

/**
 * Watch for a CLI that stays alive after a usage limit. Only harnesses with
 * {@link AgentHarness.hangsAfterUsageLimit} are watched: several CLIs print
 * nothing for minutes while working, so silence alone means nothing for them.
 *
 * `onStop` runs once, when the limit message is still the last output and no
 * more output has arrived for {@link USAGE_LIMIT_IDLE_MS}.
 *
 * @param harness - Harness of the running process
 * @param onStop - Stops the process; it is then classified like any exit
 * @param timers - Injectable timers (tests)
 */
export function createUsageLimitIdleWatch(
  harness: Pick<AgentHarness, "hangsAfterUsageLimit" | "classifyLimit">,
  onStop: () => void,
  timers: UsageLimitTimers = systemTimers,
): UsageLimitIdleWatch {
  if (!harness.hangsAfterUsageLimit) return { onOutput() {}, dispose() {} };
  // A message the harness's classifier would not count is no reason to stop it.
  const counts = (stream: "stdout" | "stderr", captured: string): boolean =>
    harness.classifyLimit?.({
      exitCode: 1,
      stdout: stream === "stdout" ? captured : "",
      stderr: stream === "stderr" ? captured : "",
    }).limited ?? true;
  let handle: unknown;
  let done = false;
  const disarm = (): void => {
    if (handle !== undefined) timers.clear(handle);
    handle = undefined;
  };
  return {
    onOutput(stream, captured) {
      if (done) return;
      disarm();
      if (!endsWithLimitMessage(captured) || !counts(stream, captured)) return;
      handle = timers.set(() => {
        handle = undefined;
        done = true;
        onStop();
      }, USAGE_LIMIT_IDLE_MS);
    },
    dispose() {
      done = true;
      disarm();
    },
  };
}
