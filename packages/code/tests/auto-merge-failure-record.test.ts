/**
 * An unexpected error in the auto-merge child is reported over the result fd,
 * so the run records the real error rather than "the task process died".
 */

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { runAutoMergeViaCli } from "../src/lib/acquirers/auto-merge-cli";
import type { AutoMergePolicy } from "../src/lib/review/auto-merge";
import { UsageLimitError } from "@devintern/agent-harness";

const realAutoMerge = { ...(await import("../src/lib/review/auto-merge")) };
let autoMergeError: Error = new Error("unset");
mock.module("../src/lib/review/auto-merge", () => ({
  autoMergePr: async () => {
    throw autoMergeError;
  },
}));

// runAutoMergeCommand loads the environment, which initializes error tracking
// once per process; keep that one-shot latch untouched for sentry-init.test.ts.
const realSentryInit = { ...(await import("../src/lib/observability/sentry-init")) };
mock.module("../src/lib/observability/sentry-init", () => ({ initSentryOnce: () => undefined }));

const { runAutoMergeCommand } = await import("../src/lib/review/cli");

afterAll(() => {
  mock.module("../src/lib/review/auto-merge", () => realAutoMerge);
  mock.module("../src/lib/observability/sentry-init", () => realSentryInit);
});

describe("runAutoMergeCommand error path", () => {
  let dir: string | undefined;
  const savedFd = process.env.DEVINTERN_RESULT_FD;
  const savedExit = process.exitCode ?? 0;
  const savedWorker = process.env.DEVINTERN_WORKER_CHILD;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    if (savedFd === undefined) delete process.env.DEVINTERN_RESULT_FD;
    else process.env.DEVINTERN_RESULT_FD = savedFd;
    if (savedWorker === undefined) delete process.env.DEVINTERN_WORKER_CHILD;
    else process.env.DEVINTERN_WORKER_CHILD = savedWorker;
    process.exitCode = savedExit;
  });

  async function run(error: Error): Promise<string> {
    dir = mkdtempSync(join(tmpdir(), "auto-merge-failure-record-"));
    const file = join(dir, "result");
    const fd = openSync(file, "w+");
    autoMergeError = error;
    process.env.DEVINTERN_RESULT_FD = String(fd);
    const log = console.error;
    console.error = () => {};
    try {
      await runAutoMergeCommand(["https://github.com/acme/widgets/pull/7"]);
    } finally {
      console.error = log;
      closeSync(fd);
    }
    return readFileSync(file, "utf8");
  }

  test("writes one failed record with the error message and exits 1", async () => {
    const out = await run(new Error("GitHub API error (500): Internal Server Error"));
    expect(out).toBe(
      `${JSON.stringify({
        outcome: "failed",
        message: "GitHub API error (500): Internal Server Error",
        reviewed: false,
      })}\n`,
    );
    expect(process.exitCode).toBe(1);
  });

  test("bounds a long error message", async () => {
    const out = await run(new Error("x".repeat(5000)));
    const record = JSON.parse(out.trim());
    expect(record.message.length).toBeLessThanOrEqual(500);
    expect(record.outcome).toBe("failed");
  });

  test("a usage limit exits with the protocol code and writes no record", async () => {
    process.env.DEVINTERN_WORKER_CHILD = "1";
    const exit = process.exit;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      code = c;
      throw new Error("exit");
    }) as typeof process.exit;
    try {
      await run(new UsageLimitError("limit reached")).catch(() => "");
    } finally {
      process.exit = exit;
    }
    const written = readFileSync(join(dir!, "result"), "utf8");
    expect(written).toBe("");
    expect(code).toBeDefined();
    expect(code).not.toBe(1);
  });
});

describe("runAutoMergeViaCli failure reasons", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function run(script: string) {
    dir = mkdtempSync(join(tmpdir(), "auto-merge-failure-parent-"));
    const entrypoint = join(dir, "child.ts");
    writeFileSync(entrypoint, script);
    return runAutoMergeViaCli("acme/widgets", 7, {
      entrypoint,
      expectedHeadSha: "abc123",
      policy: { method: "squash", review: true, safePaths: [], denyPaths: [] } as AutoMergePolicy,
      env: { ...process.env },
    });
  }

  test("a child that wrote a failed record and exited 1 reports that message", async () => {
    const result = await run(
      `import { writeFileSync } from "node:fs";
writeFileSync(3, JSON.stringify({ outcome: "failed", message: "GitHub API error (500): Internal Server Error", reviewed: false }) + "\\n");
process.exit(1);`,
    );
    expect(result).toMatchObject({
      outcome: "failed",
      message: "GitHub API error (500): Internal Server Error",
    });
  });

  test("a child that exits 1 without a record keeps the process-died reason", async () => {
    const result = await run("process.exit(1);");
    expect(result).toMatchObject({ outcome: "failed" });
    expect((result as { message: string }).message).toContain("the task process died");
  });
});
