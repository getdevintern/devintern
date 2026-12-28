/** Comparing the causes two CI job logs state. */
import { describe, expect, test } from "bun:test";

import { compareFailureCauses } from "../src/lib/acquirers/ci-failure-cause";

const job = (log: string, name = "verify") => [{ name, log }];
const compare = (ours: string, theirs: string) => compareFailureCauses(job(ours), job(theirs));

/** Shortened from the two runs of 2026-12-28 that this comparison was written for. */
const MAIN = `2026-12-28T15:51:47.4240969Z ##[error]command (/home/runner/work/a/a/packages/code) bun run lint exited (1)
2026-12-28T15:51:47.4345969Z ##[warning]src/lib/a.ts:208:9: Prefer String#startsWith.
2026-12-28T15:51:47.4350000Z ##[error]src/lib/state/worker-state.ts:1004:2: File has too many lines (1004).
2026-12-28T15:51:47.4397325Z Found 33 warnings and 1 error.
2026-12-28T15:51:47.4398159Z error: script "lint" exited with code 1
2026-12-28T15:51:47.4399378Z Failed:    @getdevintern/code#lint
2026-12-28T15:51:47.4419147Z ##[error]Process completed with exit code 1.`;
const PR = `2026-12-28T15:55:02.1000000Z Found 0 warnings and 0 errors.
2026-12-28T15:55:02.1240969Z ##[error]src/lib/state/worker-state.ts:1004:2: File has too many lines (1004).
2026-12-28T15:55:02.1345969Z ##[warning]src/lib/b.ts:1:9: Prefer String#startsWith.
2026-12-28T15:55:02.2240969Z ##[error]command (/home/runner/work/a/a/packages/code) bun run lint exited (1)
2026-12-28T15:55:02.4397325Z Found 34 warnings and 1 error.
2026-12-28T15:55:02.4398159Z error: script "lint" exited with code 1
2026-12-28T15:55:02.4399378Z Failed:    @getdevintern/code#lint
2026-12-28T15:55:02.4419147Z ##[error]Process completed with exit code 1.`;

describe("compareFailureCauses", () => {
  test("the same failure matches in any order, with other times and warnings", () => {
    expect(compare(PR, MAIN)).toBe("same");
  });

  test.each([
    ["durations", "(fail) a > b [12.5ms]", "(fail) a > b [1.25s]"],
    ["positions", "src/a.ts(3,5): error TS2322: Nope.", "src/a.ts(9,1): error TS2322: Nope."],
    ["temp paths", "error: no /tmp/x-1a/f", "error: no /tmp/x-2b/f"],
    ["commit ids", "error: bad object 1a2b3c4d5e", "error: bad object 9f8e7d6c5b"],
    ["colors", "\x1b[31m(fail)\x1b[0m a > b", "(fail) a > b"],
  ])("ignores %s", (_name, ours, theirs) => {
    expect(compare(ours, theirs)).toBe("same");
  });

  test.each([
    ["another file", PR.replaceAll("worker-state.ts", "other.ts")],
    ["another size", PR.replaceAll("1004", "1010")],
    ["one more error", `${PR}\n(fail) mine > breaks [1ms]`],
    ["the same error twice", `${PR}\n${PR.split("\n")[1]}`],
    ["one error fewer", "(fail) a > b"],
  ])("tells %s apart", (_name, ours) => {
    expect(compare(ours, MAIN)).toBe("different");
  });

  test("a log that states no cause is never a match", () => {
    const bare =
      'error: script "x" exited with code 1\n##[error]Process completed with exit code 1.';
    expect(compare(bare, bare)).toBe("unsure");
    expect(compare("", "")).toBe("unsure");
    expect(compareFailureCauses([], [])).toBe("unsure");
  });

  test("the failed jobs must be the same ones", () => {
    const fail = "(fail) a > b";
    expect(compareFailureCauses(job(fail, "linux"), job(fail, "mac"))).toBe("different");
    const both = [...job(fail, "linux"), ...job(fail, "mac")];
    expect(compareFailureCauses(both, job(fail, "linux"))).toBe("different");
    expect(compareFailureCauses(both, [...both].reverse())).toBe("same");
    expect(compareFailureCauses(job(fail), [...job(fail), ...job(fail)])).toBe("unsure");
  });
});
