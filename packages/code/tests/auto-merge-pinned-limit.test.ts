/**
 * An auto-merge job pinned to one harness opts out of failover. When its agent
 * hits a usage limit after finishing its output, the child does not exit on the
 * limit; the deferral must still wait for the reset time the child reported.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";
import { resetWorkerFailover, startWorkerFailover } from "../src/lib/worker/failover";
import { HARNESS_UNAVAILABLE_EXIT_CODE } from "../src/lib/worker/usage-limit-protocol";

const HOUR = 3_600_000;

const HINT = `
import { writeFileSync } from "node:fs";

writeFileSync(
  process.env.DEVINTERN_USAGE_LIMIT_FILE,
  JSON.stringify({ untilMs: Number(process.env.RESET_AT) }),
);
`;
const result = (outcome: string) =>
  `writeFileSync(3, JSON.stringify({ outcome: "${outcome}", message: "from child" }) + "\\n");`;

describe("runAutoMergeViaCli with a pinned harness", () => {
  let dir: string | undefined;

  afterEach(() => {
    resetWorkerFailover();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function run(script: string, resetAt: number) {
    dir = mkdtempSync(join(tmpdir(), "auto-merge-pinned-limit-"));
    const entrypoint = join(dir, "child.ts");
    writeFileSync(entrypoint, script);
    return runAutoMergeViaCli("acme/widgets", 7, {
      entrypoint,
      harnessPin: "claude-code",
      expectedHeadSha: "abc123",
      policy: { method: "squash", review: true, safePaths: [], denyPaths: [] } as AutoMergePolicy,
      env: { ...process.env, RESET_AT: String(resetAt) },
    });
  }

  test("a deferred result waits for the reported reset time", async () => {
    const resetAt = Date.now() + 3_600_000;
    expect(await run(HINT + result("deferred"), resetAt)).toMatchObject({
      outcome: "deferred",
      message: "from child",
      retryAt: resetAt,
    });
  });

  test("a child that then could not start the harness waits for it too", async () => {
    const resetAt = Date.now() + 3_600_000;
    expect(
      await run(`${HINT}process.exit(${HARNESS_UNAVAILABLE_EXIT_CODE});`, resetAt),
    ).toMatchObject({ outcome: "deferred", retryAt: resetAt });
  });

  test("a deferred result without a reported limit gets no retry time", async () => {
    const deferred = await run(
      `import { writeFileSync } from "node:fs";\n${result("deferred")}`,
      0,
    );
    expect(deferred.outcome).toBe("deferred");
    expect(deferred.retryAt).toBeUndefined();
  });

  test("a pinned harness inside its quota reserve is deferred without spawning", async () => {
    const resetsAtMs = Date.now() + HOUR;
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    try {
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs } },
      });
      dir = mkdtempSync(join(tmpdir(), "auto-merge-pinned-quota-"));
      const entrypoint = join(dir, "child.ts");
      const spawnedPath = join(dir, "spawned.txt");
      writeFileSync(
        entrypoint,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(spawnedPath)}, "spawned");\n`,
      );
      const result = await runAutoMergeViaCli("acme/widgets", 7, {
        entrypoint,
        harnessPin: "claude-code",
        expectedHeadSha: "abc123",
        policy: { method: "squash", review: true, safePaths: [], denyPaths: [] } as AutoMergePolicy,
        env: { ...process.env },
      });
      expect(result).toMatchObject({ outcome: "deferred", retryAt: resetsAtMs });
      expect(existsSync(spawnedPath)).toBe(false);
    } finally {
      resetWorkerFailover();
    }
  });
});
