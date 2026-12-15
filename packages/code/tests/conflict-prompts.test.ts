import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { setSandboxOverride } from "../src/lib/agent/sandbox";
import {
  buildHookFixPrompt,
  buildReplayedResolutionFixPrompt,
} from "../src/lib/review/conflict-prompts";
import {
  HOOK_ERROR_EXCERPT_BUDGET,
  hookErrorExcerpt,
  withHookOutputFile,
} from "../src/lib/review/hook-output-excerpt";

const passing = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `@getdevintern/code:test: (pass) case ${i} [0.10ms]`);

/** A turbo + lefthook run whose failure is far above the closing summary. */
function longHookOutput(failure: string[]): string {
  return [
    ...passing(200),
    ...failure.map((line) => `@getdevintern/code:test: ${line}`),
    ...passing(200),
    "@getdevintern/code:test:  1 fail",
    "@getdevintern/code#test: command (/repo/packages/code) bun run test exited (1)",
    ...Array.from({ length: 60 }, (_, i) => `  summary line ${i} ${"-".repeat(40)}`),
    " Tasks:    11 successful, 12 total",
    "Failed:    @getdevintern/code#test",
    "summary: (done in 212.04 seconds)",
    "🥊 test (212.01 seconds)",
  ].join("\n");
}

const bunFailure = [
  "error: expect(received).toContain(expected)",
  'Expected to contain: "MARK"',
  'Received: "nothing"',
  "      at <anonymous> (/repo/packages/code/tests/marker.test.ts:12:20)",
  "(fail) markers > keeps the marker [1.20ms]",
];

describe("hook-fix prompts", () => {
  const hookError = longHookOutput(bunFailure);
  const prompts = {
    "pre-push": buildHookFixPrompt({ branch: "feature/x", hookError }),
    "pre-commit": buildReplayedResolutionFixPrompt({
      baseRef: "main",
      branch: "feature/x",
      hookError,
    }),
  };

  for (const [hook, prompt] of Object.entries(prompts)) {
    test(`${hook} prompt keeps a failure that precedes a long summary`, () => {
      expect(prompt).toContain("(fail) markers > keeps the marker");
      expect(prompt).toContain("error: expect(received).toContain(expected)");
      expect(prompt).toContain('Expected to contain: "MARK"');
      expect(prompt).toContain("marker.test.ts:12:20");
      expect(prompt).toContain("🥊 test (212.01 seconds)");
      expect(prompt).toContain(`<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: ${hook} hook output -->`);
    });
  }

  test("names the full output file only when there is one", () => {
    const prompt = buildHookFixPrompt({
      branch: "feature/x",
      hookError,
      hookOutputPath: "/tmp/out/hook-output.log",
    });
    expect(prompt).toContain("`/tmp/out/hook-output.log`");
    expect(prompts["pre-push"]).not.toContain("full hook output is saved");
  });
});

describe("hookErrorExcerpt", () => {
  test("keeps only the tail when nothing looks like a failure", () => {
    const output = `  ${"abcdefghij\n".repeat(1000)}  `;
    expect(hookErrorExcerpt(output)).toBe(`…${output.trim().slice(-1500)}`);
    expect(hookErrorExcerpt("  short output\n")).toBe("short output");
  });

  test.each([
    "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "  × typescript-eslint(no-explicit-any): Unexpected any.",
    "  12:3  error  'x' is defined but never used  no-unused-vars",
    "✗ renders the page",
    "FAIL src/app.test.ts",
    "@devintern/pm#lint: command (/repo/packages/pm) bun run lint exited (2)",
  ])("keeps an early failing line: %s", (line) => {
    expect(hookErrorExcerpt(longHookOutput([line]))).toContain(line);
  });

  // Copied from piped `oxlint` runs: the default report, and the one-line
  // report it prints when it detects a coding agent.
  test.each([
    [
      "default",
      [
        "  x eslint(no-debugger): `debugger` statement is not allowed",
        "   ,-[a.ts:1:1]",
        " 1 | debugger;",
        "   : ^^^^^^^^^",
        "   `----",
        "  help: Remove the debugger statement",
      ],
    ],
    [
      "one-line",
      [
        "a.ts:1:1: error eslint(no-debugger): `debugger` statement is not allowed help: Remove the debugger statement",
      ],
    ],
  ])("keeps an early piped oxlint diagnostic (%s format)", (_format, diagnostic) => {
    const excerpt = hookErrorExcerpt(longHookOutput(diagnostic));
    for (const line of diagnostic) expect(excerpt).toContain(line);
  });

  test("strips terminal colors before matching", () => {
    const excerpt = hookErrorExcerpt(longHookOutput(["\u001b[31m(fail)\u001b[0m colored"]));
    expect(excerpt).toContain("(fail) colored");
  });

  test("stays within the budget and prefers test failures over logged errors", () => {
    const noise = Array.from({ length: 500 }, (_, i) => `error: expected log ${i}`);
    const failures = Array.from({ length: 20 }, (_, i) => `(fail) broken case ${i}`);
    const excerpt = hookErrorExcerpt(longHookOutput([...noise, ...failures]));
    expect(excerpt.length).toBeLessThanOrEqual(HOOK_ERROR_EXCERPT_BUDGET);
    for (const failure of failures) expect(excerpt).toContain(failure);
  });

  test("stays within the budget with many huge failing lines", () => {
    const huge = Array.from({ length: 100 }, (_, i) => `(fail) ${i} ${"x".repeat(5000)}`);
    const excerpt = hookErrorExcerpt(longHookOutput(huge));
    expect(excerpt.length).toBeLessThanOrEqual(HOOK_ERROR_EXCERPT_BUDGET);
    expect(excerpt).toContain("(fail) 0 ");
  });
});

describe("withHookOutputFile", () => {
  test("exposes the full output while the callback runs, then removes it", async () => {
    const output = longHookOutput(bunFailure);
    const path = await withHookOutputFile(output, async (file) => {
      expect(readFileSync(file as string, "utf8")).toBe(output);
      return file as string;
    });
    expect(existsSync(path)).toBe(false);
  });

  test("offers no file under the docker sandbox, which cannot read it", async () => {
    setSandboxOverride("docker");
    try {
      expect(await withHookOutputFile("output", async (file) => file)).toBeUndefined();
    } finally {
      setSandboxOverride(undefined);
    }
  });
});
