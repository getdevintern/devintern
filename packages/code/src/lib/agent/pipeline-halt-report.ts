import { writeFileSync } from "fs";
import { join } from "path";
import { runContext } from "../cli/context";
import { isShuttingDown } from "../cli/shutdown-state";
import { REMAINING_WORK_LABEL } from "../code-host/pr-body";
import { resolveOutputDir } from "../config/output-dir";
import { getTodoStatusForProject, resolveProjectKey } from "../config/project-settings";
import { recordIncompleteAttempt } from "../state/retry-state";
import type { DeliveryState } from "./run-harness-finalize";
import { renderRemainingWork } from "./verify-scope";

/**
 * Report a delivery that stopped short: save the incomplete summary, comment on
 * the ticket, and move it back to "To Do".
 */
export async function reportPipelineHalt(
  state: DeliveryState,
  reason: string,
  options: { countAttempt?: boolean } = {},
): Promise<void> {
  // The shutdown handler already reported this; a second report would contradict it.
  if (isShuttingDown()) {
    console.log(`⚠️  Pipeline halted during shutdown: ${reason}`);
    return;
  }
  if (runContext.activeTaskContext) runContext.activeTaskContext.deliveryHalt = reason; // survives a failed file write
  const ctx = state.context;
  const { taskKey, tracker, task } = ctx;
  const remaining = state.briefing.remainingWork();
  const remainingSection =
    remaining.length > 0 ? `## ${REMAINING_WORK_LABEL}\n${renderRemainingWork(remaining)}\n\n` : "";
  const report = `Pipeline stopped: ${reason}\n\n${remainingSection}${state.output}`;
  if (taskKey) {
    try {
      const taskDir = join(resolveOutputDir(), taskKey.toLowerCase());
      writeFileSync(join(taskDir, "implementation-summary-incomplete.md"), report, "utf8");
    } catch (error) {
      console.warn(`⚠️  Failed to save incomplete verification summary: ${error}`);
    }
  }
  if (!(taskKey && tracker && task && !ctx.skipComments)) return;
  try {
    await tracker.postIncompleteImplementationComment(taskKey, report, ctx.taskSummary);
    // A stacked base that closed is not the agent failing the task, so it
    // does not count against the retry gate.
    if (options.countAttempt !== false)
      recordIncompleteAttempt(
        taskKey,
        process.env.TASK_TRACKER || "jira",
        tracker.extractDescriptionText(task),
      );
  } catch (error) {
    console.warn(`⚠️  Failed to post verification failure: ${error}`);
  }
  const todoStatus = getTodoStatusForProject(resolveProjectKey(taskKey, task), ctx.projectSettings);
  if (todoStatus?.trim()) {
    try {
      await tracker.transitionStatus(taskKey, todoStatus.trim());
    } catch (error) {
      console.warn(`⚠️  Failed to move ${taskKey} back to '${todoStatus}': ${error}`);
    }
  }
}
