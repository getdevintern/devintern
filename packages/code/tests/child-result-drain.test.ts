/**
 * Bun emits a child's `close` without waiting for extra stdio pipes, so the
 * result record on fd 3 can still be unread. A process that outlives the child
 * and writes the record late reproduces that ordering every time.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import { runResolveConflictsViaCli } from "../src/lib/acquirers/review-cli";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";

/** A child that exits at once, leaving `script` to run with its fd 3. */
const leaveBehind = (script: string) =>
  `Bun.spawn(["sh", "-c", ${JSON.stringify(script)}], { stdio: ["ignore", "ignore", "ignore", 3] }).unref();`;

const writeLate = (record: object) =>
  leaveBehind(`sleep 0.5; echo '${JSON.stringify(record)}' >&3`);

describe.skipIf(process.platform === "win32")("child result pipe", () => {
  let dir: string;
  let entrypoint: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "child-result-drain-"));
    entrypoint = join(dir, "child.ts");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function autoMerge() {
    return runAutoMergeViaCli("acme/widgets", 7, {
      entrypoint,
      expectedHeadSha: "abc123",
      policy: { method: "squash", review: true, safePaths: [], denyPaths: [] } as AutoMergePolicy,
      env: { ...process.env },
    });
  }

  function resolveConflicts() {
    return runResolveConflictsViaCli("acme/widgets", 7, {
      entrypoint,
      outputStdio: "ignore",
      env: { ...process.env },
    });
  }

  test("auto-merge reads a record that arrives after the child exits", async () => {
    writeFileSync(entrypoint, writeLate({ outcome: "deferred", message: "from child" }));
    expect(await autoMerge()).toMatchObject({ outcome: "deferred", message: "from child" });
  }, 20_000);

  test("resolve-conflicts reads a record that arrives after the child exits", async () => {
    writeFileSync(entrypoint, writeLate({ outcome: "resolved", message: "pushed" }));
    expect(await resolveConflicts()).toEqual({ outcome: "resolved", message: "pushed" });
  }, 20_000);

  test("a process that keeps the pipe open does not hang the run", async () => {
    writeFileSync(entrypoint, leaveBehind("sleep 8"));
    const started = Date.now();
    expect(await resolveConflicts()).toEqual({
      outcome: "skipped",
      message: "resolver completed",
    });
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 20_000);
});
