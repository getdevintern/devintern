/**
 * Full details of one ad-hoc task (`devintern worker task show` and
 * `GET /api/tasks/:key`): the complete brief, its audit trail, dependency
 * states, the pinned agent, recent runs, and whether its branch is resumable.
 *
 * `resumable` reuses `session-pickup.ts`: a settled task is resumable when one
 * of its recorded branches (including a preserved `-attempt-N` branch) has
 * commits ahead of its base. The check is best-effort: a missing bare clone or
 * an unreadable branch reads as "not resumable" with that reason.
 */

import type { AgentSelection } from "../agent/selection";
import { classifyDependency, effectiveDependencyMode } from "../dependencies/gate";
import type { DependencyMode, DependencyStatus } from "../dependencies/gate";
import type { InjectedTask, InjectedTaskEdit, InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTaskMessage } from "../state/injected-task-messages";
import type { RunRecord, RunStatus } from "../state/run-recorder";
import { RunStore } from "../state/run-recorder";
import { resolveSessionPickup } from "../state/session-pickup";
import { createInjectedBranchExistsProbe, createInjectedCommitProbe } from "./injected-recovery";
import { workspaceDbPath } from "./paths";
import { readDelegatedTaskResult, taskResultOptions } from "./task-result";
import type { DelegatedTaskResult } from "./task-result";

/** A run shown in the detail view. */
export interface TaskRunSummary {
  id: number;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  branch?: string;
  prUrl?: string;
  prNumber?: number;
  outcomeReason?: string;
}

/**
 * One dependency with its current gate state, and the mode it is evaluated
 * in (`merged` for a dependency in another repo, else the task's mode).
 * `crossRepo` names the dependency's repo when it is not the task's.
 */
export type TaskDependencyDetail = DependencyStatus & { mode: DependencyMode };

/** Everything `worker task show` reports. */
export interface InjectedTaskDetails {
  id: number;
  taskKey: string;
  repo: string;
  team?: string;
  title: string;
  /** Complete markdown brief, never truncated. */
  body: string;
  actor: string;
  status: string;
  message?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  cancelledBy?: "cli" | "dashboard";
  cancelReason?: string;
  cancelRequestedAt?: number;
  dependsOn: TaskDependencyDetail[];
  dependencyMode?: "merged" | "stacked";
  dependencyState?: "waiting" | "blocked";
  dependencyReason?: string;
  stackedOn?: string;
  agent?: AgentSelection;
  /** Run that delegated this task ("from run #N"); absent for a task added outside any run. */
  parentRunId?: number;
  editCount: number;
  lastEditedBy?: string;
  lastEditedAt?: number;
  edits: Array<Omit<InjectedTaskEdit, "id" | "taskKey">>;
  /** Replies sent when the task was re-queued, oldest first. */
  messages: InjectedTaskMessage[];
  runs: TaskRunSummary[];
  resumable: boolean;
  resumableReason: string;
  /** Structured result of the latest settled run; set once the task settled. */
  result?: DelegatedTaskResult;
}

function runSummary(run: RunRecord): TaskRunSummary {
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    ...(run.branch ? { branch: run.branch } : {}),
    ...(run.prUrl ? { prUrl: run.prUrl } : {}),
    ...(run.prNumber !== undefined ? { prNumber: run.prNumber } : {}),
    ...(run.outcomeReason ? { outcomeReason: run.outcomeReason } : {}),
  };
}

/** Task keys are unique per repo in the local scope, matching injected recovery. */
function scopeOf(task: InjectedTask) {
  return { origin: "local", tracker: "local", repo: task.repo } as const;
}

/**
 * Whether the task can continue later from a preserved branch.
 *
 * A pending/running task has not settled, so it is not "resumable" (it is
 * simply queued or in flight). For a settled task, every recorded run branch
 * is probed for commits ahead of its base, newest first; the newest such run is
 * handed to {@link resolveSessionPickup} so a merged PR or a blocked outcome
 * still refuses the resume for the usual reasons.
 */
async function resolveResumable(
  task: InjectedTask,
  runStore: RunStore,
  workspaceDir: string,
  runs: RunRecord[],
): Promise<{ resumable: boolean; reason: string }> {
  if (task.status === "pending" || task.status === "running") {
    return { resumable: false, reason: `task is ${task.status}` };
  }
  const branchExists = createInjectedBranchExistsProbe(workspaceDir);
  const hasLandedCommits = createInjectedCommitProbe(workspaceDir);
  let candidate: RunRecord | undefined;
  for (const run of runs) {
    if (!run.branch) continue;
    if (await hasLandedCommits(run.branch, task)) {
      candidate = run;
      break;
    }
  }
  if (!candidate) {
    return { resumable: false, reason: "no recorded branch has commits ahead of its base" };
  }
  const decision = await resolveSessionPickup({
    runStore,
    taskKey: task.taskKey,
    scope: scopeOf(task),
    runId: candidate.id,
    branchExists: (branch) => branchExists(branch, task),
    hasLandedCommits: ({ branch }) => hasLandedCommits(branch, task),
    reopenSucceeded: {
      notBefore: task.createdAt,
      // The dashboard cannot ask the code host cheaply here. A recorded PR
      // therefore keeps the fresh-branch path (a merged branch must not be
      // resumed); a run without a PR is decided by the commit probe above.
      isChangeRequestOpen: () => undefined,
    },
  });
  return decision.kind === "resume"
    ? { resumable: true, reason: `branch '${decision.session.branch}' has work to continue` }
    : { resumable: false, reason: decision.reason };
}

/** Optional scalar fields of a row, kept out of the async collector. */
function optionalFields(task: InjectedTask): Partial<InjectedTaskDetails> {
  return {
    ...(task.team ? { team: task.team } : {}),
    ...(task.message ? { message: task.message } : {}),
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.cancelledBy ? { cancelledBy: task.cancelledBy } : {}),
    ...(task.cancelReason ? { cancelReason: task.cancelReason } : {}),
    ...(task.cancelRequestedAt !== undefined ? { cancelRequestedAt: task.cancelRequestedAt } : {}),
    ...(task.dependencyMode ? { dependencyMode: task.dependencyMode } : {}),
    ...(task.dependencyState ? { dependencyState: task.dependencyState } : {}),
    ...(task.dependencyReason ? { dependencyReason: task.dependencyReason } : {}),
    ...(task.stackedOn ? { stackedOn: task.stackedOn } : {}),
    ...(task.agent ? { agent: task.agent } : {}),
    ...(task.parentRunId !== undefined ? { parentRunId: task.parentRunId } : {}),
    ...(task.lastEditedBy ? { lastEditedBy: task.lastEditedBy } : {}),
    ...(task.lastEditedAt !== undefined ? { lastEditedAt: task.lastEditedAt } : {}),
  };
}

/**
 * Collect the detail view for one ad-hoc task.
 *
 * @param store - Readable injected-task store
 * @param workspaceDir - Workspace home (repo clones for the resume probe)
 * @param taskKey - Ad-hoc key
 * @param options - Optional run store (the caller may already own one)
 * @returns The details, or null when no row has the key
 */
export async function collectInjectedTaskDetails(
  store: InjectedTaskStore,
  workspaceDir: string,
  taskKey: string,
  options: { runStore?: RunStore } = {},
): Promise<InjectedTaskDetails | null> {
  const task = store.getByTaskKey(taskKey);
  if (!task) return null;
  const ownedRunStore = options.runStore ? undefined : new RunStore(workspaceDbPath(workspaceDir));
  const runStore = options.runStore ?? ownedRunStore!;
  try {
    const runs = runStore.listRuns({ taskKey, limit: 50, offset: 0 });
    const dependencies =
      task.dependsOn.length > 0
        ? store.dependencyFacts(task.dependsOn, task.repo).map((facts) => ({
            ...classifyDependency(facts),
            mode: effectiveDependencyMode(task.dependencyMode ?? "merged", facts),
          }))
        : [];
    const resumable = await resolveResumable(task, runStore, workspaceDir, runs);
    const settled = task.status !== "pending" && task.status !== "running";
    return {
      id: task.id,
      taskKey: task.taskKey,
      repo: task.repo,
      title: task.title,
      body: task.body,
      actor: task.actor,
      status: task.status,
      createdAt: task.createdAt,
      ...optionalFields(task),
      dependsOn: dependencies,
      editCount: task.editCount,
      edits: store.listEdits(taskKey).map((edit) => ({
        actor: edit.actor,
        editedAt: edit.editedAt,
        previousTitle: edit.previousTitle,
        previousBody: edit.previousBody,
        previousDependsOn: edit.previousDependsOn,
        ...(edit.previousDependencyMode
          ? { previousDependencyMode: edit.previousDependencyMode }
          : {}),
        ...(edit.previousAgent ? { previousAgent: edit.previousAgent } : {}),
      })),
      messages: store.listMessages(taskKey),
      runs: runs.map(runSummary),
      resumable: resumable.resumable,
      resumableReason: resumable.reason,
      ...(settled
        ? {
            result: readDelegatedTaskResult(
              workspaceDbPath(workspaceDir),
              task,
              taskResultOptions(workspaceDir, task.repo),
            ),
          }
        : {}),
    };
  } finally {
    ownedRunStore?.close();
  }
}
