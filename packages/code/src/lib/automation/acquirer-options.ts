/** Construction options of the automation scheduler. */

import type { RunOrigin } from "../state/run-recorder";
import type { AutomationRunContext, AutomationTrigger } from "./acquirer";
import type { SpawnedAutomationRun } from "./automation-process";
import type { AutomationConfig } from "./config";
import type { TrialRequest, TrialResolution } from "./trial";

/** What an {@link AutomationAcquirer} is built from. */
export interface AutomationAcquirerOptions {
  automations: AutomationConfig[];
  dbPath: string;
  /**
   * Per-task CLI flags; defaults to `--create-pr`. May be a factory so live
   * config reloads (e.g. `[defaults].worker_task_args`) apply to later runs.
   */
  extraArgs?: string[] | (() => string[]);
  /**
   * Per-automation CLI flags; when set this wins over `extraArgs`, so each
   * occurrence's flags can honor its own `open_pr` policy (e.g. workspace
   * flags for PR-opening automations, `--no-git` for the rest).
   */
  automationArgs?: (automation: AutomationConfig) => string[];
  /**
   * Resolve where one occurrence runs; `null` means it is skipped as busy. A
   * {@link JobNotStartedError} means admission was refused (hold or shutdown):
   * a scheduled occurrence then becomes due again.
   */
  resolveContext: (
    automation: AutomationConfig,
    trigger: AutomationTrigger,
  ) => Promise<AutomationRunContext | null>;
  /**
   * Whether the worker rejects new admissions right now. Due occurrences are
   * not claimed while it does. Defaults to never.
   */
  admissionsBlocked?: () => boolean;
  now?: () => number;
  spawnRun?: (automation: AutomationConfig, context: AutomationRunContext) => SpawnedAutomationRun;
  /** Test-only runner override for manual ("Run now") runs. */
  spawnManualRun?: (
    automation: AutomationConfig,
    context: AutomationRunContext,
  ) => SpawnedAutomationRun;
  /** Test-only runner override for trials. */
  spawnTrialRun?: (
    automation: AutomationConfig,
    context: AutomationRunContext,
  ) => SpawnedAutomationRun;
  /** Choose what a trial runs; without it only configured automations can be tried. */
  resolveTrial?: (request: TrialRequest, automations: AutomationConfig[]) => TrialResolution;
  leaseMs?: number;
  heartbeatMs?: number;
  terminationGraceMs?: number;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  setInterval?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
  /** Namespace durable schedule state when another job type reuses this scheduler. */
  stateId?: (automation: AutomationConfig) => string;
  /** User-facing job kind used in log lines; defaults to "automation". */
  jobKind?: string;
  /** Acquirer name override (worker banner / analytics worker mode). */
  name?: string;
  /**
   * Epoch ms until which no agent harness can run this entry, or `null` when
   * one is available. Defaults to the worker failover state: the whole chain
   * for unpinned entries, the pinned harness's own window otherwise.
   */
  harnessBlockedUntil?: (automation: AutomationConfig) => number | null;
  /** `true` while the entry must not run (needs a paid license, open PR limit); it stays due. */
  isHeld?: (automation: AutomationConfig) => boolean;
  /** Workspace home that relative `prompt_file` paths start at; defaults to the resolved one. */
  workspaceDir?: string;
  /** Origin of the failed run recorded for a start failure (default `scheduled`). */
  runOrigin?: RunOrigin;
}
