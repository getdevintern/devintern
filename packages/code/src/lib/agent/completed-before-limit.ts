/**
 * Recognize agent output that was already complete when a usage limit hit.
 *
 * An agent can print its whole result and only then hit its account's limit.
 * Deferring that run would throw the result away and pay for it again on
 * another harness. Each check here returns the output to accept, or undefined
 * when the output is absent, truncated, or not provably the stage's result.
 */

import {
  detectUsageLimit,
  IMPLEMENTATION_SUMMARY_END as SUMMARY_END,
  IMPLEMENTATION_SUMMARY_START as SUMMARY_START,
} from "@devintern/agent-harness";
import { classifyLines } from "./implementation-outcome";
import { SUGGESTIONS_END, SUGGESTIONS_START } from "./run-suggestions";

/**
 * Most non-blank lines an agent may print between its summary and the limit
 * message. More than this reads as work that continued after the summary.
 */
const MAX_LINES_AFTER_SUMMARY = 15;

/** A line of the prompt's summary template: an echoed prompt is not a report. */
const TEMPLATE_LINE = "Explain the problem and the resulting behavior.";

function isLimitLine(line: string): boolean {
  return detectUsageLimit(line, "").limited;
}

/** Non-blank lines in `lines`, not counting a suggestions block. */
function proseLineCount(lines: readonly string[]): number {
  let count = 0;
  let inSuggestions = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === SUGGESTIONS_START) inSuggestions = true;
    else if (trimmed === SUGGESTIONS_END) inSuggestions = false;
    else if (trimmed && !inSuggestions) count++;
  }
  return count;
}

/** Line indexes of the last complete summary block, unless a later one was left open. */
function finalSummaryBounds(lines: string[]): { start: number; end: number } | undefined {
  const fenced = classifyLines(lines);
  let open: number | undefined;
  let last: { start: number; end: number } | undefined;
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const trimmed = line.trim();
    if (trimmed === SUMMARY_START) open = index;
    else if (trimmed === SUMMARY_END && open !== undefined) {
      last = { start: open, end: index };
      open = undefined;
    }
  });
  return open === undefined ? last : undefined;
}

/**
 * Output of an agent whose final summary block was complete before the usage
 * limit message, without that message.
 *
 * @param stdout - Captured standard output
 * @param stderr - Captured standard error (the message may be printed here)
 */
export function completedSummaryBeforeLimit(stdout: string, stderr: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const bounds = finalSummaryBounds(lines);
  if (!bounds) return undefined;
  const body = lines.slice(bounds.start + 1, bounds.end);
  if (!body.join("").trim() || body.some((line) => line.trim() === TEMPLATE_LINE)) {
    return undefined;
  }
  const after = lines.slice(bounds.end + 1);
  // A limit phrase inside the summary itself (a report about usage limits) is
  // not the harness's message.
  if (!detectUsageLimit(after.join("\n"), stderr).limited) return undefined;
  const kept = after.filter((line) => !isLimitLine(line));
  if (proseLineCount(kept) > MAX_LINES_AFTER_SUMMARY) return undefined;
  return [...lines.slice(0, bounds.end + 1), ...kept].join("\n");
}

/**
 * Output of an agent whose JSON answer was complete before the usage limit
 * message, without that message.
 *
 * @param parse - The stage's own parser; throws when the answer is unusable
 */
export function completedJsonBeforeLimit(parse: (output: string) => unknown) {
  return (stdout: string): string | undefined => {
    const output = stdout
      .split(/\r?\n/)
      .filter((line) => !isLimitLine(line))
      .join("\n")
      .trim();
    // The answer is the last thing these agents print. Anything else after it
    // means the object may be a draft or a quote.
    if (!/(\}|```)$/.test(output)) return undefined;
    try {
      parse(output);
    } catch {
      return undefined;
    }
    return output;
  };
}
