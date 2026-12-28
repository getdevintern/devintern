/**
 * Whether two CI jobs failed for the same reason, judged by their logs.
 *
 * A check's name proves nothing: one `verify` job runs lint, typecheck and
 * tests. So the lines that state a cause (runner error annotations, failed
 * tests, compiler and linter diagnostics, error counts) are collected from
 * both logs and must be the same ones, equally often, in any order (parallel
 * tasks interleave). Everything that varies between two runs of the same
 * failure is masked first.
 */

import type { CiJobLog } from "../code-host/ci-provider";
import { stripAnsi } from "./ci-log-excerpt";

/** `unsure` when a log states no cause; the caller must not assume a match. */
export type CauseComparison = "same" | "different" | "unsure";

/** Lines that state why a job failed, after masking. */
const CAUSE_PATTERNS = [
  // Runner annotations: tools emit them for each error they report.
  /^(##\[error\]|::error\b)/,
  // Failed tests: bun, jest/vitest, go, pytest, mocha.
  /^\s*\(fail\)/,
  /^\s*[✗✘✖×⨯]\s/,
  /^\s*(--- FAIL:|FAIL(ED)?\s)/,
  // Compiler and linter diagnostics.
  /\berror TS\d+/,
  /^error(\[\w+\])?:/i,
  /^\S+\.\w+(:#|\(#\)):?\s+(fatal )?error\b/i,
  // Totals, so one more error of a kind already present is noticed.
  /^\s*(Found )?[1-9]\d* (fail|failed|failing|failures?|errors?)\b/i,
  /^Found .*\b[1-9]\d* errors?\b/i,
  // The failing task of a monorepo runner.
  /^Failed:\s/,
];

/** Cause lines every failing job prints; they never identify a failure alone. */
const GENERIC_PATTERNS = [
  /^(##\[error\]|::error\b[^:]*::)\s*(Process completed with exit code|The operation was canceled|command .*exited \()/i,
  /^error: script ".*" (exited with|was terminated)/i,
  /^\s*(Found )?[1-9]\d* (fail|failed|failing|failures?|errors?)\b/i,
  /^Found .*\b[1-9]\d* errors?\b/i,
  /^Failed:\s/,
];

/** Mask timestamps, positions, durations, temp paths and ids; keep the message. */
function maskLine(line: string): string {
  return (
    line
      .replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "")
      .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>")
      .replace(
        /(\/private)?(\/var\/folders|\/tmp|\/home\/runner\/work\/_temp)\/[^\s'"`),;]+/g,
        "<tmp>",
      )
      .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, "<id>")
      .replace(/\b(localhost|127\.0\.0\.1):\d+/g, "$1:#")
      // `file.ts:10:2` and `file.ts(10,2)`: another change shifts positions.
      .replace(/(\.\w+):\d+(:\d+)?/g, "$1:#")
      .replace(/(\.\w+)\(\d+,\d+\)/g, "$1(#)")
      .replace(/\b\d+(\.\d+)?\s?(ms|s|m)\b/g, "<time>")
      // Warnings do not fail a job, but totals count them on the same line.
      .replace(/\b\d+ warnings?\b/gi, "# warnings")
      .trimEnd()
  );
}

/** How often each cause line occurs in a job log. */
function causeLines(log: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const raw of stripAnsi(log).split(/\r?\n/)) {
    const line = maskLine(raw);
    if (!CAUSE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function statesSpecificCause(causes: Map<string, number>): boolean {
  return [...causes.keys()].some((line) => !GENERIC_PATTERNS.some((p) => p.test(line)));
}

function sameCounts(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([line, count]) => b.get(line) === count);
}

/**
 * Compare the failed jobs of one workflow run with those of another. They
 * match only when the same jobs failed and each one for the same causes: a
 * change that adds a failure, or repairs one of several, is `different`.
 */
export function compareFailureCauses(ours: CiJobLog[], theirs: CiJobLog[]): CauseComparison {
  if (ours.length === 0 || theirs.length === 0) return "unsure";
  const theirLogs = new Map(theirs.map((job) => [job.name, job.log]));
  if (theirLogs.size !== theirs.length) return "unsure";
  if (ours.length !== theirs.length) return "different";
  let result: CauseComparison = "same";
  for (const job of ours) {
    const theirLog = theirLogs.get(job.name);
    if (theirLog === undefined) return "different";
    const ourCauses = causeLines(job.log);
    const theirCauses = causeLines(theirLog);
    if (!statesSpecificCause(ourCauses) || !statesSpecificCause(theirCauses)) result = "unsure";
    else if (!sameCounts(ourCauses, theirCauses)) return "different";
  }
  return result;
}
