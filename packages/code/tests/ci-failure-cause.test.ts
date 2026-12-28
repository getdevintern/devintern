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

const eslint = (file: string, row: string, total = "1 problem (1 error, 0 warnings)") =>
  `/home/runner/work/a/a/${file}\n${row}\n\n✖ ${total}\n\nerror: script "lint" exited with code 1`;
const cargoTest = (name: string) =>
  `running 2 tests\ntest a::ok ... ok\ntest ${name} ... FAILED\n\nfailures:\n    ${name}\n\n` +
  "test result: FAILED. 1 passed; 1 failed; 0 ignored; finished in 0.00s\n\n" +
  "error: test failed, to rerun pass `--lib`";
const rustc = (position: string, message = "error[E0308]: mismatched types") =>
  `warning: unused\n --> src/w.rs:1:1\n\n${message}\n${position}\n  |\n\n` +
  "error: could not compile `a` (lib) due to 1 previous error; 1 warning emitted";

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

  const UNUSED = "  3:5  error  'x' is never used  no-unused-vars";
  test.each([
    [
      "ESLint errors",
      eslint("a.ts", UNUSED),
      eslint("b.ts", "  3:5  error  Unexpected any  no-explicit-any"),
    ],
    ["ESLint files", eslint("a.ts", UNUSED), eslint("b.ts", UNUSED)],
    ["cargo tests", cargoTest("mine::own"), cargoTest("other::x")],
    [
      "rustc errors",
      rustc(" --> src/a.rs:3:5"),
      rustc(" --> src/a.rs:3:5", "error[E0425]: no `x`"),
    ],
    ["rustc files", rustc(" --> src/a.rs:3:5"), rustc(" --> src/b.rs:3:5")],
  ])("equal totals do not hide different %s", (_name, ours, theirs) => {
    expect(compare(ours, theirs)).toBe("different");
    expect(compare(ours, ours)).toBe("same");
  });

  test("moved positions, column padding and warnings do not change a diagnostic", () => {
    const padded =
      "  13:5   error    'x' is never used  no-unused-vars\n  14:15  warning  Long  max-len";
    expect(
      compare(eslint("a.ts", UNUSED), eslint("a.ts", padded, "2 problems (1 error, 1 warning)")),
    ).toBe("same");
    expect(compare(rustc(" --> src/a.rs:3:5"), rustc("   --> src/a.rs:103:5"))).toBe("same");
  });

  test.each([
    "✖ 1 problem (1 error, 0 warnings)",
    "error: test failed, to rerun pass `--lib`",
    "error: doctest failed, to rerun pass `--doc`",
    "error: 2 targets failed:",
    "error: could not compile `a` (lib) due to 1 previous error",
    `some other output\n${UNUSED}`,
  ])("a total or a diagnostic without its file is never a match: %s", (log) => {
    expect(compare(log, log)).toBe("unsure");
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
