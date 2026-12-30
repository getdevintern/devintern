/**
 * Dashboard run retry
 *
 * `POST /api/runs/:id/retry`: validates a run's retry eligibility and
 * dispatches the retry by run type: a scheduled or spawned CLI retry for
 * task runs, a re-run of the producing automation, or a re-queue of the
 * ad-hoc `worker add` row. Every dispatch records the retry audit trail.
 */

import { randomUUID } from "crypto";

import type { ManualTriggerOutcome } from "../automation/acquirer";
import type { RunRecord } from "../state/run-recorder";
import { parseReplyBody } from "../state/injected-task-messages";
import type { InjectedTaskReply } from "../state/injected-task-messages";
import { spawnCliForceRetry } from "../state/run-retry";
import type { RetryActor, SpawnedRetryProcess } from "../state/run-retry";
import {
  injectedChildStillRunningMessage,
  interruptedChildStillRunning,
} from "../workspace/injected-recovery";
import { startTrial } from "./dashboard-automation-trial";
import { parsePackSchedule } from "./pack-schedule";
import { resolveRetryEligibility } from "./dashboard-data";
import type { DashboardData } from "./dashboard-data";
import { MAX_RUNS_LIMIT } from "./dashboard-run-filters";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/**
 * Injectable collaborators for {@link handleRetryRun}, so tests can fake the
 * audit actor and spawned process.
 */
export interface RetryHandlerDeps {
  /** Resolve an optional audit identity; loopback access is the security boundary. */
  resolveActor?: (workingDir: string) => Promise<RetryActor | null>;
  /** Start the CLI retry flow for a task. */
  spawn?: (taskKey: string, workingDir: string) => SpawnedRetryProcess;
  /** Re-run the automation that produced the run (automation-run retries). */
  trigger?: (automationId: string) => Promise<ManualTriggerOutcome>;
}

/** The reply sent with a retry; only an ad-hoc task can deliver one to its agent. */
function replyForRetry(
  raw: unknown,
  actor: string,
  adHoc: boolean,
): ReturnType<typeof parseReplyBody> {
  const body = parseReplyBody(raw, actor);
  return body.ok && body.reply && !adHoc
    ? { ok: false, error: "a message can only be sent when re-queueing an ad-hoc task" }
    : body;
}

/**
 * `POST /api/runs/:id/retry` — re-run this run's task.
 *
 * Safeguards, in order:
 * 1. the run must exist,
 * 2. it must be eligible (failed/escalated/abandoned with a task key),
 * 3. no other retry may be in flight for the task (dashboard or worker — an
 *    `in_progress` run for the same task key also blocks).
 *
 * The action is run-type specific:
 * - Task runs re-invoke the CLI with the tracker key. Two execution modes, picked by the server
 *   options: `schedule` (workspace worker) inserts a `pending` row into the `scheduled_retries`
 *   table which the worker drains through the normal fleet pipeline (routing, per-repo worktree,
 *   env, repo lock) with `--force`; `spawn` (standalone dashboard, default) spawns `devintern
 *   <TASK> --force` as a detached subprocess.
 * - Automation runs re-trigger the automation that produced them (the exact "Run now" pipeline with
 *   the same overlap safeguards). Their `taskKey` is the markdown occurrence file's stem — not a
 *   tracker key — so forcing it would only 404 against the tracker.
 * - Ad-hoc runs (`origin: "local"`) re-queue their durable `injected_tasks` row under the same key,
 *   which the worker's injected-task acquirer drains on its next poll. The row keeps its branch
 *   name, so session pickup can resume the interrupted attempt instead of starting a second
 *   branch/PR.
 *
 * Returns 202 once the retry is queued; the new attempt then shows up in the run list.
 *
 * @param data - Dashboard data source (also owns the in-flight guard)
 * @param idParam - Raw id path segment
 * @param deps - Injected collaborator overrides (tests)
 * @param caller - Who the server resolved as the requester
 * @param raw - Decoded JSON body (`{ message?: string }`, ad-hoc runs only), or undefined
 */
export async function handleRetryRun(
  data: DashboardData,
  idParam: string,
  deps: RetryHandlerDeps = {},
  caller?: string,
  raw?: unknown,
): Promise<ApiResponse> {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }

  const detail = data.getRunDetail(id);
  if (!detail) {
    return { status: 404, body: { error: `run ${id} not found` } };
  }
  const run = detail.run;

  const eligibility = resolveRetryEligibility(data, run);
  if (!eligibility.eligible) {
    return conflict(`not retriable: ${eligibility.reason ?? "unknown reason"}`);
  }

  // The caller the server resolved (`dashboard:<login>`) names who acted.
  const actorLabel =
    caller ?? (await deps.resolveActor?.(data.workingDir))?.email ?? "local-dashboard";

  const body = replyForRetry(raw, actorLabel, eligibility.kind === "injected");
  if (!body.ok) return badRequest(body.error);

  // Automation runs: re-run the automation (its taskKey is only the markdown
  // occurrence file's stem and must never be forced as a tracker key).
  if (eligibility.kind === "automation" && run.automationId) {
    return retryAutomationRun(data, run, id, actorLabel, deps.trigger);
  }

  if (!run.taskKey) {
    return conflict(`not retriable: ${eligibility.reason ?? "unknown reason"}`);
  }
  const taskKey = run.taskKey;

  // A live run blocks every kind of retry (recorded once the worker picks it up).
  const activeRun = data
    .listRuns({ taskKey, limit: MAX_RUNS_LIMIT, offset: 0 })
    .runs.find(
      (candidate) =>
        candidate.status === "in_progress" &&
        candidate.id !== run.id &&
        candidate.team === run.team,
    );
  if (activeRun) {
    return conflict(
      `${taskKey} already has a run in progress (run ${activeRun.id}); wait for it to finish`,
    );
  }

  // Ad-hoc runs: re-queue the durable injected row under the same key. Forcing
  // a `local-…` key through the CLI would 404 against the tracker, and a fresh
  // `worker add` would start a new branch instead of resuming this attempt.
  if (eligibility.kind === "injected") {
    return retryInjectedRun(data, id, taskKey, actorLabel, body.reply);
  }

  return data.retryMode === "schedule"
    ? scheduleTaskRetry(data, run, taskKey, actorLabel)
    : spawnTaskRetry(data, id, taskKey, actorLabel, deps.spawn);
}

/**
 * Schedule mode (workspace worker): queue a `pending` `scheduled_retries` row
 * that the worker drains through the fleet pipeline with `--force`.
 *
 * @param data - Dashboard data source (owns the scheduled-retry and audit stores)
 * @param run - The retried task run
 * @param taskKey - Tracker key forced by the retry
 * @param actorLabel - Audit identity for the trail
 */
function scheduleTaskRetry(
  data: DashboardData,
  run: RunRecord,
  taskKey: string,
  actorLabel: string,
): ApiResponse {
  const id = run.id;
  const store = data.getScheduledRetryStore();
  // Concurrent retries: another dashboard retry for this task.
  if (store.hasActive(taskKey, run.team)) {
    return conflict(`a retry of ${taskKey} is already scheduled or running`);
  }
  // Shared by the queued row and its audit entry, so the entry links to the run.
  const queueClaim = randomUUID();
  const scheduled = store.schedule({
    taskKey,
    runId: id,
    team: run.team,
    repo: run.repo,
    actor: actorLabel,
    queueClaim,
  });
  if (!scheduled.scheduled) {
    return conflict(`a retry of ${taskKey} is already scheduled or running`);
  }
  data.getRetryAuditStore().record({
    runId: id,
    taskKey,
    actor: actorLabel,
    action: "scheduled",
    message: "queued for the worker",
    queueClaim,
  });
  return {
    status: 202,
    body: {
      status: "scheduled",
      runId: id,
      taskKey,
    },
  };
}

/**
 * Spawn mode (standalone dashboard): start `devintern <TASK> --force` as a
 * detached subprocess, debounced by the in-flight retry claim.
 *
 * @param data - Dashboard data source (owns the in-flight guard and audit store)
 * @param id - The retried run's id (audit anchor)
 * @param taskKey - Tracker key forced by the retry
 * @param actorLabel - Audit identity for the trail
 * @param spawnOverride - Test-only spawn override
 */
function spawnTaskRetry(
  data: DashboardData,
  id: number,
  taskKey: string,
  actorLabel: string,
  spawnOverride?: (taskKey: string, workingDir: string) => SpawnedRetryProcess,
): ApiResponse {
  // Concurrent retries: another dashboard retry for this task.
  if (data.hasInflightRetry(taskKey)) {
    return conflict(`a retry of ${taskKey} was just triggered and is starting`);
  }
  if (!data.claimRetry(taskKey)) {
    return conflict(`a retry of ${taskKey} was just triggered and is starting`);
  }

  let spawned: SpawnedRetryProcess;
  try {
    spawned = spawnOverride
      ? spawnOverride(taskKey, data.workingDir)
      : spawnCliForceRetry({ taskKey, workingDir: data.workingDir });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    data.getRetryAuditStore().record({
      runId: id,
      taskKey,
      actor: actorLabel,
      action: "failed",
      message,
    });
    return { status: 500, body: { error: `could not start the retry: ${message}` } };
  }

  data.getRetryAuditStore().record({
    runId: id,
    taskKey,
    actor: actorLabel,
    action: "triggered",
    command: spawned.command,
    pid: spawned.pid,
    ...(spawned.queueClaim ? { queueClaim: spawned.queueClaim } : {}),
  });

  return {
    status: 202,
    body: {
      status: "triggered",
      runId: id,
      taskKey,
      pid: spawned.pid,
      command: spawned.command,
    },
  };
}

/**
 * Re-queue the durable `injected_tasks` row behind an ad-hoc run.
 *
 * The row keeps its `task_key`, so the retried run targets the same
 * `feature/local-<slug>` branch the interrupted attempt recorded and session
 * pickup can hand the prior report to the next agent. Nothing is spawned here:
 * the workspace worker's injected-task acquirer drains the row on its next
 * poll, exactly like a fresh `worker add`.
 *
 * @param data - Dashboard data source (owns the injected-task and audit stores)
 * @param runId - The retried run's id (audit anchor)
 * @param taskKey - Ad-hoc key (`local-…`) naming the row and its branch
 * @param actorLabel - Audit identity for the trail
 */
function retryInjectedRun(
  data: DashboardData,
  runId: number,
  taskKey: string,
  actorLabel: string,
  reply?: InjectedTaskReply,
): ApiResponse {
  const store = data.getInjectedTaskStore();
  const task = store.getByTaskKey(taskKey);
  if (!task) {
    return conflict(
      `not retriable: the ad-hoc queue row for ${taskKey} is gone; re-dispatch it with \`devintern worker add\``,
    );
  }
  if (task.status === "pending" || task.status === "running") {
    return conflict(`ad-hoc task ${taskKey} is already ${task.status} (task #${task.id})`);
  }
  if (task.status === "cancelled") {
    // A pending cancel left no work to continue; a running cancel preserved
    // the attempt's run and branch and may be resumed.
    const hasRun = data.listRuns({ taskKey, limit: 1, offset: 0 }).runs.length > 0;
    if (!hasRun) {
      return conflict(
        `ad-hoc task ${taskKey} was cancelled before it ran; enqueue it again instead of resuming`,
      );
    }
  }
  // Re-queueing force-removes the worktree the surviving child is working in.
  if (interruptedChildStillRunning(task)) {
    return conflict(injectedChildStillRunningMessage(taskKey, task.childPid!));
  }
  const revived = store.requeueSettled(taskKey, {
    includeCancelled: true,
    ...(reply ? { reply } : {}),
  });
  if (!revived) {
    return conflict(`ad-hoc task ${taskKey} moved on; reload the run and try again`);
  }
  data.getRetryAuditStore().record({
    runId,
    taskKey,
    actor: actorLabel,
    action: "scheduled",
    message: "re-queued the interrupted ad-hoc task (resumes its branch)",
  });
  return { status: 202, body: { status: "scheduled", runId, taskKey } };
}

/**
 * Re-run the automation behind a retriable automation run — the same
 * safeguards as the dashboard's "Run now" trigger (configured, no run in
 * progress, spawn-mode debounce), with the retry audit trail recording it. A
 * trial is retried as a trial.
 *
 * @param data - Dashboard data source (owns the in-flight automation guard)
 * @param run - The terminal automation run being retried
 * @param runId - The retried run's id (audit anchor)
 * @param actorLabel - Audit identity for the trail
 * @param triggerOverride - Test-only trigger override
 */
async function retryAutomationRun(
  data: DashboardData,
  run: RunRecord,
  runId: number,
  actorLabel: string,
  triggerOverride?: (automationId: string) => Promise<ManualTriggerOutcome>,
): Promise<ApiResponse> {
  const automationId = run.automationId as string;
  // A trial may be of a pack that is not installed; what it runs is decided when it starts.
  if (!run.trial && !data.getAutomations().some((item) => item.id === automationId)) {
    return {
      status: 404,
      body: { error: `automation "${automationId}" not found; re-enable it in the config first` },
    };
  }

  const activeRun = data.listRuns({ automationId, status: "in_progress", limit: 1, offset: 0 })
    .runs[0];
  if (activeRun) {
    return conflict(
      `automation "${automationId}" already has a run in progress (run ${activeRun.id}); wait for it to finish`,
    );
  }

  if (data.retryMode === "spawn" && !data.claimAutomationRun(automationId)) {
    return conflict(`a manual run of "${automationId}" was just triggered and is starting`);
  }

  const schedule = run.trialSchedule ? parsePackSchedule(run.trialSchedule) : undefined;
  const trigger = run.trial
    ? (id: string) =>
        startTrial(
          data,
          {
            id,
            ...(run.repo ? { repo: run.repo } : {}),
            ...(schedule && "schedule" in schedule ? { schedule: schedule.schedule } : {}),
          },
          actorLabel,
        )
    : (triggerOverride ??
      ((id: string) => data.getAutomationActions().trigger(id, { actor: actorLabel })));
  let outcome: ManualTriggerOutcome;
  try {
    outcome = await trigger(automationId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    data.releaseAutomationRun(automationId);
    data.getRetryAuditStore().record({
      runId,
      taskKey: run.taskKey,
      actor: actorLabel,
      action: "failed",
      message: `automation re-run: ${message}`,
    });
    return { status: 500, body: { error: `could not start the automation re-run: ${message}` } };
  }
  if (!outcome.ok) {
    data.releaseAutomationRun(automationId);
    return conflict(outcome.reason);
  }

  data.getRetryAuditStore().record({
    runId,
    taskKey: run.taskKey,
    actor: actorLabel,
    action: "triggered",
    message: run.trial ? `tried "${automationId}" again` : `re-ran automation "${automationId}"`,
  });

  return {
    status: 202,
    body: {
      status: "triggered",
      runId,
      automationId,
    },
  };
}
