/**
 * Ad-hoc tasks a caller delegated earlier, with their status and a short
 * result, so a coding agent can recover its own tasks in a long session (the
 * MCP `list_my_tasks` tool). The full result stays in `worker task show`.
 */

import type { InjectedTask, InjectedTaskFilter, InjectedTaskStore } from "../state/injected-tasks";
import { workspaceDbPath } from "./paths";
import { readDelegatedTaskResult, taskResultOptions } from "./task-result";
import type { DelegatedTaskResult, ReadTaskResultOptions } from "./task-result";

/** The parts of a {@link DelegatedTaskResult} worth listing. */
type ShortTaskResult = Pick<
  DelegatedTaskResult,
  "outcome" | "prUrl" | "prState" | "error" | "remainingWork" | "verification"
>;

/** One listed task. */
export interface DelegatedTaskEntry {
  taskKey: string;
  repo: string;
  title: string;
  status: InjectedTask["status"];
  /** ISO-8601 creation time. */
  createdAt: string;
  idempotencyKey?: string;
  parentRunId?: number;
  dependsOn?: string[];
  dependencyState?: string;
  /** Set once the task settled. */
  result?: ShortTaskResult;
}

function isSettled(status: InjectedTask["status"]): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

function shortResult(result: DelegatedTaskResult): ShortTaskResult {
  return {
    outcome: result.outcome,
    ...(result.prUrl ? { prUrl: result.prUrl } : {}),
    ...(result.prState ? { prState: result.prState } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.remainingWork ? { remainingWork: result.remainingWork } : {}),
    verification: result.verification,
  };
}

/**
 * List ad-hoc tasks matching every filter, newest first.
 *
 * @param store - Workspace queue store
 * @param workspaceDir - Workspace home (run history and config)
 * @param filter - Parent run, idempotency-key prefix, and creation time
 * @param limit - Most tasks returned
 */
export function listDelegatedTasks(
  store: InjectedTaskStore,
  workspaceDir: string,
  filter: InjectedTaskFilter,
  limit: number,
): DelegatedTaskEntry[] {
  const optionsByRepo = new Map<string, ReadTaskResultOptions>();
  const resultOptions = (repo: string): ReadTaskResultOptions => {
    let options = optionsByRepo.get(repo);
    if (!options) {
      options = taskResultOptions(workspaceDir, repo);
      optionsByRepo.set(repo, options);
    }
    return options;
  };
  return store.listMatching(filter, limit).map((task) => ({
    taskKey: task.taskKey,
    repo: task.repo,
    title: task.title,
    status: task.status,
    createdAt: new Date(task.createdAt).toISOString(),
    ...(task.idempotencyKey ? { idempotencyKey: task.idempotencyKey } : {}),
    ...(task.parentRunId !== undefined ? { parentRunId: task.parentRunId } : {}),
    ...(task.dependsOn.length > 0 ? { dependsOn: task.dependsOn } : {}),
    ...(task.status === "pending" && task.dependencyState
      ? { dependencyState: task.dependencyState }
      : {}),
    ...(isSettled(task.status)
      ? {
          result: shortResult(
            readDelegatedTaskResult(workspaceDbPath(workspaceDir), task, resultOptions(task.repo)),
          ),
        }
      : {}),
  }));
}
