import { describe, expect, test } from "bun:test";

import type { PrDiffFile } from "@/lib/agent-prs";
import { BIG_FILE_LINES, OPEN_LINES_BUDGET, initiallyOpenFiles, splitAtPaths } from "@/lib/pr-diff";

function file(path: string, additions = 1, patch: string | undefined = "@@"): PrDiffFile {
  return { path, status: "modified", additions, deletions: 0, patch };
}

function openPaths(files: PrDiffFile[]): string[] {
  return [...initiallyOpenFiles(files)];
}

test("test files start collapsed", () => {
  const paths = [
    "latest.test.ts",
    "src/view.spec.tsx",
    "test/setup.ts",
    "packages/e2e/tests/local/run.ts",
    "src/__tests__/a.ts",
  ];
  expect(openPaths(paths.map((path) => file(path)))).toEqual([]);
});

test("names that only contain test or spec stay open", () => {
  const paths = [
    "latest.ts",
    "contest/entry.ts",
    "src/tests.ts",
    "test.ts",
    "openapi.spec/readme.md",
    "src/testing/util.ts",
  ];
  expect(openPaths(paths.map((path) => file(path)))).toEqual(paths);
});

test("test files leave the line budget to source files", () => {
  const tests = Array.from({ length: 5 }, (_, i) => file(`src/${i}.test.ts`, BIG_FILE_LINES));
  const sources = Array.from({ length: 3 }, (_, i) => file(`src/${i}.ts`, BIG_FILE_LINES));
  expect(BIG_FILE_LINES * sources.length).toBeLessThanOrEqual(OPEN_LINES_BUDGET);
  expect(openPaths([...tests, ...sources])).toEqual(sources.map((source) => source.path));
});

test("a test file without a patch stays open", () => {
  const binary: PrDiffFile = {
    path: "tests/fixture.png",
    status: "added",
    additions: null,
    deletions: null,
    omitted: "binary",
  };
  expect(openPaths([binary])).toEqual([binary.path]);
});

describe("splitAtPaths", () => {
  const linked = (text: string, paths: string[]): string[] =>
    splitAtPaths(text, paths).flatMap((segment) => segment.path ?? []);

  test.each([
    "src/a.ts matches deny pattern src/**",
    "bug in src/a.ts.",
    "`src/a.ts`:12",
    "(src/a.ts:12)",
    "x,src/a.ts,y",
    "changed: src/a.ts",
  ])("links the exact path in %p", (text) => {
    expect(linked(text, ["src/a.ts"])).toEqual(["src/a.ts"]);
    expect(
      splitAtPaths(text, ["src/a.ts"])
        .map((segment) => segment.text)
        .join(""),
    ).toBe(text);
  });

  test.each([
    "lib/src/a.ts",
    "./src/a.ts",
    "src/a.tsx",
    "src/a.ts.bak",
    "src/a.ts-old",
    "src/a.ts/b",
    "src/a.ts…",
    "src/a.ts...",
    "https://example.com/src/a.ts",
    "a.ts",
    "src/axts",
    "SRC/A.TS",
  ])("leaves %p as text", (text) => {
    expect(splitAtPaths(text, ["src/a.ts"])).toEqual([{ start: 0, text }]);
  });

  test("prefers the longest path and handles special characters and repeats", () => {
    const paths = ["b (1).ts", "my b (1).ts", "app/[id]/page.tsx", "$x.ts"];
    expect(linked("my b (1).ts, app/[id]/page.tsx, $x.ts, $x.ts", paths)).toEqual([
      "my b (1).ts",
      "app/[id]/page.tsx",
      "$x.ts",
      "$x.ts",
    ]);
  });
});
