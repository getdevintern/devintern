import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { staleCliMessage } from "../../helpers/stale-cli";

const BUILT_AT = new Date("2026-01-01T12:00:00Z");
const BEFORE_BUILD = new Date("2026-01-01T11:00:00Z");
const AFTER_BUILD = new Date("2026-01-01T13:00:00Z");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devintern-stale-cli-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, mtime: Date): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  utimesSync(file, mtime, mtime);
}

test("accepts a build newer than its sources", () => {
  write("packages/code/src/index.ts", BEFORE_BUILD);
  write("packages/utils/src/index.ts", BEFORE_BUILD);
  write("packages/code/dist/index.js", BUILT_AT);

  expect(staleCliMessage(root, {})).toBeUndefined();
});

test.each([
  ["packages/code/src", "packages/code/src/lib/nested/file.ts"],
  ["packages/workspace/src", "packages/workspace/src/index.ts"],
  ["packages/code/prompts", "packages/code/prompts/task.md"],
])("reports a newer file under %s", (input, source) => {
  write("packages/code/dist/index.js", BUILT_AT);
  write(source, AFTER_BUILD);

  const message = staleCliMessage(root, {});

  expect(message).toContain(`packages/code/dist/index.js is older than ${input}`);
  expect(message).toContain(`(newest: ${source})`);
  expect(message).toContain("bun run --filter @getdevintern/code build");
});

test("ignores installed dependencies and dot files", () => {
  write("packages/code/dist/index.js", BUILT_AT);
  write("packages/code/src/node_modules/dep/index.js", AFTER_BUILD);
  write("packages/code/src/.index.ts.swp", AFTER_BUILD);

  expect(staleCliMessage(root, {})).toBeUndefined();
});

test("leaves a missing build to the tests' own skip", () => {
  write("packages/code/src/index.ts", AFTER_BUILD);

  expect(staleCliMessage(root, {})).toBeUndefined();
});

test("can be switched off", () => {
  write("packages/code/dist/index.js", BUILT_AT);
  write("packages/code/src/index.ts", AFTER_BUILD);

  expect(staleCliMessage(root, { DEVINTERN_E2E_ALLOW_STALE_CLI: "1" })).toBeUndefined();
});
