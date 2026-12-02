/**
 * Shared helpers for `devintern worker init --non-interactive` tracker tests
 * (`tests/local/worker-init-trackers*.test.ts`): a {@link WorkerInitFixture}
 * behind a refusing proxy, a 0600 `--env-file`, the init command line, and
 * output assertions that no secret or stack trace leaks.
 */
import { expect } from "bun:test";
import { chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandResult } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { dotenv } from "./worker-doctor";
import { STACK_TRACE_PATTERNS, WorkerInitFixture } from "./worker-init";
import type { WorkerInitReport } from "./worker-init";

/**
 * Stack-trace markers, minus the bare `Error: ` one: a tracker's own error
 * text in a check message (`JIRA API Error: 401 …`) is expected output.
 */
const TRACE_PATTERNS = STACK_TRACE_PATTERNS.filter((pattern) => pattern.source !== "\\bError: ");

/**
 * One fixture (temp HOME, workspace, bare origin, stub agent) behind a
 * refusing proxy, plus the fakes the test started. Every resource is
 * released in `finally`, each step attempted even when an earlier one throws.
 */
export async function withInitFixture(
  fakes: Array<{ cleanup(): Promise<void> }>,
  body: (fixture: WorkerInitFixture) => Promise<void>,
): Promise<void> {
  const fixture = new WorkerInitFixture({ tasks: 0 });
  let proxy: RecordingProxy | undefined;
  const problems: unknown[] = [];
  try {
    proxy = await startRecordingProxy();
    Object.assign(fixture.env, proxyEnvironment(proxy.url));
    await fixture.seedRepository();
    await body(fixture);
    expect(proxy.requests()).toEqual([]);
  } finally {
    for (const step of [
      () => fixture.release(),
      ...fakes.map((fake) => () => fake.cleanup()),
      () => proxy?.close(),
    ]) {
      try {
        await step();
      } catch (error) {
        problems.push(error);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`worker-init-trackers cleanup failed: ${problems.map(String).join("; ")}`);
  }
}

/** Write a 0600 `--env-file` under the fixture root. */
export function writeEnvFile(fixture: WorkerInitFixture, values: Record<string, string>): string {
  const path = join(fixture.root, "tracker.env");
  writeFileSync(path, dotenv(values), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** `worker init --non-interactive --json` for one tracker, credentials from `envFile`. */
export function initTracker(
  fixture: WorkerInitFixture,
  tracker: string,
  envFile: string,
  extra: string[] = [],
): Promise<CommandResult> {
  return fixture.run([
    "worker",
    "init",
    "--non-interactive",
    "--tracker",
    tracker,
    "--repo-from-cwd",
    "--env-file",
    envFile,
    "--json",
    ...extra,
  ]);
}

/** No secret, raw or URL-encoded, in stdout or stderr; no stack trace either. */
export function expectClean(result: CommandResult, secrets: readonly string[]): void {
  for (const output of [result.stdout, result.stderr]) {
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
      expect(output).not.toContain(encodeURIComponent(secret));
    }
    for (const pattern of TRACE_PATTERNS) expect(output).not.toMatch(pattern);
  }
}

/** Regular files under `dir` (symlinks skipped) whose bytes contain `secret`. */
export function filesContaining(dir: string, secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const text = readFileSync(path).toString("latin1");
      return text.includes(secret) || text.includes(encoded);
    })
    .sort();
}

/** The report row named `name`, if any. */
export function check(report: WorkerInitReport, name: string) {
  return report.checks.find((entry) => entry.name === name);
}
