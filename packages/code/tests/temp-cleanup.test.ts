import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  DEFAULT_STALE_TEMP_MAX_AGE_MS,
  sweepStaleDevinternTempDirs,
} from "../src/lib/utils/temp-cleanup";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const STALE = NOW - DEFAULT_STALE_TEMP_MAX_AGE_MS - 60_000;
const FRESH = NOW - 60_000;

describe("sweepStaleDevinternTempDirs", () => {
  let root: string;

  beforeEach(() => {
    // A private root stands in for tmpdir(): the sweep never sees real temp state.
    root = mkdtempSync(join(tmpdir(), "temp-cleanup-root-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const makeDir = (name: string, mtimeMs: number): string => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "inner.txt"), "x");
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
    return path;
  };

  const sweep = () => sweepStaleDevinternTempDirs({ root, now: NOW });

  test("removes a stale devintern-* dir and keeps a fresh one", () => {
    const stale = makeDir("devintern-native-sandbox-abc", STALE);
    const fresh = makeDir("devintern-nono-def", FRESH);

    const result = sweep();

    expect(result).toEqual({ removed: [stale], failed: [] });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("keeps long-lived DevIntern dirs however old they are", () => {
    const kept = [
      makeDir("devintern-tasks", STALE),
      makeDir("devintern-prompts", STALE),
      makeDir("devintern-webhooks", STALE),
      makeDir("devintern-review-worktree-123", STALE),
      makeDir("devintern-review-abc", STALE),
    ];

    expect(sweep().removed).toEqual([]);
    for (const path of kept) expect(existsSync(path)).toBe(true);
  });

  test("ignores other tools' dirs, plain files, and symlinks", () => {
    const foreign = makeDir("claude-1000", STALE);
    const file = join(root, "devintern-file");
    writeFileSync(file, "x");
    utimesSync(file, STALE / 1000, STALE / 1000);
    const target = makeDir("not-ours", STALE);
    const link = join(root, "devintern-link");
    symlinkSync(target, link);

    expect(sweep().removed).toEqual([]);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(existsSync(join(target, "inner.txt"))).toBe(true);
  });

  test("skips dirs owned by another uid", () => {
    const stale = makeDir("devintern-test-state-xyz", STALE);
    const otherUid = (process.getuid?.() ?? 0) + 1;

    expect(sweepStaleDevinternTempDirs({ root, now: NOW, uid: otherUid }).removed).toEqual([]);
    expect(existsSync(stale)).toBe(true);
  });

  test("honors a custom age threshold", () => {
    const recent = makeDir("devintern-hint-abc", FRESH);

    expect(sweepStaleDevinternTempDirs({ root, now: NOW, maxAgeMs: 1_000 }).removed).toEqual([
      recent,
    ]);
  });

  test("never throws for a missing or unreadable root", () => {
    expect(sweepStaleDevinternTempDirs({ root: join(root, "missing"), now: NOW })).toEqual({
      removed: [],
      failed: [],
    });
    const notADir = join(root, "plain-file");
    writeFileSync(notADir, "x");
    expect(sweepStaleDevinternTempDirs({ root: notADir, now: NOW })).toEqual({
      removed: [],
      failed: [],
    });
  });
});
