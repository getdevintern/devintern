/**
 * One automation subprocess (the CLI pipeline for a materialized task file):
 * harness pinning, workspace failover re-spawns, usage-limit deferrals, and
 * bounded process-tree termination.
 */

import { mkdtempSync, rmSync } from "fs";
import { spawn } from "child_process";
import type { ChildProcess } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

import { runHarnessChain } from "../agent/run-harness-chain";
import type { AutomationDeferral } from "./state";
import { isTrialRun } from "./trial-env";
import { RUN_ORIGIN_ENV } from "../observability/analytics";
import type { RunOrigin } from "../state/run-recorder";
import { pinnedHarnessChildEnv } from "../agent/selection";
import { readRunOutcomeHint, RUN_OUTCOME_FILE_ENV } from "../worker/run-outcome-protocol";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import { getWorkerFailover } from "../worker/failover";
import { harnessRunBlockedUntil } from "../worker/harness-block";
import { PROVIDER_BLOCK_COOLDOWN_MS } from "../worker/failover-types";
import { pinnedChildEnvWithHint } from "../worker/failover-run";
import { harnessRoute } from "../worker/harness-route";
import type { HarnessRoute } from "../worker/harness-route";
import { WORKSPACE_REPO_ENV } from "../workspace/env";
import { settleJobChildClose } from "../worker/dead-run";
import { jobMemoryLimitReason, jobMemorySpawn } from "../worker/job-cgroup";
import type { WorkerFailover } from "../worker/failover";
import { recordStepHarnessResults } from "../worker/step-usage-limits";
import {
  HARNESS_UNAVAILABLE_EXIT_CODE,
  PROVIDER_BLOCKED_EXIT_CODE,
  readReportedUsageLimit,
  readUsageLimitHint,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  usageLimitRetryAt,
} from "../worker/usage-limit-protocol";

const TERMINATION_GRACE_MS = 5_000;

/** Origin an automation child records its run under (the env marker the parent set). */
function childRunOrigin(env: Record<string, string | undefined>): RunOrigin {
  const origin = env[RUN_ORIGIN_ENV];
  return origin === "manual" || origin === "estimate" ? origin : "scheduled";
}

/** Settle an automation child's open run unless this worker is stopping it. */
function settleAutomationChildClose(input: {
  env: Record<string, string | undefined>;
  spawnedAt: number;
  pid: number | undefined;
  exceeded: boolean;
  label: string | undefined;
  signal: NodeJS.Signals | null;
  code: number | null;
  terminating: boolean;
}): void {
  if (input.terminating) return;
  const automationId = input.env.DEVINTERN_AUTOMATION_ID;
  const repo = input.env[WORKSPACE_REPO_ENV];
  settleJobChildClose({
    env: input.env,
    // The repo tells a pack's trial in one repo from a run of its namesake in another.
    selector: automationId
      ? { automationId, ...(repo && childRunOrigin(input.env) !== "estimate" ? { repo } : {}) }
      : {},
    // A child that fails before creating its run row must still leave a
    // failed run, or the occurrence vanishes from the run history.
    ...(automationId
      ? {
          recordIfMissing: {
            origin: childRunOrigin(input.env),
            automationId,
            ...(isTrialRun(input.env) ? { trial: true as const } : {}),
          },
        }
      : {}),
    spawnedAt: input.spawnedAt,
    memory: { exceeded: input.exceeded, ...(input.label ? { label: input.label } : {}) },
    signal: input.signal,
    code: input.code,
    ...(input.pid !== undefined ? { childPid: input.pid } : {}),
  });
}

export interface SpawnedAutomationRun {
  completion: Promise<boolean>;
  terminate(): void;
  /**
   * Terminal status the child recorded, read after a clean exit. A clean exit
   * can still be an escalated run (the agent reported its goal as blocked).
   */
  outcome?(): RunOutcomeHint | undefined;
  /**
   * Usage-limit deferral, read after the run settles: set when the child
   * exited on a usage limit (exit 75) and no other harness took over.
   */
  deferral?(): AutomationDeferral | undefined;
}

/**
 * Spawn one isolated automation subprocess (the normal CLI pipeline for the
 * materialized task file) and terminate its process tree within a bound.
 */
export function spawnAutomationProcess(
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    /**
     * Explicit harness pinned by the scheduled entry (`harness` field). When
     * set, the child is pinned to it and the workspace failover overlay is
     * skipped so the entry always uses the agent it named. Entries without a
     * `harness` keep normal workspace failover.
     */
    harnessPin?: string;
    terminationGraceMs?: number;
  },
): SpawnedAutomationRun {
  const detached = process.platform !== "win32";
  let child: ChildProcess | null = null;
  let terminating = false;
  let exitResult: boolean | undefined;
  let terminationTimer: ReturnType<typeof setTimeout> | undefined;
  let hintDir: string | undefined;
  let outcomeHint: RunOutcomeHint | undefined;
  let deferral: AutomationDeferral | undefined;
  const outcomeDir = mkdtempSync(join(tmpdir(), "devintern-run-outcome-"));
  const outcomePath = join(outcomeDir, "outcome.json");
  let settle!: (ok: boolean) => void;
  const completion = new Promise<boolean>((resolve) => {
    settle = (ok) => {
      if (ok) outcomeHint = readRunOutcomeHint(outcomePath);
      rmSync(outcomeDir, { recursive: true, force: true });
      resolve(ok);
    };
  });
  const cleanupHint = () => {
    if (!hintDir) return;
    rmSync(hintDir, { recursive: true, force: true });
    hintDir = undefined;
  };
  const kill = (signal: NodeJS.Signals) => {
    if (child?.pid && detached) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fall through to the direct child.
      }
    }
    try {
      child?.kill(signal);
    } catch {
      // The child may already have exited.
    }
  };
  const processGroupAlive = () => {
    if (!child?.pid || !detached) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const beginTermination = () => {
    if (terminating || exitResult !== undefined) return;
    terminating = true;
    kill("SIGTERM");
    terminationTimer = setTimeout(() => {
      kill("SIGKILL");
      cleanupHint();
      settle(false);
    }, options.terminationGraceMs ?? TERMINATION_GRACE_MS);
  };

  const start = (env: Record<string, string | undefined>): void => {
    // A failover re-spawn must not inherit the previous attempt's status.
    rmSync(outcomePath, { force: true });
    const spawnedAt = Date.now();
    const job = jobMemorySpawn(executable, args, { ...env, [RUN_OUTCOME_FILE_ENV]: outcomePath });
    const spawned = spawn(job.command, job.args, {
      cwd: options.cwd,
      env: job.env,
      stdio: "inherit",
      detached,
    });
    child = spawned;
    spawned.once("close", (code, signal) => {
      const { exceeded, label } = job.onClose();
      if (exceeded && !terminating) console.warn(`⚠️  ${jobMemoryLimitReason(label)}`);
      settleAutomationChildClose({
        env,
        spawnedAt,
        pid: spawned.pid,
        exceeded,
        label,
        signal,
        code,
        terminating,
      });
      if (terminating) {
        if (!processGroupAlive()) {
          if (terminationTimer) clearTimeout(terminationTimer);
          cleanupHint();
          settle(false);
        }
        return;
      }
      recordStepHarnessResults(env[USAGE_LIMIT_FILE_ENV]);
      if (
        code === USAGE_LIMIT_EXIT_CODE ||
        code === HARNESS_UNAVAILABLE_EXIT_CODE ||
        code === PROVIDER_BLOCKED_EXIT_CODE
      ) {
        const failover = getWorkerFailover();
        const pinnedUntil = recordPinnedExit(code, env, options.harnessPin, failover);
        // A harness pinned by the entry opts out of workspace failover, so an
        // explicit selection never silently runs a different agent.
        if (!options.harnessPin && failover) {
          const route = harnessRoute(failover, options.env);
          const harness = env.AGENT_HARNESS ?? failover.activeName;
          const exhausted = recordRouteExit(code, env, route, harness);
          if (!exhausted) {
            cleanupHint();
            const nextEnv = pinAutomationEnv(options.env, options.harnessPin);
            hintDir = nextEnv.hintDir;
            start(nextEnv.env);
            return;
          }
        }
        deferral = exitDeferral(code, env, options, failover, pinnedUntil);
        exitResult = false;
        cleanupHint();
        settle(false);
        return;
      }
      exitResult = code === 0;
      if (!recordCompletedRunLimit(env, options) && exitResult) {
        getWorkerFailover()?.recordSuccess(env.AGENT_HARNESS);
      }
      cleanupHint();
      settle(exitResult);
    });
    spawned.once("error", () => {
      job.onClose();
      exitResult = false;
      if (terminationTimer) clearTimeout(terminationTimer);
      cleanupHint();
      settle(false);
    });
  };

  const initial = pinAutomationEnv(options.env, options.harnessPin);
  hintDir = initial.hintDir;
  start(initial.env);

  return {
    completion,
    terminate: beginTermination,
    outcome: () => outcomeHint,
    deferral: () => deferral,
  };
}

/**
 * Record a usage limit the child's agent hit after finishing its output (the
 * child then exits without the usage-limit code).
 *
 * @returns True when the child reported one
 */
function recordCompletedRunLimit(
  env: Record<string, string | undefined>,
  options: { env: Record<string, string | undefined>; harnessPin?: string },
): boolean {
  const reported = readReportedUsageLimit(env[USAGE_LIMIT_FILE_ENV]);
  if (!reported) return false;
  const failover = getWorkerFailover();
  if (!failover) return true;
  if (options.harnessPin) failover.recordLimit(options.harnessPin, reported);
  else
    harnessRoute(failover, options.env).usageLimit(
      env.AGENT_HARNESS ?? failover.activeName,
      reported,
    );
  return true;
}

/**
 * Reset time and harness for a child that exited on a usage limit with no
 * harness left to take over: the pinned harness's recorded window, else the
 * chain's earliest reset, else the child's own hint.
 */
function usageLimitDeferral(
  env: Record<string, string | undefined>,
  harnessPin: string | undefined,
  failover: WorkerFailover | null,
  pinnedUntil: number | undefined,
): AutomationDeferral {
  const now = Date.now();
  const harness = harnessPin ?? env.AGENT_HARNESS ?? failover?.activeName;
  const untilMs =
    pinnedUntil ??
    (harnessPin ? undefined : harnessRunBlockedUntil(env, failover, now)) ??
    usageLimitRetryAt(readUsageLimitHint(env[USAGE_LIMIT_FILE_ENV]), now);
  return { untilMs, ...(harness ? { harness } : {}) };
}

/**
 * Record what a pinned harness's exit says about it, so the scheduler and "Run
 * now" stop launching runs into the same usage limit or network block.
 *
 * @returns The usage-limit window's end, when one was recorded
 */
function recordPinnedExit(
  code: number,
  env: Record<string, string | undefined>,
  harnessPin: string | undefined,
  failover: WorkerFailover | null,
): number | undefined {
  if (!harnessPin || !failover) return undefined;
  if (code === PROVIDER_BLOCKED_EXIT_CODE) failover.reportProviderBlocked(harnessPin);
  if (code !== USAGE_LIMIT_EXIT_CODE) return undefined;
  return failover.recordLimit(harnessPin, readUsageLimitHint(env[USAGE_LIMIT_FILE_ENV]));
}

/** Record a failover exit on the run's chain; true when no entry can take over. */
function recordRouteExit(
  code: number,
  env: Record<string, string | undefined>,
  route: HarnessRoute,
  harness: string,
): boolean {
  if (code === USAGE_LIMIT_EXIT_CODE) {
    return route.usageLimit(harness, readUsageLimitHint(env[USAGE_LIMIT_FILE_ENV]));
  }
  if (code === PROVIDER_BLOCKED_EXIT_CODE) return route.providerBlocked(harness);
  return route.startFailure(harness);
}

/** The deferral of a run no harness could take over; a start failure has none. */
function exitDeferral(
  code: number,
  env: Record<string, string | undefined>,
  options: { env: Record<string, string | undefined>; harnessPin?: string },
  failover: WorkerFailover | null,
  pinnedUntil: number | undefined,
): AutomationDeferral | undefined {
  if (code === USAGE_LIMIT_EXIT_CODE) {
    return usageLimitDeferral(env, options.harnessPin, failover, pinnedUntil);
  }
  return code === PROVIDER_BLOCKED_EXIT_CODE
    ? networkBlockDeferral(env, options, failover)
    : undefined;
}

/** Deferral of a run whose harness, and every fallback, the provider refused. */
function networkBlockDeferral(
  env: Record<string, string | undefined>,
  options: { env: Record<string, string | undefined>; harnessPin?: string },
  failover: WorkerFailover | null,
): AutomationDeferral {
  const harness = options.harnessPin ?? env.AGENT_HARNESS ?? failover?.activeName;
  const chain = runHarnessChain(options.env);
  const untilMs =
    (options.harnessPin
      ? failover?.heldUntil(options.harnessPin)
      : chain
        ? failover?.manager.usableAtMs(chain)
        : failover?.chainUsableAtMs()) ?? Date.now() + PROVIDER_BLOCK_COOLDOWN_MS;
  return { untilMs, networkBlock: true, ...(harness ? { harness } : {}) };
}

function pinAutomationEnv(
  base: Record<string, string | undefined>,
  harnessPin?: string,
): {
  env: Record<string, string | undefined>;
  hintDir?: string;
} {
  const failover = getWorkerFailover();
  if (!failover) {
    return { env: harnessPin ? pinnedHarnessChildEnv(base, harnessPin) : base };
  }
  const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
  const hintPath = join(hintDir, "hint.json");
  // A pinned entry keeps the agent it named (no failover overlay); its
  // usage-limit exit is recorded but never re-spawned on another harness.
  const env = harnessPin
    ? pinnedChildEnvWithHint(base, harnessPin, hintPath)
    : failover.childEnv(base, hintPath);
  return { env, hintDir };
}
