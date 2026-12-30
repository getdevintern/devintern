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
  /^\s*[✕✗✘✖×⨯]\s/,
  // A Jest title has one space after the bullet. Two mark the Next.js route
  // legend and Jest's open handles. Its warnings and console dump fail nothing.
  /^\s*● (?!\s|Console$|(Validation|Deprecation) Warning:|Invalid source map:)/,
  // The exceptions with two spaces, which do fail the run.
  /^\s*●  (Cannot log after tests are done|process\.exit called with)/,
  /^\s*(--- FAIL:|FAIL(ED)?\s)/,
  /^=== FAIL: /, // gotestsum
  /^test .+ \.\.\. FAILED$/, // cargo
  // Compiler and linter diagnostics.
  /\berror TS\d+/,
  /^error(\[\w+\])?:/i,
  /^\S+\.\w+(:#|\(#\)):?\s+(fatal )?error\b/i,
  // Go's compiler and vet print no "error".
  /^(vet: )?\S+\.go:#:?\s/,
  // Totals, so one more error of a kind already present is noticed.
  /^\s*(Found )?[1-9]\d* (fail|failed|failing|failures?|errors?)\b/i,
  /^Found .*\b[1-9]\d* errors?\b/i,
  /^\s*(Test Suites|Test Files|Tests):?\s+[1-9]\d* failed\b/, // jest, vitest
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
  /^\s*(Test Suites|Test Files|Tests):?\s+[1-9]\d* failed\b/,
  // A failing file or package, not what failed in it (vitest adds ` > test`).
  /^\s*FAIL\s(?!.* > |.*::)/,
  // gotestsum's failing package, two spaces after the glyph.
  /^\s*✖\s{2}\S+$/,
  // Its header without a test name: the package failed outside any test.
  /^=== FAIL: \S+(\s+\(re-run \d+\))?$/,
  // Jest's crashed suite; the error under it is what identifies it.
  /^\s*● Test suite failed to run$/,
  // Jest titles that unrelated failures share.
  /^\s*● ((Reporter )?Validation Error|Unrecognized CLI Parameters?|Multiple configurations found|Invalid [a-z ]+ (value|module)):$/,
  /^\s*●  (Cannot log after tests are done|process\.exit called with)/,
  // ESLint's total, and cargo's closing lines.
  /^\s*[✗✘✖×⨯]\s+# problems/,
  /^error: (test|doctest|test run) failed\b/,
  /^error: (\d+ targets? failed|aborting due to|could not compile)\b/,
  // An ESLint row whose file is unknown.
  /^#:# error /,
];

/**
 * Lines that need the line above them to identify a failure: an ESLint row
 * (`  3:5  error  message  rule`) its file, a rustc position (`  --> a.rs:3:5`)
 * its error message.
 */
const ESLINT_ROW = /^\s+\d+:\d+(?=\s+error\s)/;
const RUSTC_POSITION = /^\s+-->\s/;

/**
 * Lines that need one below them: an Oxlint message its `╭─[file:3:5]`
 * position, Jest's crashed suite the error it prints next.
 */
const OXLINT_MESSAGE = /^\s*×\s/;
const OXLINT_POSITION = /^\s*╭─\[/;
const JEST_SUITE_ERROR = /^\s*● Test suite failed to run$/;

/**
 * For a file it cannot parse, Jest prints the same explanation every time; the
 * error is between `Details:` and the stack trace.
 */
const JEST_UNPARSED = /^\s*Jest encountered an unexpected token$/;
const JEST_DETAILS = /^\s*Details:$/;
const JEST_DETAILS_END = /^\s+at\s|^\s*●|^(Test Suites:|Tests:|FAIL\s|PASS\s)/;
/** Carets and the unmarked context lines of a code frame. */
const CODE_FRAME_NOISE = /^[\s|^]*$|^\s*\d+ \|/;
/** The number of the marked line in a code frame. */
const CODE_FRAME_NUMBER = /^>\s*\d+ \|/;

/** Jest puts this before the source of line 1 when nothing transforms the file. */
const JEST_WRAPPER = /^\(\{"Object\.<anonymous>":function\([^)]*\)\{/;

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
      // Babel's `Unexpected token (3:5)`.
      .replace(/\(\d+:\d+\)/g, "(#)")
      .replace(/\b\d+(\.\d+)?\s?(ms|s|m)\b/g, "<time>")
      // Warnings do not fail a job, but totals count them on the same line.
      .replace(/\b\d+ warnings?\b/gi, "# warnings")
      .replace(/\b\d+ problems?(?= \()/g, "# problems")
      // Passed and total counts grow with every test a change adds.
      .replace(/^(\s*(Test Suites|Test Files|Tests):?\s+\d+ failed)\b.*/, "$1")
      .trimEnd()
      // Jest and go print a duration on some runs only.
      .replace(/\s*[([]<time>[)\]]$/, "")
  );
}

/** The file or error message that indented lines after `line` belong to. */
function headingAfter(line: string, heading: string | undefined): string | undefined {
  if (/^\s+\S/.test(line)) return heading;
  return /^error\b|^\S.*\.\w+$/.test(line) ? line : undefined;
}

/** The cause a line states, if any; an indented diagnostic includes its heading. */
function causeOf(line: string, heading: string | undefined): string | undefined {
  if (ESLINT_ROW.test(line)) {
    const row = line.replace(ESLINT_ROW, "#:#").replace(/\s+/g, " ");
    return heading ? `${heading} ${row}` : row;
  }
  if (heading?.startsWith("error") && RUSTC_POSITION.test(line)) {
    return `${heading} ${line.trim()}`;
  }
  return CAUSE_PATTERNS.some((pattern) => pattern.test(line)) ? line : undefined;
}

/** The line still waiting for its second half after `line`, if any. */
function openAfter(line: string, open: string | undefined): string | undefined {
  if (OXLINT_MESSAGE.test(line) || JEST_SUITE_ERROR.test(line)) return line.trim();
  // A blank line, or the rest of a wrapped Oxlint message.
  return line === "" || /^\s+│/.test(line) ? open : undefined;
}

/** The cause `line` completes, if it is the second half of `open`. */
function completedCause(line: string, open: string | undefined): string | undefined {
  if (open === undefined || line === "") return undefined;
  if (OXLINT_MESSAGE.test(open) && !OXLINT_POSITION.test(line)) return undefined;
  if (JEST_UNPARSED.test(line)) return undefined;
  return `${open} ${line.trim()}`;
}

/**
 * One cause for each file Jest could not parse: the error and the marked source
 * lines. A suite whose details are missing states none.
 */
function jestParseErrors(lines: string[]): string[] {
  const causes: string[] = [];
  let step: "explanation" | "details" | undefined;
  let error: string[] = [];
  const close = () => {
    if (error.length > 0) causes.push(`● Test suite failed to run ${error.join(" ")}`);
    step = undefined;
    error = [];
  };
  for (const line of lines) {
    if (step === "details" && JEST_DETAILS_END.test(line)) close();
    if (JEST_UNPARSED.test(line)) {
      close();
      step = "explanation";
    } else if (step === "explanation" && JEST_DETAILS.test(line)) {
      step = "details";
    } else if (step === "details" && !CODE_FRAME_NOISE.test(line)) {
      error.push(line.trim().replace(CODE_FRAME_NUMBER, "> |").replace(JEST_WRAPPER, ""));
    }
  }
  close();
  return causes;
}

/** How often each cause line occurs in a job log. */
function causeLines(log: string): Map<string, number> {
  const counts = new Map<string, number>();
  const count = (cause: string | undefined) => {
    if (cause !== undefined) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  };
  let heading: string | undefined;
  let open: string | undefined;
  const lines = stripAnsi(log).split(/\r?\n/).map(maskLine);
  for (const line of lines) {
    heading = headingAfter(line, heading);
    count(causeOf(line, heading));
    count(completedCause(line, open));
    open = openAfter(line, open);
  }
  for (const cause of jestParseErrors(lines)) count(cause);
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
