/**
 * `[workspace].mode = "automations_only"`: the worker runs only scheduled
 * `[[automations]]` (all with `open_pr = false`) and `devintern worker add`
 * tasks, whatever credentials are present. Tracker polling, Sentry monitors,
 * estimations, relay events, PR review / @mention handling, CI fixes,
 * conflict resolution, base sync, auto-merge, and stacked-PR maintenance are
 * off, and no task opens a PR.
 *
 * Every gate calls {@link isAutomationsOnly}; nothing else reads the mode, so
 * the list of gates is `rg isAutomationsOnly`.
 */

import type { AutomationConfig } from "../automation/config";
import type { EstimationConfig } from "../automation/estimation-config";
import type { ErrorMonitorConfig, WorkerMode, WorkspaceSettings } from "./config-types";
import { readString } from "./config-readers";

export type { WorkerMode };

/** Accepted `[workspace].mode` values. */
export const WORKER_MODES: readonly WorkerMode[] = ["full", "automations_only"];

/** Reason shown for everything the mode turns off (doctor, logs). */
export const AUTOMATIONS_ONLY_REASON = "automations-only mode";

/** Handlers {@link isAutomationsOnly} turns off, in the order the doctor lists them. */
export const AUTOMATIONS_ONLY_DISABLED_HANDLERS = [
  "tracker polling",
  "Sentry monitors",
  "estimations",
  "relay events",
  "PR creation",
  "PR review feedback",
  "@mentions",
  "CI fixes",
  "conflict resolution",
  "base sync",
  "auto-merge",
  "stacked PR maintenance",
] as const;

/** Type guard for a `[workspace].mode` value. */
export function isWorkerMode(value: unknown): value is WorkerMode {
  return typeof value === "string" && (WORKER_MODES as readonly string[]).includes(value);
}

/** Whether the workspace runs in automations-only mode. The single gate every handler reads. */
export function isAutomationsOnly(config: { workspace: Pick<WorkspaceSettings, "mode"> }): boolean {
  return config.workspace.mode === "automations_only";
}

/** Parse `[workspace].mode`; unset is `full`. */
export function readWorkerMode(
  workspaceTable: Record<string, unknown>,
  errors: string[],
): WorkerMode {
  const raw = readString(workspaceTable, "mode", "[workspace]", errors);
  if (raw === undefined || isWorkerMode(raw)) return raw ?? "full";
  errors.push(`[workspace].mode must be one of: ${WORKER_MODES.join(", ")}.`);
  return "full";
}

/** Reject `[[automations]]` with `open_pr = true` in automations-only mode. */
export function validateAutomationsOnly(
  workspace: Pick<WorkspaceSettings, "mode">,
  automations: readonly Pick<AutomationConfig, "id" | "openPr">[],
  errors: string[],
): void {
  if (!isAutomationsOnly({ workspace })) return;
  for (const automation of automations) {
    if (!automation.openPr) continue;
    errors.push(
      `[[automations]] "${automation.id}" has open_pr = true, but [workspace].mode = "automations_only" opens no PRs. ` +
        "Set open_pr = false, or remove [workspace].mode.",
    );
  }
}

/** `[[estimations]]` the worker schedules: none in automations-only mode. */
export function scheduledEstimations(config: {
  workspace: Pick<WorkspaceSettings, "mode">;
  estimations: EstimationConfig[];
}): EstimationConfig[] {
  return isAutomationsOnly(config) ? [] : config.estimations;
}

/** Enabled `[[error_monitors]]` the worker polls: none in automations-only mode. */
export function polledErrorMonitors(config: {
  workspace: Pick<WorkspaceSettings, "mode">;
  errorMonitors: ErrorMonitorConfig[];
}): ErrorMonitorConfig[] {
  return isAutomationsOnly(config) ? [] : config.errorMonitors.filter((source) => source.enabled);
}

/**
 * Why ad-hoc task dependencies (`--after`, `Depends on:`) are refused, or
 * `undefined` when they are allowed. The gate waits for a dependency's PR to
 * merge or stacks on its pushed branch; in automations-only mode no task
 * opens a PR, so a dependent would wait forever or build on work it cannot see.
 */
export function injectedDependenciesUnsupported(config: {
  workspace: Pick<WorkspaceSettings, "mode">;
}): string | undefined {
  if (!isAutomationsOnly(config)) return undefined;
  return (
    'task dependencies need PRs, and [workspace].mode = "automations_only" opens none. ' +
    "Enqueue the task once its dependency has finished, or remove [workspace].mode."
  );
}
