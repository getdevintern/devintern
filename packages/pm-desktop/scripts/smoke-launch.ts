#!/usr/bin/env bun
/**
 * Release CI launch smoke: run a packaged app command in smoke mode under a
 * hard timeout and require the `PM_DESKTOP_SMOKE_OK` line plus exit 0.
 *
 * Usage: bun run scripts/smoke-launch.ts [--timeout-seconds N] -- <command> [args...]
 * The caller passes `--smoke-test` (and any runner flags such as
 * `--no-sandbox`) as part of the command.
 */

import { spawn } from "node:child_process";
import { SMOKE_FAIL_PREFIX, SMOKE_OK_PREFIX } from "../src/main/smoke-test.ts";

const DEFAULT_TIMEOUT_SECONDS = 120;

export interface SmokeRun {
  exitCode: number | null;
  signal: string | null;
  output: string;
  timedOut: boolean;
}

/** Decide whether a finished smoke launch passed. Returns an error message on failure. */
export function evaluateSmokeRun(
  run: SmokeRun,
): { ok: true; line: string } | { ok: false; error: string } {
  const lines = run.output.split(/\r?\n/);
  const okLine = lines.find((line) => line.startsWith(`${SMOKE_OK_PREFIX} `));
  const failLine = lines.find((line) => line.startsWith(`${SMOKE_FAIL_PREFIX} `));
  if (run.timedOut) return { ok: false, error: "app did not exit before the hard timeout" };
  if (failLine) return { ok: false, error: failLine };
  if (run.exitCode !== 0) {
    const how = run.signal ? `signal ${run.signal}` : `exit code ${run.exitCode}`;
    return { ok: false, error: `app ended with ${how} without a ${SMOKE_OK_PREFIX} line` };
  }
  if (!okLine) return { ok: false, error: `app exited 0 without printing ${SMOKE_OK_PREFIX}` };
  return { ok: true, line: okLine };
}

export function parseSmokeLaunchArgs(argv: readonly string[]): {
  timeoutSeconds: number;
  command: string[];
} {
  const separator = argv.indexOf("--");
  const options = separator === -1 ? [] : argv.slice(0, separator);
  const command = separator === -1 ? [...argv] : argv.slice(separator + 1);
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  const timeoutIndex = options.indexOf("--timeout-seconds");
  if (timeoutIndex !== -1) {
    timeoutSeconds = Number(options[timeoutIndex + 1]);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error("--timeout-seconds must be a positive number");
    }
  }
  if (command.length === 0) throw new Error("missing command to launch");
  return { timeoutSeconds, command };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    // Negative pid = the whole process group (Chromium helpers included).
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function launch(command: string[], timeoutSeconds: number): Promise<SmokeRun> {
  const [file, ...args] = command as [string, ...string[]];
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer, sink: NodeJS.WriteStream): void => {
      output += chunk.toString("utf8");
      sink.write(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(chunk, process.stdout));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, process.stderr));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutSeconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // `exit`, not `close`: leftover helper processes may keep the pipes open.
    child.on("exit", (exitCode, signal) => {
      clearTimeout(timer);
      killGroup(child.pid);
      resolvePromise({ exitCode, signal, output, timedOut });
    });
  });
}

if (import.meta.main) {
  const { timeoutSeconds, command } = parseSmokeLaunchArgs(process.argv.slice(2));
  console.log(`Smoke launch (timeout ${timeoutSeconds}s): ${command.join(" ")}`);
  const result = evaluateSmokeRun(await launch(command, timeoutSeconds));
  if (result.ok) {
    console.log(`Smoke launch passed: ${result.line}`);
    process.exit(0);
  }
  console.error(`Smoke launch failed: ${result.error}`);
  process.exit(1);
}
