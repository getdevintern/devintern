import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Regression guard for the per-run TMPDIR pin and temp-leftover gate in
 * tests/run-tests.ts: every test child must see a fresh per-run TMPDIR, and
 * the runner must exit nonzero when a test leaves an unexpected entry behind
 * (while still allowing the intentional shared directories).
 */

const PACKAGE_ROOT = resolve(__dirname, "..");
const RUNNER = join(PACKAGE_ROOT, "tests", "run-tests.ts");

interface ProbeResult {
  exitCode: number;
  output: string;
}

async function runRunnerProbe(testSource: string, extraEnv: Record<string, string> = {}) {
  // A fixture outside the repo keeps the spawned runner from discovering and
  // running this suite recursively.
  const probeDir = mkdtempSync(join(tmpdir(), "run-tests-probe-"));
  const probePath = join(probeDir, "probe.test.ts");
  writeFileSync(probePath, testSource);

  try {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, extraEnv);
    const proc = Bun.spawn(["bun", "run", RUNNER, probePath], {
      cwd: PACKAGE_ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [[stdout, stderr], exitCode] = await Promise.all([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      proc.exited,
    ]);
    return { exitCode, output: stdout + stderr } satisfies ProbeResult;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const TMPDIR_PIN_PROBE = `import { expect, test } from "bun:test";
import { basename, dirname } from "node:path";

test("child sees a fresh per-run TMPDIR", () => {
  const pinned = process.env.TMPDIR;
  expect(pinned).toBeDefined();
  expect(basename(pinned!)).toMatch(/^devintern-test-run-/);
  expect(pinned).not.toBe(process.env.PROBE_PARENT_TMPDIR);
  expect(dirname(pinned!)).toBe(process.env.PROBE_PARENT_TMPDIR);
});
`;

const UNEXPECTED_LEFTOVER_PROBE = `import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

test("leaves an unexpected temp entry behind", () => {
  expect(process.env.TMPDIR).toBeDefined();
  mkdirSync(join(process.env.TMPDIR!, "unexpected-leak-probe"));
});
`;

const ALLOWED_LEFTOVER_PROBE = `import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

test("leaves an allowed temp entry behind", () => {
  expect(process.env.TMPDIR).toBeDefined();
  mkdirSync(join(process.env.TMPDIR!, "devintern-tasks-12345"));
  mkdirSync(join(process.env.TMPDIR!, "v8-compile-cache-1001"));
  mkdirSync(join(process.env.TMPDIR!, "fslock"));
});
`;

describe("runner TMPDIR isolation and leak gate", () => {
  test("test children see a fresh per-run TMPDIR under the parent's tmpdir", async () => {
    const { exitCode, output } = await runRunnerProbe(TMPDIR_PIN_PROBE, {
      PROBE_PARENT_TMPDIR: tmpdir(),
    });
    if (exitCode !== 0) {
      throw new Error(`TMPDIR pin probe failed\noutput:\n${output}`);
    }
    // Guard against a vacuous pass where Bun never ran the probe test.
    expect(output).toContain("1 pass");
  });

  test("an unexpected temp entry left in TMPDIR fails the run", async () => {
    const { exitCode, output } = await runRunnerProbe(UNEXPECTED_LEFTOVER_PROBE);
    // The probe itself must have passed; the nonzero exit must come from the
    // leftover gate so a broken probe cannot masquerade as a passing gate.
    expect(output).toContain("1 pass");
    expect(exitCode).not.toBe(0);
    expect(output).toContain("Tests left temp entries behind in TMPDIR");
    expect(output).toContain("unexpected-leak-probe");
  });

  test("an allowed temp entry left in TMPDIR does not fail the run", async () => {
    const { exitCode, output } = await runRunnerProbe(ALLOWED_LEFTOVER_PROBE);
    expect(output).toContain("1 pass");
    expect(output).not.toContain("Tests left temp entries behind in TMPDIR");
    if (exitCode !== 0) {
      throw new Error(`allowed leftover probe failed\noutput:\n${output}`);
    }
  });
});
