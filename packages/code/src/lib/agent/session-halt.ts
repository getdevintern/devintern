import { getTodoStatusForProject, resolveProjectKey } from "../config/project-settings";
import { recordIncompleteAttempt } from "../state/retry-state";
import type { TaskTrackerClient } from "../trackers/client";
import type { ProjectSettings } from "../../types/settings";
import type { Task } from "../../types/task-tracker";

/** What a halted agent session reports to the task tracker. */
export interface SessionHaltTarget {
  taskKey: string;
  taskSummary?: string;
  task: Task;
  tracker: TaskTrackerClient;
}

/**
 * Record an incomplete attempt, so the retry gate skips the ticket until it
 * changes.
 *
 * @param target - Ticket the attempt ran for
 * @param reportedAt - When the ticket was told, by the tracker's clock (default: now)
 */
export function recordAttemptForRetryGate(
  { taskKey, task, tracker }: SessionHaltTarget,
  reportedAt?: number,
): void {
  recordIncompleteAttempt(
    taskKey,
    process.env.TASK_TRACKER || "jira",
    tracker.extractDescriptionText(task),
    reportedAt,
  );
}

/**
 * Post the agent's output as an incomplete-implementation comment and record
 * the attempt for the retry gate. Failures are logged, never thrown.
 *
 * @param target - Ticket to comment on
 * @param stdout - The agent's output, posted as the comment body
 */
export async function postIncompleteAttempt(
  target: SessionHaltTarget,
  stdout: string,
): Promise<void> {
  const { taskKey, taskSummary, task, tracker } = target;
  // No duplicate check here: tasks with an existing incomplete comment are
  // already skipped by the retry gate.
  try {
    await tracker.postIncompleteImplementationComment(taskKey, stdout, taskSummary);
    recordAttemptForRetryGate({ taskKey, task, tracker });
  } catch (commentError) {
    console.warn(`⚠️  Failed to post incomplete implementation comment to JIRA: ${commentError}`);
  }
}

/**
 * Move the ticket back to the project's configured "To Do" status, when one is
 * configured. Failures are logged, never thrown.
 *
 * @param target - Ticket to transition (`task` may be absent)
 * @param projectSettings - Settings that name the "To Do" status
 * @param because - Why, completing "due to …" in the log line
 */
export async function returnTaskToTodo(
  target: { taskKey: string; task?: Task; tracker: TaskTrackerClient },
  projectSettings: ProjectSettings,
  because: string,
): Promise<void> {
  const { taskKey, task, tracker } = target;
  const todoStatus = getTodoStatusForProject(resolveProjectKey(taskKey, task), projectSettings);
  if (!todoStatus?.trim()) return;
  try {
    console.log(`\n🔄 Moving ${taskKey} back to '${todoStatus}' due to ${because}...`);
    await tracker.transitionStatus(taskKey, todoStatus.trim());
    console.log(`✅ Task moved to '${todoStatus}'`);
  } catch (statusError) {
    console.warn(
      `⚠️  Failed to transition task to '${todoStatus}': ${(statusError as Error).message}`,
    );
  }
}
