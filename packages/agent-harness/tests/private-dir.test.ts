import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildPromptArgs, MAX_PROMPT_ARG_BYTES } from "../src/prompt-args.js";
import {
  UnsafePrivateDirectoryError,
  defaultOutputDir,
  ensureOutputBaseDir,
  ensurePrivateDirectory,
  perUserTempDir,
} from "../src/private-dir.js";
import { buildDefaultSandboxPolicy } from "../src/spawn-agent.js";
import { OpencodeHarness } from "../src/harnesses/opencode.js";

let root: string;
const savedOut = process.env.DEVINTERN_OUTPUT_DIR;
const realTmpdir = Object.getOwnPropertyDescriptor(os, "tmpdir")!;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "private-dir-test-"));
  // The real per-user directories belong to a live worker's running tasks, so
  // resolve them under this test's own root and refuse to run if that fails.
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

const mode = (p: string) => statSync(p).mode & 0o777;

describe("ensurePrivateDirectory", () => {
  test("creates a missing directory with mode 0700", () => {
    const dir = join(root, "new");
    ensurePrivateDirectory(dir);
    expect(mode(dir)).toBe(0o700);
  });

  test("tightens a 0777 directory", () => {
    const dir = join(root, "loose");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    ensurePrivateDirectory(dir);
    expect(mode(dir)).toBe(0o700);
  });

  test("refuses a symlink", () => {
    const target = join(root, "target");
    mkdirSync(target);
    const link = join(root, "link");
    symlinkSync(target, link);
    expect(() => ensurePrivateDirectory(link)).toThrow(UnsafePrivateDirectoryError);
  });

  test("refuses a directory owned by another uid", () => {
    const dir = join(root, "theirs");
    mkdirSync(dir);
    const uid = lstatSync(dir).uid;
    expect(() => ensurePrivateDirectory(dir, "", { uid: uid + 1 })).toThrow(/owned by uid/);
  });
});

describe("output directory", () => {
  test("default is per-user and private", () => {
    const dir = ensureOutputBaseDir();
    expect(dir).toBe(defaultOutputDir());
    expect(dir).toBe(join(root, `devintern-tasks-${process.getuid!()}`));
    expect(mode(dir)).toBe(0o700);
  });

  test("a symlinked default fails naming the path and DEVINTERN_OUTPUT_DIR", () => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, defaultOutputDir());
    expect(() => ensureOutputBaseDir()).toThrow(
      /devintern-tasks-\d+ is a symlink.*DEVINTERN_OUTPUT_DIR/,
    );
  });

  test("an explicit DEVINTERN_OUTPUT_DIR is created 0700 and not rejected", () => {
    const explicit = join(root, "custom");
    process.env.DEVINTERN_OUTPUT_DIR = explicit;
    expect(ensureOutputBaseDir()).toBe(explicit);
    expect(mode(explicit)).toBe(0o700);
    chmodSync(explicit, 0o755);
    expect(ensureOutputBaseDir()).toBe(explicit);
    expect(mode(explicit)).toBe(0o755);
  });

  test("sandbox grant resolves to the directory artifacts are written to", () => {
    const written = ensureOutputBaseDir();
    expect(buildDefaultSandboxPolicy(root).writablePaths).toContain(written);
    process.env.DEVINTERN_OUTPUT_DIR = join(root, "custom");
    expect(buildDefaultSandboxPolicy(root).writablePaths).toContain(join(root, "custom"));
  });
});

describe("oversized prompt directory", () => {
  const big = () => `x${"y".repeat(MAX_PROMPT_ARG_BYTES)}`;

  test("tightens a loose directory and writes a 0600 file", () => {
    const dir = perUserTempDir("devintern-prompts");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const args = buildPromptArgs(new OpencodeHarness(), big());
    expect(mode(dir)).toBe(0o700);
    const path = args.join("\n").match(/\S+\.md/)![0];
    expect(mode(path)).toBe(0o600);
  });

  test("refuses a symlinked directory, warns, and falls back to argv", () => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    const dir = perUserTempDir("devintern-prompts");
    symlinkSync(target, dir);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const prompt = big();
    expect(buildPromptArgs(new OpencodeHarness(), prompt)).toEqual([prompt]);
    expect(warn.mock.calls.join("\n")).toContain(dir);
    warn.mockRestore();
  });
});
