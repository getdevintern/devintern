/**
 * Regression checks for cleanup-hook budgets: Bun's 5 s hook default fails a
 * passing test whose worker takes a while to stop.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEANUP_HOOK_DEADLINE_MS } from "../../helpers/cleanup-hooks";
import { command } from "../../helpers/process";
import { WORKER_STOP_WORST_CASE_MS } from "../../helpers/worker";

/** Files whose hooks only reset in-process state: no worker, no fixture. */
const BUN_DEFAULT_IS_ENOUGH = new Set([
  "loopback-proxy.test.ts",
  "npm-visibility.test.ts",
  "stale-cli.test.ts",
]);

/** Run one generated test file in its own `bun test` process. */
async function runHookFile(body: string) {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-cleanup-hooks-"));
  try {
    const helper = JSON.stringify(join(import.meta.dir, "../../helpers/cleanup-hooks"));
    writeFileSync(
      join(root, "hook.test.ts"),
      `import { test } from "bun:test";
import { afterAllCleanup, afterEachCleanup } from ${helper};
${body}
test("passes", () => {});
`,
    );
    return await command([process.execPath, "test", "./hook.test.ts"], root, {
      PATH: process.env.PATH ?? "",
      HOME: root,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the hook deadline covers the worst case of a worker stop", () => {
  expect(CLEANUP_HOOK_DEADLINE_MS).toBeGreaterThan(WORKER_STOP_WORST_CASE_MS);
});

for (const hook of ["afterEachCleanup", "afterAllCleanup"]) {
  test(`${hook}: a cleanup slower than Bun's 5 s hook default does not fail its test`, async () => {
    const result = await runHookFile(`${hook}(() => Bun.sleep(6_500));`);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("timed out");
  }, 120_000);

  test(`${hook}: a cleanup that hangs fails at its deadline and says why`, async () => {
    const result = await runHookFile(`${hook}(() => new Promise(() => {}), 500);`);
    expect(result.exitCode, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("Cleanup hook did not finish within 500ms");
    expect(result.stderr).toContain("hook.test.ts");
  }, 120_000);
}

test("no local e2e test registers a cleanup hook with Bun's default timeout", () => {
  const offenders: string[] = [];
  for (const file of readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".test.ts") || BUN_DEFAULT_IS_ENOUGH.has(file)) continue;
    const lines = readFileSync(join(import.meta.dir, file), "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (/^\s*(afterEach|afterAll|onTestFinished)\s*\(/.test(line)) {
        offenders.push(`${file}:${index + 1}`);
      }
    }
  }
  expect(
    offenders,
    "Register cleanup with afterEachCleanup/afterAllCleanup from helpers/cleanup-hooks",
  ).toEqual([]);
});
