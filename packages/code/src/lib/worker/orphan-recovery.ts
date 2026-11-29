/**
 * Orphaned-run recovery
 *
 * Bridges crash detection to task resumption. When a worker dies mid-task
 * (power cut, crash, `kill -9`), the run row stays `in_progress` in the
 * queue database and the ticket stays stranded in its "In Progress" status
 * with no comment — the graceful SIGINT/SIGTERM feedback path never ran.
 *
 * On startup, before any acquirer picks new work, the worker:
 *
 * 1. Reaps every leftover `in_progress` run (all origins) — the existing
 *    `reapOrphanedRuns` behavior, kept intact.
 * 2. For each orphaned *task* run with a tracker ticket key, approximates
 *    the graceful-shutdown UX: posts the same processing-failure comment
 *    (reusing {@link reportTaskFailure}) and moves the ticket back to its
 *    To Do status, so the normal query can consider it again.
 *
 * No duplicate execution: the posted comment plus the recorded incomplete
 * attempt feed the existing retry gate, so a requeued-but-unchanged ticket
 * is skipped on the next pickup exactly like any other reported failure.
 * It re-runs only when the ticket changes (edit, comment) or `--force` is
 * used — the documented manual behavior is unchanged.
 *
 * Guards against noisy or harmful notifications:
 *
 * - **Remote completion** — a ticket that no longer sits in the configured
 *   "In Progress" status (Done, In Review, or moved by a human) is left
 *   alone; recovery never clobbers progress that happened after the crash.
 * - **Very old orphans** — runs started before the cutoff (default 7 days)
 *   are reaped silently; they were most likely already handled manually.
 * - **Non-ticket runs** — scheduled automations recover via their own lease
 *   machinery and PR-scoped runs have their own comment flows, so only
 *   `task`-origin runs with a real ticket key get tracker feedback.
 *
 * Best-effort throughout: tracker and storage failures degrade to the old
 * reap-only behavior with a warning, never a startup failure.
 */

import { isMarkdownFilePath } from "@devintern/task-trackers";

import type { ProjectSettings } from "../../types/settings";
import type { FailureAttemptRecorder } from "../task/failure-feedback";
import { reportTaskFailure } from "../task/failure-feedback";
import { recordIncompleteAttemptForTeam, retryStateKey } from "../state/retry-state";
import type { RunRecord, RunStore } from "../state/run-recorder";
import { resolveSessionPickup } from "../state/session-pickup";
import type { SessionPickupDecision } from "../state/session-pickup";
import type { TaskTrackerClient } from "../trackers/client";

/** Reason posted on tickets whose run was orphaned by a dead worker. */
export const ORPHANED_RUN_REASON =
  "The worker exited unexpectedly (crash or power loss) while this task was in progress, " +
  "before a pull request could be created";

/** Orphans older than this are reaped silently (likely handled manually). */
export const DEFAULT_ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How many orphaned runs to consider per startup (bound tracker feedback). */
const MAX_ORPHANS = 50;

/**
 * Tracker binding for one orphaned run: the client that posts its ticket
 * feedback plus the settings that client's tracker resolves statuses with.
 * Fields left unset fall back to the matching {@link OrphanRecoveryDeps} field.
 */
export interface OrphanRunTracker {
  tracker: TaskTrackerClient;
  trackerType?: string;
  projectKeyFor?: (taskKey: string) => string;
  getInProgressStatus?: (projectKey: string) => string | null | undefined;
  getTodoStatus?: (projectKey: string) => string | null | undefined;
}

export interface OrphanRecoveryDeps {
  runStore: RunStore;
  /**
   * Tracker client for ticket feedback. Omitted (e.g. tracker credentials
   * unavailable) → reap-only with a warning, matching the old behavior.
   * Ignored when `trackerFor` is set.
   */
  tracker?: TaskTrackerClient;
  /**
   * Per-run tracker resolver for workspaces with several trackers (multi-team).
   * A run it returns `undefined` for is reaped without ticket feedback; the
   * resolver is expected to warn about it.
   */
  trackerFor?: (run: RunRecord) => OrphanRunTracker | undefined;
  /** Tracker identifier stored with the retry state (`TASK_TRACKER`). */
  trackerType?: string;
  /** Resolve the tracker project key for a task key (defaults per tracker env). */
  projectKeyFor?: (taskKey: string) => string;
  /** Resolve the configured In Progress status for a project (null = unknown). */
  getInProgressStatus?: (projectKey: string) => string | null | undefined;
  /** Resolve the configured To Do status for a project (null = unknown). */
  getTodoStatus?: (projectKey: string) => string | null | undefined;
  /**
   * Retry-gate recorder (default is the shared store). It receives the
   * team-scoped row key ({@link retryStateKey}), not the bare task key, so
   * teams sharing a ticket key keep separate retry state.
   */
  recordAttempt?: FailureAttemptRecorder;
  /** Skip feedback for runs started before `now - maxAgeMs`. */
  maxAgeMs?: number;
  /** Present tense "now", overridable in tests. */
  now?: number;
  /**
   * Session-pickup resolver (injected for tests). Defaults to reconstructing
   * branch + report from the run store for the orphaned run.
   */
  resolvePickup?: (run: RunRecord) => Promise<SessionPickupDecision>;
  /**
   * Optional existence probe for a run's recorded branch, letting orphan
   * recovery classify resume/fresh with the same criteria as the pipeline
   * (`refs/heads` or `refs/remotes/origin`). The fleet caller supplies a
   * repo-scoped probe; when absent (non-fleet/simple mode) the record is
   * trusted. Ignored when `resolvePickup` is injected.
   */
  branchExists?: (branch: string, run: RunRecord) => boolean | Promise<boolean>;
  /**
   * Optional probe for commits on a run's recorded branch ahead of its target
   * base, letting orphan recovery resume a legacy/interrupted run whose branch
   * has work but whose implementation report is missing. When absent or false,
   * such a run falls back to the failure/requeue path.
   */
  hasLandedCommits?: (branch: string, run: RunRecord) => boolean | Promise<boolean>;
  log?: typeof console.log;
  warn?: typeof console.warn;
}

export interface OrphanRecoveryResult {
  /** Leftover `in_progress` runs marked failed (all origins). */
  reaped: number;
  /** Orphaned task runs that received tracker feedback. */
  recovered: number;
  /** Orphaned task runs deliberately left alone (stale, moved on, no key). */
  skipped: number;
  /**
   * Orphaned task runs with complete recorded state (branch + prior report)
   * that should be resumed rather than restarted. The caller schedules them.
   */
  resumable: RunRecord[];
  /**
   * Reaped `local`-origin (ad-hoc) run ids whose finish rules were deferred:
   * the post-lock injected-task recovery decides whether each is resumed, so
   * the caller must hand these to `recoverOrphanedInjectedTasks` (via
   * `deferredRunIds`) instead of notifying them here.
   */
  deferredRunIds: number[];
}

/**
 * Detect runs abandoned by a previous worker instance, reap them, and give
 * the affected tickets the same interrupt feedback a graceful shutdown
 * would have. Never throws.
 */
export async function recoverOrphanedTaskRuns(
  deps: OrphanRecoveryDeps,
): Promise<OrphanRecoveryResult> {
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const now = deps.now ?? Date.now();
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_ORPHAN_MAX_AGE_MS;

  let orphans: RunRecord[] = [];
  try {
    orphans = deps.runStore.listRuns({ status: "in_progress", origin: "task", limit: MAX_ORPHANS });
  } catch (error) {
    warn(`⚠️  Could not list in-progress runs for recovery: ${(error as Error).message}`);
  }

  // Reap first (all origins) — the pre-existing behavior this module builds on.
  // Defer the finish rules until the resume decision below: a run this startup
  // is about to resume must not raise a false "will not be retried" alarm.
  let reapedIds: number[] = [];
  try {
    reapedIds = deps.runStore.reapOrphanedRunIds({ notify: false });
  } catch (error) {
    warn(`⚠️  Could not reap orphaned runs: ${(error as Error).message}`);
  }
  const reaped = reapedIds.length;
  const resumable: RunRecord[] = [];
  // Ad-hoc (`local`) runs are the post-lock injected-task recovery's job: it
  // alone knows whether the row is auto-resumed, so it must apply the
  // skipRetriesExhausted decision. Defer them instead of notifying here.
  const deferredRunIds: number[] = [];
  // Tickets this recovery deliberately left alone (moved on, stale, or
  // unreadable tracker state). The pre-existing reap marks their runs `failed`,
  // so the retries_exhausted rule would alarm about a task recovery itself
  // decided was handled — skip that one rule for them.
  const skippedTicketKeys = new Set<string>();
  // Emit the deferred finish rules: a resumable run skips only the
  // retries_exhausted alarm (it continues as a new run), while every other
  // reaped run is evaluated exactly as before.
  const notifyReaped = (): void => {
    const resumed = new Set(resumable.map((run) => run.id));
    for (const runId of reapedIds) {
      let run: RunRecord | null = null;
      try {
        run = deps.runStore.getRun(runId);
      } catch {
        // A read failure must not drop the notification: notify as before.
      }
      if (run?.origin === "local") {
        deferredRunIds.push(runId);
        continue;
      }
      const leftAlone = run?.taskKey !== undefined && skippedTicketKeys.has(ticketKeyOf(run));
      deps.runStore.notifySettledRun(
        runId,
        resumed.has(runId) || leftAlone ? { skipRetriesExhausted: true } : {},
      );
    }
  };

  if (reaped === 0) {
    return { reaped, recovered: 0, skipped: 0, resumable: [], deferredRunIds: [] };
  }

  // PR, automation, and error-monitor runs have no tracker ticket to repair.
  // Reaping them is sufficient and must not initialize or warn about a task
  // tracker merely because a non-ticket subprocess was interrupted.
  if (orphans.length === 0) {
    notifyReaped();
    return { reaped, recovered: 0, skipped: 0, resumable: [], deferredRunIds };
  }

  const bindings = resolveOrphanTrackers(deps, orphans, warn);

  if (bindings.size === 0) {
    warn(
      `⚠️  ${orphans.length} orphaned task run(s) from the previous worker marked failed, ` +
        "but no tracker client is available to notify their tickets",
    );
    notifyReaped();
    return { reaped, recovered: 0, skipped: 0, resumable: [], deferredRunIds };
  }

  log(
    `🔁 ${orphans.length} in-progress task run(s) left behind by the previous worker; ` +
      "recovering affected tickets before picking up new work",
  );

  let recovered = 0;
  let skipped = 0;
  const notified = new Set<string>();
  const resolvePickup =
    deps.resolvePickup ??
    ((run: RunRecord) =>
      resolveSessionPickup({
        runStore: deps.runStore,
        taskKey: run.taskKey ?? "",
        runId: run.id,
        scope: run,
        ...(deps.branchExists
          ? { branchExists: (branch: string) => deps.branchExists!(branch, run) }
          : {}),
        ...(deps.hasLandedCommits
          ? { hasLandedCommits: (session) => deps.hasLandedCommits!(session.branch, run) }
          : {}),
      }));

  for (const run of orphans) {
    const taskKey = run.taskKey;
    const binding = bindings.get(run.id);
    if (!taskKey || !binding) {
      continue;
    }
    // Teams on different trackers can share a key (`20`), so dedupe per team.
    const ticketKey = ticketKeyOf(run);
    if (notified.has(ticketKey)) {
      continue;
    }
    notified.add(ticketKey);
    const { tracker, trackerType, projectKeyFor, getInProgressStatus, getTodoStatus } = binding;

    if (isMarkdownFilePath(taskKey)) {
      // Markdown "tickets" are local files; automations recover via their
      // next occurrence, so there is nothing to notify.
      skipped++;
      continue;
    }

    if (now - run.startedAt > maxAgeMs) {
      log(
        `⏭️  Orphaned run for ${taskKey} started more than ${Math.round(maxAgeMs / 86_400_000)} day(s) ago; leaving the ticket alone`,
      );
      skippedTicketKeys.add(ticketKey);
      skipped++;
      continue;
    }

    // Avoid clobbering remote progress: only tickets still sitting in the
    // configured In Progress status were stranded by the crash.
    const projectKey = projectKeyFor(taskKey);
    const inProgressStatus = getInProgressStatus?.(projectKey)?.trim();
    let movedToInProgress = false;
    try {
      const task = await tracker.getTask(taskKey);
      const currentStatus = task.status?.trim();
      if (inProgressStatus && currentStatus !== inProgressStatus) {
        log(
          `⏭️  ${taskKey} is now '${currentStatus ?? "unknown"}' (not '${inProgressStatus}'); ` +
            "assuming it was handled after the crash and leaving it alone",
        );
        skippedTicketKeys.add(ticketKey);
        skipped++;
        continue;
      }
      movedToInProgress = Boolean(inProgressStatus);
    } catch (error) {
      warn(`⚠️  Could not fetch ${taskKey} to recover it: ${(error as Error).message}`);
      skippedTicketKeys.add(ticketKey);
      skipped++;
      continue;
    }

    // Session pickup: when the interrupted run left complete recorded state
    // (a branch and its own implementation report), resume it instead of
    // reporting a failure and re-running from scratch. Only the ticket status
    // guard above still allowing an In Progress ticket reaches this point.
    let pickup: SessionPickupDecision = { kind: "fresh", reason: "not evaluated" };
    try {
      pickup = await resolvePickup(run);
    } catch (error) {
      warn(`⚠️  Could not evaluate session pickup for ${taskKey}: ${(error as Error).message}`);
    }
    if (pickup.kind === "resume") {
      log(
        `♻️  ${taskKey} has resumable state from run #${pickup.session.runId} ` +
          `(branch '${pickup.session.branch}'); scheduling a pickup instead of a fresh retry`,
      );
      resumable.push(run);
      continue;
    }

    await reportTaskFailure({
      taskKey,
      reason: ORPHANED_RUN_REASON,
      // The child handled interruption feedback. Still retry the transition:
      // its comment may have succeeded while moving back to To Do failed.
      skipComment: run.cleanStop,
      tracker,
      trackerType,
      projectKey,
      movedToInProgress,
      getTodoStatus: () => getTodoStatus?.(projectKey),
      // Key on the orphan's team: the retry gate in that team's next run reads
      // the row through its own `DEVINTERN_WORKSPACE_TEAM`.
      recordAttempt: deps.recordAttempt
        ? (key, type, description) =>
            deps.recordAttempt!(retryStateKey(key, run.team), type, description)
        : (key, type, description) =>
            recordIncompleteAttemptForTeam(key, run.team, type, description),
      log,
      warn,
    });
    recovered++;
  }

  if (recovered > 0) {
    log(
      `✅ Recovered ${recovered} orphaned ticket(s): failure feedback handled and moved back to ` +
        "To Do. They re-run when the ticket changes (see the posted comment).",
    );
  }
  if (resumable.length > 0) {
    log(
      `♻️  ${resumable.length} orphaned ticket(s) have resumable state and will continue from ` +
        "their recorded branch and report instead of restarting.",
    );
  }
  notifyReaped();
  return { reaped, recovered, skipped, resumable, deferredRunIds };
}

/** An {@link OrphanRunTracker} with every fallback from the deps applied. */
type ResolvedOrphanTracker = Required<
  Pick<OrphanRunTracker, "tracker" | "trackerType" | "projectKeyFor">
> &
  Pick<OrphanRunTracker, "getInProgressStatus" | "getTodoStatus">;

/**
 * Resolve the tracker binding of each orphan: `trackerFor` when set (a throw
 * reads as unmapped), else the single `tracker`. Unmapped runs are absent.
 */
function resolveOrphanTrackers(
  deps: OrphanRecoveryDeps,
  orphans: RunRecord[],
  warn: typeof console.warn,
): Map<number, ResolvedOrphanTracker> {
  const resolved = new Map<number, ResolvedOrphanTracker>();
  for (const run of orphans) {
    let binding: OrphanRunTracker | undefined;
    try {
      binding = deps.trackerFor ? deps.trackerFor(run) : deps.tracker && { tracker: deps.tracker };
    } catch (error) {
      warn(
        `⚠️  Could not resolve a tracker for orphaned run #${run.id}: ${(error as Error).message}`,
      );
    }
    if (!binding) continue;
    resolved.set(run.id, {
      tracker: binding.tracker,
      trackerType: binding.trackerType ?? deps.trackerType ?? process.env.TASK_TRACKER ?? "jira",
      projectKeyFor: binding.projectKeyFor ?? deps.projectKeyFor ?? defaultProjectKeyFor,
      getInProgressStatus: binding.getInProgressStatus ?? deps.getInProgressStatus,
      getTodoStatus: binding.getTodoStatus ?? deps.getTodoStatus,
    });
  }
  return resolved;
}

/** Dedupe key for an orphan's ticket: the team (when recorded) plus task key. */
function ticketKeyOf(run: RunRecord): string {
  return run.team ? `${run.team}\u0000${run.taskKey ?? ""}` : (run.taskKey ?? "");
}

/**
 * Best-effort project key for a task key, mirroring the CLI's env-based
 * resolution (tracker-specific env wins; otherwise the `PROJ-1` prefix).
 */
export function defaultProjectKeyFor(taskKey: string): string {
  return projectKeyFromEnv(taskKey, process.env.TASK_TRACKER || "jira", process.env);
}

/**
 * {@link defaultProjectKeyFor} for an explicit tracker type and environment,
 * e.g. a workspace team's tracker env.
 */
export function projectKeyFromEnv(
  taskKey: string,
  trackerType: string,
  env: Record<string, string | undefined>,
): string {
  const envKey: Record<string, string | undefined> = {
    trello: env.TRELLO_DEFAULT_BOARD_ID,
    github: env.GITHUB_REPO,
    gitlab: env.GITLAB_PROJECT,
    "azure-devops": env.AZURE_DEVOPS_PROJECT,
    asana: env.ASANA_DEFAULT_PROJECT_GID,
  };
  return envKey[trackerType.toLowerCase()] || taskKey.split("-")[0] || taskKey;
}

// ---------------------------------------------------------------------------
// Settings resolution for status names: the workspace's `[trackers]` table,
// loaded by the caller (see `loadWorkspaceTrackerSettings`).
// ---------------------------------------------------------------------------

/**
 * Resolve a status name (`inProgressStatus` / `todoStatus` / `prStatus`) for
 * a project from settings. Mirrors the CLI's resolution: tracker-specific
 * section first, tracker-specific env key fallback for the project key's
 * meaning is handled by the caller; legacy top-level `projects` applies to
 * Jira only.
 */
export function resolveStatusName(
  settings: ProjectSettings | null,
  trackerType: string,
  projectKey: string,
  field: "inProgressStatus" | "todoStatus" | "prStatus",
): string | undefined {
  if (!settings) {
    return undefined;
  }
  const tracker = trackerType.toLowerCase();
  const section = settings[tracker as keyof ProjectSettings] as
    | { projects?: Record<string, Record<string, unknown>> }
    | undefined;
  const projectConfig = section?.projects?.[projectKey];
  const fromSection = projectConfig?.[field];
  if (typeof fromSection === "string") {
    return fromSection;
  }

  // Trello cards key settings by board; a single configured board stands in
  // for an unlisted one (same fallback the pipeline uses).
  if (tracker === "trello") {
    const boardKeys = Object.keys(section?.projects ?? {});
    const fallback = boardKeys.length === 1 ? (boardKeys[0] as string) : undefined;
    if (fallback) {
      const single = section?.projects?.[fallback]?.[field];
      if (typeof single === "string") {
        return single;
      }
    }
  }

  if (tracker === "jira") {
    const legacy = (settings.projects?.[projectKey] as Record<string, unknown> | undefined)?.[
      field
    ];
    if (typeof legacy === "string") {
      return legacy;
    }
  }

  return undefined;
}
