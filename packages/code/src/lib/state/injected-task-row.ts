/**
 * The `injected_tasks` row as the rest of DevIntern sees it, and its decoding
 * from SQLite. Split out of `injected-tasks.ts` (the store) to keep that file
 * within its length budget; the store re-exports these types.
 */

import type { AgentSelection } from "../agent/selection";
import type { DependencyMode } from "../dependencies/gate";
import { isDependencyMode } from "../dependencies/gate";
import { decodeTaskThreadTarget } from "../notifications/task-thread-target";
import type { TaskThreadTarget } from "../notifications/task-thread-target";
import { decodeAgentSelection } from "./injected-task-files";

export type InjectedTaskStatus = "pending" | "running" | "done" | "failed" | "cancelled";

/** Who withdrew a pending row (`worker cancel` or the dashboard Cancel action). */
export type InjectedCancelActor = "cli" | "dashboard";

/**
 * Why a pending task with dependencies cannot be claimed yet: `waiting` for a
 * dependency to progress, or `blocked` by one that failed or whose PR closed
 * without merging. Unset when the task has no dependencies or is claimable.
 */
export type InjectedDependencyState = "waiting" | "blocked";

/** One ad-hoc task enqueued for a workspace repo. */
export interface InjectedTask {
  id: number;
  /** Generated local key (`local-<slug>`); also the branch name component. */
  taskKey: string;
  /** `[[repos]]` name the task is pinned to. */
  repo: string;
  /**
   * `[[teams]]` name whose credentials the run layers (`worker add --team`).
   * Unset: the worker uses the repo's single fixed team, if any.
   */
  team?: string;
  title: string;
  body: string;
  /** Absolute path of the markdown prompt materialized for this task. */
  taskFile: string;
  idempotencyKey?: string;
  /** Who enqueued it (`local:add` unless overridden). */
  actor: string;
  status: InjectedTaskStatus;
  message?: string;
  /**
   * How many times startup recovery has automatically resumed this row after a
   * worker restart. Persisted so a restart loop cannot re-run the task forever;
   * manual `worker add --resume` / dashboard re-queue is not counted.
   */
  autoResumeCount: number;
  /**
   * Pid of the detached task child most recently spawned for this row. Persisted
   * so startup recovery can refuse to resume while a hard-killed worker's child
   * is still alive and could race the replacement run in the same branch.
   */
  childPid?: number;
  /**
   * When that child was recorded (epoch ms). A recorded pid outlives the process
   * it names — the OS recycles pids and a reboot restarts the table — so the
   * probe compares this with the live process's start time and treats a
   * mismatched (recycled) pid as dead.
   */
  childStartedAt?: number;
  /**
   * Consecutive times a claimed run came back `deferred` (the harness chain
   * could not start or was usage-limited). Persisted so a harness that keeps
   * failing cannot re-run the task forever; reset by an explicit re-queue.
   */
  deferCount: number;
  /** Earliest claim time (epoch ms) after a deferral backoff; unset = now. */
  notBefore?: number;
  /** Task keys (any repo in the workspace) this task waits on; empty when it has none. */
  dependsOn: string[];
  /** How it waits on {@link dependsOn}; set whenever it has dependencies. */
  dependencyMode?: DependencyMode;
  /** Last gate verdict recorded by the worker (or at enqueue). */
  dependencyState?: InjectedDependencyState;
  /** Human reason for {@link dependencyState}, naming the dependency. */
  dependencyReason?: string;
  /** Dependency the latest claim stacked this row's branch on, when stacked. */
  stackedOn?: string;
  createdAt: number;
  startedAt?: number;
  /** When the row settled; for a `cancelled` row, the cancel time. */
  finishedAt?: number;
  /** Who cancelled the row (set only when `status` is `cancelled`). */
  cancelledBy?: InjectedCancelActor;
  /** Optional operator reason given with the cancel. */
  cancelReason?: string;
  /** When a cancellation was requested for the running row (epoch ms). */
  cancelRequestedAt?: number;
  /** Who requested the running cancellation (`cli` or `dashboard`). */
  cancelRequestedBy?: InjectedCancelActor;
  /** Number of accepted edits while the row was pending. */
  editCount: number;
  /** Who produced the most recent edit. */
  lastEditedBy?: string;
  /** When the most recent edit was accepted (epoch ms). */
  lastEditedAt?: number;
  /** Agent run that delegated this task (run lineage), when known. */
  parentRunId?: number;
  /**
   * Harness, model, and effort chosen for this task's runs. A harness pins the
   * run to that agent (no failover); absent fields keep the workspace agent.
   */
  agent?: AgentSelection;
  /**
   * Host thread that delegated this task, when it settled inside one (T3 Code);
   * its result is reported back once the task settles `done` or `failed`.
   */
  threadTarget?: TaskThreadTarget;
}

export interface InjectedTaskRow {
  id: number;
  task_key: string;
  repo: string;
  team: string | null;
  title: string;
  body: string;
  task_file: string;
  idempotency_key: string | null;
  actor: string;
  status: string;
  message: string | null;
  auto_resume_count: number | null;
  child_pid: number | null;
  child_started_at: number | null;
  defer_count: number | null;
  not_before: number | null;
  depends_on?: string | null;
  dependency_mode?: string | null;
  dependency_state?: string | null;
  dependency_reason?: string | null;
  stacked_on?: string | null;
  cancelled_by?: string | null;
  cancel_reason?: string | null;
  cancel_requested_at?: number | null;
  cancel_requested_by?: string | null;
  edit_count?: number | null;
  last_edited_by?: string | null;
  last_edited_at?: number | null;
  parent_run_id?: number | null;
  agent_harness?: string | null;
  agent_model?: string | null;
  agent_effort?: string | null;
  thread_host?: string | null;
  thread_id?: string | null;
  thread_cli_path?: string | null;
  thread_home?: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

/** Decode the stored dependency list; a malformed value reads as none. */
export function parseDependsOn(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string" && key !== "")
      : [];
  } catch {
    return [];
  }
}

/** Column values for a task's captured thread target, in insert order. */
export function threadTargetColumnValues(
  target: TaskThreadTarget | undefined,
): [string | null, string | null, string | null, string | null] {
  if (!target) return [null, null, null, null];
  return [target.host, target.threadId, target.cliPath ?? null, target.home ?? null];
}

/** null → undefined (kept out of the row mapper so its complexity stays low). */
const defined = <T>(value: T | null): T | undefined => value ?? undefined;

export function rowToInjectedTask(row: InjectedTaskRow): InjectedTask {
  const threadTarget = decodeTaskThreadTarget({
    host: row.thread_host,
    threadId: row.thread_id,
    cliPath: row.thread_cli_path,
    home: row.thread_home,
  });
  return {
    id: row.id,
    taskKey: row.task_key,
    repo: row.repo,
    team: defined(row.team),
    title: row.title,
    body: row.body,
    taskFile: row.task_file,
    idempotencyKey: defined(row.idempotency_key),
    actor: row.actor,
    status: row.status as InjectedTaskStatus,
    message: defined(row.message),
    autoResumeCount: row.auto_resume_count ?? 0,
    childPid: defined(row.child_pid),
    childStartedAt: defined(row.child_started_at),
    deferCount: row.defer_count ?? 0,
    notBefore: defined(row.not_before),
    dependsOn: parseDependsOn(row.depends_on),
    dependencyMode: isDependencyMode(row.dependency_mode) ? row.dependency_mode : undefined,
    dependencyState:
      row.dependency_state === "waiting" || row.dependency_state === "blocked"
        ? row.dependency_state
        : undefined,
    dependencyReason: defined(row.dependency_reason),
    ...(row.stacked_on ? { stackedOn: row.stacked_on } : {}),
    createdAt: row.created_at,
    startedAt: defined(row.started_at),
    finishedAt: defined(row.finished_at),
    cancelledBy:
      row.cancelled_by === "cli" || row.cancelled_by === "dashboard" ? row.cancelled_by : undefined,
    cancelReason: defined(row.cancel_reason),
    cancelRequestedAt: defined(row.cancel_requested_at),
    cancelRequestedBy:
      row.cancel_requested_by === "cli" || row.cancel_requested_by === "dashboard"
        ? row.cancel_requested_by
        : undefined,
    editCount: row.edit_count ?? 0,
    lastEditedBy: defined(row.last_edited_by),
    lastEditedAt: defined(row.last_edited_at),
    parentRunId: typeof row.parent_run_id === "number" ? row.parent_run_id : undefined,
    ...decodeAgentSelection(row.agent_harness, row.agent_model, row.agent_effort),
    ...(threadTarget ? { threadTarget } : {}),
  };
}
