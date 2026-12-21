/**
 * CI log excerpting for repair prompts: strip terminal escapes from raw
 * provider job logs and keep the error-relevant lines plus the tail, capped
 * so a multi-megabyte build log cannot blow the agent's context.
 */

/** Log excerpt limits: raw CI logs can be megabytes. */
const LOG_MAX_LINES = 200;
const LOG_CONTEXT_LINES = 5;
const LOG_MAX_CHARS = 16_000;

/** ANSI escape sequences (colors/cursor control) polluting CI logs. */
const ANSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][0-9;]*[A-Za-z]/g;

/**
 * Strip ANSI codes and reduce raw CI logs to the failure-relevant tail.
 *
 * Error lines are located across the WHOLE log (an error at the top of a
 * multi-thousand-line build log is still the root cause) and kept with
 * surrounding context, together with an always-included tail window. The
 * result is capped at {@value LOG_MAX_CHARS} chars so the agent's context
 * cannot be blown by a multi-megabyte build log.
 *
 * @param raw - Raw job-log text (may be empty/null)
 * @param options - Line/char limits (overridable for tests)
 * @returns Truncated excerpt, or `null` when there is nothing to show
 */
export function truncateCiLogs(
  raw: string | null | undefined,
  options: {
    maxLines?: number;
    contextLines?: number;
    maxChars?: number;
  } = {},
): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  const maxLines = options.maxLines ?? LOG_MAX_LINES;
  const contextLines = options.contextLines ?? LOG_CONTEXT_LINES;
  const maxChars = options.maxChars ?? LOG_MAX_CHARS;

  const clean = raw.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");

  const errorPattern =
    /(##\[error\])|(\berror\b)|(\bfail(ed|ure|ing)?\b)|(exception)|(assertion)|(✗)|(✘)|(exit code [1-9])/i;
  const keep = new Set<number>();
  const tailStart = Math.max(0, lines.length - Math.min(maxLines, 60));
  for (let i = tailStart; i < lines.length; i++) {
    keep.add(i);
  }
  for (let i = 0; i < lines.length; i++) {
    if (!errorPattern.test(lines[i])) {
      continue;
    }
    for (
      let j = Math.max(0, i - contextLines);
      j <= Math.min(lines.length - 1, i + contextLines);
      j++
    ) {
      keep.add(j);
    }
  }

  const keptIndices = [...keep].sort((a, b) => a - b);
  const parts: string[] = [];
  let previous = -2;
  for (const index of keptIndices) {
    if (index !== previous + 1 && parts.length > 0) {
      parts.push("...");
    }
    parts.push(lines[index]);
    previous = index;
  }
  let excerpt = parts.join("\n");

  if (excerpt.length > maxChars) {
    excerpt = `...\n${excerpt.slice(-maxChars)}`;
  }
  return excerpt.trim() ? excerpt : null;
}
