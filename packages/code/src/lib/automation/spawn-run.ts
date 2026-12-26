/**
 * Starting one automation occurrence as a CLI subprocess: its task file, its
 * arguments, and the environment that attributes the run.
 */

import type { AutomationConfig } from "./config";
import { automationTaskArgs } from "./config";
import type { AutomationAcquirerOptions } from "./acquirer-options";
import { spawnAutomationProcess } from "./automation-process";
import type { SpawnedAutomationRun } from "./automation-process";
import { writeAutomationTaskFile } from "./task-file";
import { workerTaskArgs } from "../acquirers/run-task-cli";
import { applyAgentSelectionEnv, pickAgentSelection } from "../agent/selection";
import { RUN_ORIGIN_ENV } from "../observability/analytics";

/** Environment markers the task pipeline reads to attribute scheduled runs. */
export const AUTOMATION_ORIGIN_ENV = RUN_ORIGIN_ENV;
export const AUTOMATION_ID_ENV = "DEVINTERN_AUTOMATION_ID";
/** Origin recorded for dashboard-triggered ("Run now") automation runs. */
export const MANUAL_ORIGIN_ENV_VALUE = "manual";

export interface AutomationRunContext {
  cwd: string;
  env: Record<string, string | undefined>;
  repo?: string;
  /**
   * Explicit directory for occurrence task files. When omitted, files go to
   * the workspace `automations/` directory.
   */
  taskFileDir?: string;
  release(): void | Promise<void>;
}

/**
 * Per-run CLI args for one automation occurrence: the per-automation policy
 * resolver wins when present; otherwise the shared per-task flags (a factory
 * for live-reload freshness) and finally `workerTaskArgs()`, always with the
 * automation's `open_pr` policy applied so the default per-task flags cannot
 * turn PR creation on for an automation that has it off.
 */
export function resolveAutomationRunArgs(
  automation: AutomationConfig,
  options: Pick<AutomationAcquirerOptions, "automationArgs" | "extraArgs">,
): string[] {
  if (options.automationArgs) return options.automationArgs(automation);
  const extraArgs = options.extraArgs;
  const base = typeof extraArgs === "function" ? extraArgs() : (extraArgs ?? workerTaskArgs());
  return automationTaskArgs(automation, base);
}

/**
 * Attribution env for an automation subprocess: the run origin (`scheduled`
 * for occurrences, `manual` for dashboard "Run now") plus the owning
 * schedule id.
 */
export function automationRunEnv(
  automation: AutomationConfig,
  base?: Record<string, string | undefined>,
  originValue: string = "scheduled",
): Record<string, string | undefined> {
  return {
    ...applyAgentSelectionEnv({ ...base }, pickAgentSelection(automation)),
    [AUTOMATION_ORIGIN_ENV]: originValue,
    [AUTOMATION_ID_ENV]: automation.id,
  };
}

export function defaultSpawnRun(
  automation: AutomationConfig,
  context: AutomationRunContext,
  extraArgs: string[],
  originValue: string,
  terminationGraceMs?: number,
): SpawnedAutomationRun {
  const taskFile = writeAutomationTaskFile(automation, context);
  return spawnAutomationProcess(
    process.execPath,
    [process.argv[1] as string, taskFile, ...extraArgs],
    {
      cwd: context.cwd,
      env: automationRunEnv(automation, context.env, originValue),
      // A pinned harness must survive the failover child-env pin (see
      // `pinAutomationEnv`); entries without one keep workspace failover.
      harnessPin: automation.harness,
      terminationGraceMs,
    },
  );
}

/**
 * Manual ("Run now") spawn: the identical pipeline as a scheduled run — same
 * materialized task file, same CLI arguments, same working directory and env —
 * with only the run-origin marker set to `manual` so run records stay
 * distinguishable in the dashboard.
 */
export function spawnManualAutomationRun(
  automation: AutomationConfig,
  context: AutomationRunContext,
  extraArgs: string[],
  terminationGraceMs?: number,
): SpawnedAutomationRun {
  return defaultSpawnRun(
    automation,
    context,
    extraArgs,
    MANUAL_ORIGIN_ENV_VALUE,
    terminationGraceMs,
  );
}
