import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { defaultOutputDir } from "@devintern/agent-harness";
import { ensureOutputDir, resolveOutputDir, taskOutputDir } from "../src/lib/config/output-dir";

let root: string;
const saved = process.env.DEVINTERN_OUTPUT_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "output-dir-test-"));
  delete process.env.DEVINTERN_OUTPUT_DIR;
  rmSync(defaultOutputDir(), { recursive: true, force: true });
});

afterEach(() => {
  if (saved === undefined) delete process.env.DEVINTERN_OUTPUT_DIR;
  else process.env.DEVINTERN_OUTPUT_DIR = saved;
  rmSync(defaultOutputDir(), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("output dir", () => {
  test("default is a private per-user directory", () => {
    expect(resolveOutputDir()).toBe(defaultOutputDir());
    expect(ensureOutputDir()).toBe(defaultOutputDir());
    expect(statSync(defaultOutputDir()).mode & 0o777).toBe(0o700);
    expect(taskOutputDir("ABC-1")).toBe(join(defaultOutputDir(), "abc-1"));
  });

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
