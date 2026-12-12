import { expect, test } from "bun:test";

import type { PrDiffFile } from "@/lib/agent-prs";
import { BIG_FILE_LINES, OPEN_LINES_BUDGET, initiallyOpenFiles } from "@/lib/pr-diff";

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
