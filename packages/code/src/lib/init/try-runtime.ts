/**
 * The effectful halves of try mode: the read-only agent scan and the
 * foreground run of one task.
 *
 * - The scan spawns the user's own agent (nothing else sees the repository)
 *   in the harness's native read-only mode, under the configured sandbox. A
 *   harness without a read-only mode is not scanned: writing to the checkout
 *   is never an acceptable fallback here. A checkout that changed during the
 *   scan is reported as a failure.
 * - The foreground run re-invokes this CLI as `devintern <task file>
 *   --create-pr` with the terminal attached, so it takes the code path and the
 *   licence rules of any interactive run. Nothing is bypassed: an automated
 *   environment is refused before spawning ({@link foregroundRunBlocker}), and
 *   the child makes its own licence decision.
 */

import { spawn } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  isModeSupported,
  stopTree,
  resolveExecutablePathStrict,
  resolveHarness,
  spawnAgent,
} from "@devintern/agent-harness";

import { agentSandboxPolicy, getSandbox } from "../agent/sandbox";
import {
  buildHeadlessAgentInvocation,
  harnessSpawnEnv,
  HEADLESS_AGENT_STDIO,
} from "../agent/spawn";
import { isAutomatedEnvironment } from "../config/env-detector";
import { SETUP_ID_ENV } from "../observability/analytics";
import { funnelProps } from "../observability/setup-funnel";
import { gitStatusPorcelain } from "./try-git";
import type { TryDeps, TryRunResult } from "./try-mode";
import { withAgentGitHubToken } from "../code-host/github/auth";
import { readRunOutcomeHint, RUN_OUTCOME_FILE_ENV } from "../worker/run-outcome-protocol";

/** Turn cap for the scan: enough to read around, not to wander. */
const SCAN_MAX_TURNS = 30;

/** Run the configured agent read-only over `cwd` and return its stdout. */
export async function runReadOnlyScan(input: {
  cwd: string;
  prompt: string;
  timeoutMs: number;
}): Promise<string> {
  const resolved = resolveHarness({});
  const { harness } = resolved;
  if (!isModeSupported(harness, "readonly")) {
    throw new Error(`${harness.displayName} has no read-only mode, so it is not used for the scan`);
  }
  const executable = resolveExecutablePathStrict(resolved.path, harness.displayName);
  const before = await gitStatusPorcelain(input.cwd);
  const { args, env } = await buildHeadlessAgentInvocation(harness, executable, input.prompt, {
    maxTurns: SCAN_MAX_TURNS,
    mode: "readonly",
    skipPermissions: false,
    workingDir: input.cwd,
  });
  const { child, cleanup } = await spawnAgent(
    await withAgentGitHubToken({
      resolvedPath: executable,
      args,
      spawnOptions: { cwd: input.cwd, stdio: HEADLESS_AGENT_STDIO, env: harnessSpawnEnv(env) },
      sandbox: await getSandbox(harness.name),
      policy: agentSandboxPolicy(),
    }),
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  let timedOut = false;
  let stopping: Promise<void> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    stopping = stopTree(child);
  }, input.timeoutMs);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  }).finally(async () => {
    clearTimeout(timer);
    await stopping;
    cleanup().catch(() => {});
  });
  if (timedOut) throw new Error(`the scan took longer than ${Math.round(input.timeoutMs / 1000)}s`);
  if (code !== 0) {
    throw new Error(`${harness.displayName} exited ${code}: ${stderr.trim().slice(-200)}`);
  }
  if ((await gitStatusPorcelain(input.cwd)) !== before) {
    throw new Error("the checkout changed during the read-only scan; its suggestions were dropped");
  }
  return stdout;
}

/** The environment for the run, plus the setup id so its outcome event joins the funnel. */
function childEnv(): NodeJS.ProcessEnv {
  const setupId = funnelProps("first_task_started").setup_id;
  return setupId ? { ...process.env, [SETUP_ID_ENV]: setupId } : process.env;
}

/** Spawn this CLI on one task file with the terminal attached; resolves to its exit code and outcome. */
export function runForegroundTask(input: { cwd: string; taskPath: string }): Promise<TryRunResult> {
  const outcomeDir = mkdtempSync(join(tmpdir(), "devintern-try-outcome-"));
  const outcomePath = join(outcomeDir, "outcome.json");
  const cleanup = () => rmSync(outcomeDir, { recursive: true, force: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1] as string, input.taskPath, "--create-pr"],
      {
        cwd: input.cwd,
        stdio: "inherit",
        env: { ...childEnv(), [RUN_OUTCOME_FILE_ENV]: outcomePath },
      },
    );
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      const outcome = readRunOutcomeHint(outcomePath);
      cleanup();
      resolve({ code: code ?? 1, ...(outcome ? { outcome } : {}) });
    });
  });
}

/** The defaults the worker wizard injects. */
export function defaultTryDeps(): TryDeps {
  return {
    scan: runReadOnlyScan,
    runForeground: runForegroundTask,
    isAutomated: () => isAutomatedEnvironment(),
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    terminal: () =>
      process.stdout.isTTY && process.env.TERM !== "dumb" ? process.stdout : undefined,
  };
}
