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

/** Remove terminal escape sequences from a raw CI log. */
export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_PATTERN, "");
}

/**
 * Strip ANSI codes and reduce raw CI logs to the failure-relevant lines.
 *
 * Error lines are located across the WHOLE log (an error at the top of a
 * multi-thousand-line build log is still the root cause) and kept with
 * surrounding context, together with an always-included tail window. The
 * result is capped at {@value LOG_MAX_CHARS} chars so the agent's context
 * cannot be blown by a multi-megabyte build log.
 *
 * A log that fits is returned as is. When it does not fit, long runs (4+) of
 * consecutive `(fail)`/`(pass)`/`(skip)` summary lines (bun test's end-of-run
 * list) collapse to the first line plus a `... N more (fail) lines` marker,
 * then whole lines are kept from the START (the first error blocks, ~75% of
 * the budget) and the END (final counts and exit code, ~25%), with a `...`
 * line marking the gap. Lines are never cut in half.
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

  const clean = stripAnsi(raw).replace(/\r\n/g, "\n");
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
  const full = renderKept(lines, keptIndices, false).join("\n");
  if (full.length <= maxChars) {
    return full.trim() ? full : null;
  }

  // Over budget: collapse summary runs, then keep the start AND the end.
  const items = renderKept(lines, keptIndices, true);
  if (keptIndices[0] > 0) {
    items.unshift("...");
  }
  const excerpt = fitHeadAndTail(items, maxChars) ?? `...\n${items.join("\n").slice(-maxChars)}`;
  return excerpt.trim() ? excerpt : null;
}

/** Runs at least this long of one summary-line kind are collapsed when over budget. */
const MIN_COLLAPSE_RUN = 4;
/** Share of `maxChars` reserved for the tail (final counts, exit code). */
const TAIL_BUDGET_SHARE = 0.25;

/** Summary-line kind (`(fail)`, `(pass)`, `(skip)`) ignoring a leading timestamp, or null. */
function summaryKind(line: string): string | null {
  const match = /^(?:\d{4}-\d{2}-\d{2}T\S+\s+)?\((fail|pass|skip|todo)\)\s/.exec(line);
  return match ? `(${match[1]})` : null;
}

/** Join kept lines with `...` gaps; optionally collapse long runs of summary lines. */
function renderKept(lines: string[], indices: number[], collapse: boolean): string[] {
  const out: string[] = [];
  let previous = -2;
  let i = 0;
  while (i < indices.length) {
    const index = indices[i];
    if (index !== previous + 1 && out.length > 0) {
      out.push("...");
    }
    out.push(lines[index]);
    previous = index;
    const kind = collapse ? summaryKind(lines[index]) : null;
    if (kind) {
      let end = i;
      while (
        end + 1 < indices.length &&
        indices[end + 1] === indices[end] + 1 &&
        summaryKind(lines[indices[end + 1]]) === kind
      ) {
        end++;
      }
      const runLength = end - i + 1;
      if (runLength >= MIN_COLLAPSE_RUN) {
        out.push(`... ${runLength - 1} more ${kind} lines`);
        previous = indices[end];
        i = end;
      }
    }
    i++;
  }
  return out;
}

/** Fit whole lines from the start and the end into `maxChars`; null when nothing fits. */
function fitHeadAndTail(items: string[], maxChars: number): string | null {
  const tailBudget = Math.floor(maxChars * TAIL_BUDGET_SHARE);
  let tailStart = items.length;
  let tailLen = 0;
  while (tailStart > 0) {
    const cost = items[tailStart - 1].length + (tailLen > 0 ? 1 : 0);
    if (tailLen + cost > tailBudget) {
      break;
    }
    tailLen += cost;
    tailStart--;
  }
  const separatorLength = "\n...\n".length;
  let headEnd = 0;
  let headLen = 0;
  const headBudget = maxChars - tailLen - separatorLength;
  while (headEnd < tailStart) {
    const cost = items[headEnd].length + (headEnd > 0 ? 1 : 0);
    if (headLen + cost > headBudget) {
      break;
    }
    headLen += cost;
    headEnd++;
  }
  const head = items.slice(0, headEnd);
  const tail = items.slice(tailStart);
  if (head.length === 0 && tail.length === 0) {
    return null;
  }
  if (headEnd >= tailStart) {
    return [...head, ...tail].join("\n");
  }
  // Drop gap markers at the seam; the separator already provides one.
  while (head.at(-1) === "...") {
    head.pop();
  }
  if (tail[0] === "...") {
    tail.shift();
  }
  return [...head, "...", ...tail].join("\n");
}
