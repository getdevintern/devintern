import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "fs";
import os, { tmpdir } from "os";
import { dirname, join } from "path";

import { defaultOutputDir } from "@devintern/agent-harness";
import { ensureOutputDir, resolveOutputDir, taskOutputDir } from "../src/lib/config/output-dir";

let root: string;
const savedOut = process.env.DEVINTERN_OUTPUT_DIR;
const realTmpdir = Object.getOwnPropertyDescriptor(os, "tmpdir")!;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "output-dir-test-"));
  // The real per-user directory belongs to a live worker's running tasks, so
  // resolve it under this test's own root and refuse to run if that fails.
  // Bun cannot spyOn this accessor, and TMPDIR stops working once any test
  // file replaces process.env.
  Object.defineProperty(os, "tmpdir", { configurable: true, value: () => root });
  delete process.env.DEVINTERN_OUTPUT_DIR;
  if (dirname(defaultOutputDir()) !== root) throw new Error("tmpdir stub is not in effect");
});

afterEach(() => {
  Object.defineProperty(os, "tmpdir", realTmpdir);
  if (savedOut === undefined) delete process.env.DEVINTERN_OUTPUT_DIR;
  else process.env.DEVINTERN_OUTPUT_DIR = savedOut;
  rmSync(root, { recursive: true, force: true });
});

describe("output dir", () => {
  test("default is a private per-user directory", () => {
    expect(resolveOutputDir()).toBe(defaultOutputDir());
    expect(ensureOutputDir()).toBe(defaultOutputDir());
    expect(statSync(defaultOutputDir()).mode & 0o777).toBe(0o700);
    expect(taskOutputDir("ABC-1")).toBe(join(defaultOutputDir(), "abc-1"));
  });

  test.each(["", ".", "..", "../x", "a/b", "a/.."])(
    "refuses the key %p, which is not a direct child",
    (key) => {
      expect(() => taskOutputDir(key)).toThrow(/Invalid task key.*directly inside/);
    },
  );

  test("tightens a 0777 default", () => {
    mkdirSync(defaultOutputDir());
    chmodSync(defaultOutputDir(), 0o777);
    ensureOutputDir();
    expect(statSync(defaultOutputDir()).mode & 0o777).toBe(0o700);
  });

  test("refuses a symlinked default with an actionable error", () => {
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, defaultOutputDir());
    expect(() => ensureOutputDir()).toThrow(/symlink.*DEVINTERN_OUTPUT_DIR/);
  });

  test("honours an explicit DEVINTERN_OUTPUT_DIR", () => {
    process.env.DEVINTERN_OUTPUT_DIR = join(root, "mine");
    expect(ensureOutputDir()).toBe(join(root, "mine"));
    expect(statSync(join(root, "mine")).mode & 0o777).toBe(0o700);
  });
});
