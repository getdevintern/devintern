/**
 * Post-failure hook for automatic DevIntern defect reports.
 *
 * Runs after the failed run is recorded and tracker feedback is posted, so it
 * can only add information: the run status, tracker comment, and exit code
 * are already decided. Disabled unless `[reporting] auto_report` is on in
 * `workspace.toml` (or `DEVINTERN_AUTO_REPORT` turns it on).
 */

import { VERSION } from "../cli/bootstrap";
import { resolveRuntimeStateDir } from "../config/config-dir";
import { autoReportMessage, autoReportStage, maybeAutoReportFailure } from "../report/auto-report";
import type { AutoReportOutcome } from "../report/auto-report";
import { recordStageForRun } from "../state/run-recorder";
import { loadWorkspaceReportingSettings } from "../workspace/reporting-settings";

export interface DefectReportInput {
  error: unknown;
  taskKey: string;
  /** Run id captured before the run ended; the outcome is recorded on it. */
  runId?: number;
  /** Step that was active when the run failed. */
  failedStep?: string;
}

/** Analyse a failed task run and report a DevIntern defect when enabled. Never throws. */
export async function reportDevInternDefect(input: DefectReportInput): Promise<AutoReportOutcome> {
  let outcome: AutoReportOutcome;
  try {
    outcome = await maybeAutoReportFailure(
      {
        error: input.error,
        taskKey: input.taskKey,
        cliVersion: VERSION,
        ...(input.failedStep ? { failedStep: input.failedStep } : {}),
      },
      {
        // Read per failure, so a workspace.toml edit applies without a restart.
        settings: loadWorkspaceReportingSettings(),
        // Same state directory as `devintern report`: the worker workspace for
        // worker runs, never a `.devintern-code` inside the task's checkout.
        configDir: resolveRuntimeStateDir(),
      },
    );
  } catch (error) {
    outcome = { status: "error", error: (error as Error).message };
  }
  try {
    const message = autoReportMessage(outcome);
    if (message) console.log(message);
    const stage = autoReportStage(outcome);
    if (stage && input.runId !== undefined) {
      recordStageForRun(input.runId, "defect_report", stage);
    }
  } catch {
    // Surfacing the outcome is best-effort.
  }
  return outcome;
}
