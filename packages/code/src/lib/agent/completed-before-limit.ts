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
import { classifyLines, parseImplementationOutcome } from "./implementation-outcome";
import { SUGGESTIONS_END, SUGGESTIONS_START } from "./run-suggestions";

/**
 * Most non-blank stderr lines that may follow the result, limit messages aside.
 * Harnesses such as opencode print assistant text on stdout and one line or so
 * per tool call on stderr, so a few lines here already mean the agent kept
 * working.
 */
const MAX_STDERR_LINES_AFTER_RESULT = 3;

/** Standard error received after the stdout character at `offset` had arrived. */
export type StderrAfter = (stdoutOffset: number) => string;

const ANSI_ESCAPE = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-?]*[ -/]*[@-~]`, "g");

/** Whether stderr shows the agent doing more than report the limit. */
function workContinuedOnStderr(stderr: string): boolean {
  const lines = stderr
    .split(/\r?\n/)
    .filter((line) => line.replace(ANSI_ESCAPE, "").trim() && !isLimitLine(line));
  return lines.length > MAX_STDERR_LINES_AFTER_RESULT;
}

/** A line of the prompt's summary template: an echoed prompt is not a report. */
const TEMPLATE_LINE = "Explain the problem and the resulting behavior.";

/** Wording the detector trusts anywhere in a line, so prose containing it matches too. */
const LOOSE_ERROR_PHRASE =
  /\b(?:last error|provider (?:error|response)|response status|returned (?:an? )?(?:error|status)|request failed)\b/gi;

/** Providers do not speak in the first person; an agent that keeps working does. */
const FIRST_PERSON = /\b(?:I|I['’](?:ll|m|ve|d)|let me|let['’]s)\b/i;

/**
 * Whether a line is the harness's limit message. Stricter than the detector:
 * accepting prose here would deliver unfinished work, while missing a real
 * message only defers the run.
 */
function isLimitLine(line: string): boolean {
  if (FIRST_PERSON.test(line)) return false;
  return detectUsageLimit(line.replace(LOOSE_ERROR_PHRASE, "-"), "").limited;
}

/** A reset time printed on its own line, under the limit message. */
const RESET_LINE = /^resets?\s+(?:at\s+|in\s+)?[0-9]/i;

/**
 * Whether `lines` hold only what may follow a finished summary: blank lines,
 * the outcome marker, closed suggestions blocks, and limit and reset lines.
 * Any other text, even one line, reads as work that continued.
 */
function onlyClosingLines(lines: readonly string[]): boolean {
  let inSuggestions = false;
  for (const line of lines) {
    const trimmed = line.replace(ANSI_ESCAPE, "").trim();
    if (inSuggestions) inSuggestions = trimmed !== SUGGESTIONS_END;
    else if (trimmed === SUGGESTIONS_START) inSuggestions = true;
    else if (
      trimmed &&
      !isLimitLine(line) &&
      !RESET_LINE.test(trimmed) &&
      !parseImplementationOutcome(trimmed)
    ) {
      return false;
    }
  }
  return !inSuggestions;
}

/** Offset in `stdout` just past the text of its line `index`, whatever the line endings. */
function lineEndOffset(stdout: string, lines: readonly string[], index: number): number {
  let start = 0;
  for (let i = 0; i < index; i++) start = stdout.indexOf("\n", start) + 1;
  return start + lines[index].trimEnd().length;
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

function hasReportBody(lines: readonly string[], bounds: { start: number; end: number }): boolean {
  const body = lines.slice(bounds.start + 1, bounds.end);
  return body.join("").trim() !== "" && !body.some((line) => line.trim() === TEMPLATE_LINE);
}

/** Whether stdout holds a complete implementation summary, closing marker included. */
export function hasCompleteSummary(stdout: string): boolean {
  const lines = stdout.split(/\r?\n/);
  const bounds = finalSummaryBounds(lines);
  return bounds !== undefined && hasReportBody(lines, bounds);
}

/**
 * A check for whether stdout ends with a JSON answer the stage's parser
 * accepts. Text may follow the answer unless it reports a usage limit.
 *
 * @param parse - The stage's own parser; throws when the answer is unusable
 */
export function hasCompleteJson(parse: (output: string) => unknown) {
  return (stdout: string): boolean => {
    const lines = stdout.split(/\r?\n/);
    let end = lines.length;
    while (end > 0 && !/(?:\}|```)\s*$/.test(lines[end - 1])) end--;
    if (end === 0 || detectUsageLimit(lines.slice(end).join("\n"), "").limited) return false;
    const answer = trailingJsonAnswer(lines.slice(0, end).join("\n").trimEnd());
    if (answer === undefined) return false;
    try {
      parse(answer);
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * Output of an agent whose final summary block was complete before the usage
 * limit message, without that message.
 *
 * @param stdout - Captured standard output
 * @param stderr - Captured standard error (the message may be printed here)
 * @param stderrAfter - Standard error that arrived after a point in stdout
 */
export function completedSummaryBeforeLimit(
  stdout: string,
  stderr: string,
  stderrAfter: StderrAfter = () => "",
): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const bounds = finalSummaryBounds(lines);
  if (!bounds || !hasReportBody(lines, bounds)) return undefined;
  const after = lines.slice(bounds.end + 1);
  // A limit phrase inside the summary itself (a report about usage limits) is
  // not the harness's message.
  if (!detectUsageLimit(after.join("\n"), stderr).limited) return undefined;
  if (!onlyClosingLines(after)) return undefined;
  const kept = after.filter((line) => !isLimitLine(line));
  if (workContinuedOnStderr(stderrAfter(lineEndOffset(stdout, lines, bounds.end)))) {
    return undefined;
  }
  return [...lines.slice(0, bounds.end + 1), ...kept].join("\n");
}

function isJsonObjectText(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** A provider's error envelope printed as one JSON line. */
function isJsonErrorLine(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return false;
    return "error" in value || ("type" in value && value.type === "error");
  } catch {
    return false;
  }
}

/**
 * Whether a trailing line is a limit message. A line that could belong to the
 * answer (JSON, whole or cut off) is not, whatever phrases it contains.
 */
function isTrailingLimitLine(line: string): boolean {
  if (!isLimitLine(line)) return false;
  const trimmed = line.trim();
  return !/^[{["]/.test(trimmed) || isJsonErrorLine(trimmed);
}

/**
 * The closing fenced block or bare JSON object that `text` ends with, or
 * undefined when it does not end with a complete one. For a bare object this is
 * the outermost one, so the last item of a truncated answer stays an item.
 */
function trailingJsonAnswer(text: string): string | undefined {
  if (text.endsWith("```")) {
    const fences = [...text.matchAll(/^[ \t]*```.*$/gm)];
    const opening = fences.at(-2);
    if (!opening || fences.length % 2 !== 0) return undefined;
    const block = text.slice(opening.index);
    const body = block.slice(opening[0].length, block.lastIndexOf("```"));
    return isJsonObjectText(body) ? block : undefined;
  }
  if (!text.endsWith("}")) return undefined;
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    const candidate = text.slice(start);
    if (isJsonObjectText(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The JSON answer of an agent that printed it in full before the usage limit
 * message. The answer is returned exactly as printed: only limit messages after
 * its end are dropped, and the limit must show up there or on stderr, since a
 * limit phrase inside the answer is part of the answer.
 *
 * @param parse - The stage's own parser; throws when the answer is unusable
 */
export function completedJsonBeforeLimit(parse: (output: string) => unknown) {
  return (
    stdout: string,
    stderr: string,
    stderrAfter: StderrAfter = () => "",
  ): string | undefined => {
    const lines = stdout.split(/\r?\n/);
    let end = lines.length;
    while (end > 0 && (!lines[end - 1].trim() || isTrailingLimitLine(lines[end - 1]))) end--;
    if (!detectUsageLimit(lines.slice(end).join("\n"), stderr).limited) return undefined;
    // The answer is the last thing these agents print. Anything else after it
    // means the object may be a draft or a quote.
    const answer = trailingJsonAnswer(lines.slice(0, end).join("\n").trimEnd());
    if (answer === undefined) return undefined;
    if (workContinuedOnStderr(stderrAfter(lineEndOffset(stdout, lines, end - 1)))) return undefined;
    try {
      parse(answer);
    } catch {
      return undefined;
    }
    return answer;
  };
}
