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

  type Failure = [test: string, position?: number];
  const jest = (failures: Failure[], { passed = 3, time = "5 ms", verbose = false } = {}) =>
    [
      `FAIL src/math.test.js (${time})`,
      ...(verbose ? failures.map(([name]) => `    ✕ ${name} (${time})`) : []),
      ...failures.map(
        ([name, line = 4]) =>
          `  ● math › ${name}\n\n    expect(received).toBe(expected)\n\n      at src/math.test.js:${line}:19`,
      ),
      "",
      "Test Suites: 1 failed, 1 total",
      `Tests:       ${failures.length} failed, ${passed} passed, ${failures.length + passed} total`,
      `Time:        ${time}`,
    ].join("\n");
  const goBuild = (errors: string[]) =>
    `# example.com/pkg\n${errors.join("\n")}\nFAIL\texample.com/pkg [build failed]\nFAIL`;
  const goTest = (names: string[], time = "0.00s") =>
    `${names.map((name) => `--- FAIL: ${name} (${time})\n    a_test.go:9: wrong`).join("\n")}\n` +
    `FAIL\nFAIL\texample.com/pkg\t${time}\nFAIL`;
  const oxlint = (files: string[], line = 1) =>
    files
      .map(
        (file) =>
          `  × eslint(no-debugger): \`debugger\` statement is not allowed\n   ╭─[${file}:${line}:1]\n ${line} │ debugger;\n   ╰────\n`,
      )
      .join("\n") + `\nFound 0 warnings and ${files.length} errors.`;
  const crashed = (error: string) =>
    `FAIL src/a.test.js\n  ● Test suite failed to run\n\n    ${error}\n\nTest Suites: 1 failed, 1 total`;
  const later = { passed: 9, time: "1.2 s" };
  /** Jest 29's output for a file it cannot parse, with the explanation and stack shortened. */
  const unparsed = (details: string) =>
    [
      "FAIL src/a.test.js",
      "  ● Test suite failed to run",
      "",
      "    Jest encountered an unexpected token",
      "",
      "    Jest failed to parse a file. This happens e.g. when your code or its dependencies use non-standard JavaScript syntax.",
      "",
      "    Here's what you can do:",
      "     • If you are trying to use TypeScript, see https://jestjs.io/docs/getting-started#using-typescript",
      "",
      "    Details:",
      "",
      details,
      "",
      "      at Parser.toParseError [as raise] (node_modules/@babel/parser/src/tokenizer/index.ts:1564:19)",
      "",
      "Test Suites: 1 failed, 1 total",
      "Tests:       0 total",
    ].join("\n");
  const babel = (file: string, source: string, line = 1) =>
    unparsed(
      `    SyntaxError: /home/runner/work/a/a/src/${file}: Unexpected token (${line}:6)\n\n` +
        `    > ${line} | ${source}\n        |       ^\n      ${line + 1} |`,
    );
  const untransformed = (source: string, message: string, line = 1) =>
    unparsed(
      `    /home/runner/work/a/a/src/a.js:${line}\n    ${source}\n          ^^^^^^\n\n` +
        `    SyntaxError: ${message}`,
    );
  const IMPORT = "Cannot use import statement outside a module";
  const WRAPPER =
    '({"Object.<anonymous>":function(module,exports,require,__dirname,__filename,jest){';
  const gotestsum = (names: string[], time = "12ms") =>
    [
      `✖  pkg (${time})`,
      "",
      "=== Failed",
      ...names.map((name) => `=== FAIL: pkg ${name} (0.00s)\n    a_test.go:9: wrong`),
      "",
      `DONE 3 tests, ${names.length} failures in 0.5s`,
    ].join("\n");

  test.each([
    [
      "a second Jest test",
      jest([["adds"], ["own"]]),
      jest([["adds"]]),
      jest([["adds", 40]], later),
    ],
    ["another Jest test", jest([["own"]]), jest([["adds"]]), jest([["adds", 40]], later)],
    [
      "a verbose Jest test",
      jest([["adds"], ["own"]], { verbose: true }),
      jest([["adds"]], { verbose: true }),
      jest([["adds", 40]], { ...later, verbose: true }),
    ],
    [
      "a second Go compile error",
      goBuild(["pkg/a.go:3:2: undefined: base", "pkg/b.go:9:2: undefined: own"]),
      goBuild(["pkg/a.go:3:2: undefined: base"]),
      goBuild(["pkg/a.go:30:7: undefined: base"]),
    ],
    [
      "a Go test",
      goTest(["TestBase", "TestOwn"]),
      goTest(["TestBase"]),
      goTest(["TestBase"], "1.50s"),
    ],
    ["an Oxlint file", oxlint(["src/b.ts"]), oxlint(["src/a.ts"]), oxlint(["src/a.ts"], 7)],
    [
      "a crashed Jest suite",
      crashed("Cannot find module './own' from 'src/a.test.js'"),
      crashed("Cannot find module './base' from 'src/a.test.js'"),
      crashed("Cannot find module './base' from 'src/a.test.js'"),
    ],
    [
      "a syntax error in another file",
      babel("y.js", "const = 3;"),
      babel("x.js", "const = 3;"),
      babel("x.js", "const = 3;", 8),
    ],
    [
      "another syntax error in the same file",
      babel("x.js", "function ( {"),
      babel("x.js", "const = 3;"),
      babel("x.js", "const = 3;", 8),
    ],
    [
      "an untransformed syntax error",
      untransformed("const = 3;", "Unexpected token '='"),
      untransformed(`${WRAPPER}import a from "./b";`, IMPORT),
      untransformed('import a from "./b";', IMPORT, 8),
    ],
    [
      "a gotestsum test",
      gotestsum(["TestOwn"]),
      gotestsum(["TestBase"]),
      gotestsum(["TestBase"], "1.5s"),
    ],
  ])("%s of its own is not inherited", (_name, ours, base, inherited) => {
    expect(compare(ours, base)).toBe("different");
    expect(compare(inherited, base)).toBe("same");
  });

  test.each([
    "FAIL src/math.test.js",
    "FAIL src/math.test.js (5.2 s)\nTest Suites: 1 failed, 1 total\nTests:       1 failed, 1 total",
    goBuild([]),
    "FAIL\texample.com/pkg\t0.01s",
    "FAIL src/a.test.js\n  ● Test suite failed to run",
    "FAIL src/a.test.js\n  ● Test suite failed to run\n\n    Jest encountered an unexpected token",
    "✖  pkg (12ms)",
    // A panic in init or TestMain: gotestsum's header has no test name.
    "✖  pkg (12ms)\n\n=== Failed\n=== FAIL: pkg  (0.00s)\npanic: boom\nFAIL\tpkg\t0.01s",
    "=== FAIL: pkg  (re-run 1) (0.00s)",
  ])("a failing file or package alone is never a match: %s", (log) => {
    expect(compare(log, log)).toBe("unsure");
  });

  test("a log that states no cause is never a match", () => {
    const bare =
      'error: script "x" exited with code 1\n##[error]Process completed with exit code 1.';
    expect(compare(bare, bare)).toBe("unsure");
    expect(compare("", "")).toBe("unsure");
    expect(compareFailureCauses([], [])).toBe("unsure");
  });

  const exit = "##[error]Process completed with exit code 1.";
  const BUNDLE = "Bundle size exceeds limit by 12 kB";
  const SECRET = "Deploy step: missing secret FOO";
  const notices = [
    ["the Next.js legend", "●  (SSG)     prerendered as static HTML (uses getStaticProps)"],
    ["a Jest validation warning", "● Validation Warning:"],
    ["a Jest deprecation warning", "● Deprecation Warning:"],
    ["a Jest source map warning", "● Invalid source map:"],
    ["a Jest open handle", "  ●  TCPSERVERWRAP"],
  ];

  test.each(notices)("%s never identifies a failure", (_name, notice) => {
    expect(compare(`${notice}\n${BUNDLE}\n${exit}`, `${notice}\n${SECRET}\n${exit}`)).toBe(
      "unsure",
    );
  });

  test.each(notices)("beside %s, the real cause alone decides", (_name, notice) => {
    const real = "  ● math › adds";
    expect(compare(`${notice}\n${real}`, real)).toBe("same");
    expect(compare(`${notice}\n${real}`, `${notice}\n  ● math › own`)).toBe("different");
  });

  test.each([
    "● Validation Error:",
    "● Reporter Validation Error:",
    "● Unrecognized CLI Parameter:",
    "● Multiple configurations found:",
    "● Invalid transformer module:",
    "  ●  Cannot log after tests are done. Did you forget to wait for something async in your test?",
    '  ●  process.exit called with "1"',
  ])("a Jest error title shared by unrelated failures is never a match alone: %s", (title) => {
    expect(compare(`${title}\n${BUNDLE}`, `${title}\n${SECRET}`)).toBe("unsure");
    expect(compare(`(fail) a > b\n${title}`, "(fail) a > b")).toBe("different");
  });

  test("a top-level Jest test name identifies a failure", () => {
    expect(compare("  ● adds numbers", "  ● adds numbers")).toBe("same");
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
