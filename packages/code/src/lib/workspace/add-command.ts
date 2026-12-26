/**
 * `devintern worker add` — enqueue a one-off task against a workspace repo.
 *
 * Materializes the caller's title/body as a local markdown task file, then
 * inserts a durable row into the workspace DB so the running worker picks it
 * up on its next poll and runs it through the normal pipeline (checkout,
 * agent, PR). No tracker ticket is required, and the repo is named explicitly
 * so `[[routing.rules]]` are not consulted.
 *
 * Non-interactive by default: returns after enqueue. `--wait` blocks until
 * the run settles and exits with its success/failure status (or
 * {@link WAIT_CANCELLED_EXIT_CODE} when the row is cancelled first); `--json` emits a
 * single machine-readable object on stdout (human diagnostics go to stderr).
 */

import { readFileSync } from "fs";

import { listHarnesses } from "@devintern/agent-harness";

import type { AgentSelection } from "../agent/selection";
import { rawWorkspaceFlag, reportCommandFailure, stepContextFor } from "../cli/command-failure";
import type { CommandFailure } from "../cli/command-failure";
import { dependencyErrorCode, errorDetails, showTaskStep } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import { LockManager } from "../lock-manager";
import type { PidLiveness } from "../lock-manager";
import { readWorkerHarnessPause } from "../observability/harness-pause";
import type { WorkerHarnessPause } from "../observability/harness-pause";
import { injectedDependenciesUnsupported } from "./worker-mode";
import { mergeUnobservableRepos } from "./dependency-hosts";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { injectedTaskHasRun } from "./injected-task-runs";
import { repoGitHubSlug } from "./env";
import { isTrialRun, TRIAL_DELEGATION_REFUSAL } from "../automation/trial-env";
import { enqueueInjectedTask, InjectedTaskDependencyError } from "./injected-enqueue";
import { resolveDependencyMode } from "../dependencies/gate";
import type { DependencyMode } from "../dependencies/gate";
import { describeCancellation } from "./injected-cancel";
import {
  injectedChildStillRunningMessage,
  interruptedChildStillRunning,
} from "./injected-recovery";
import { injectedTasksDir, workspaceDbPath, workspaceEnvPath, workspaceStateDir } from "./paths";
import {
  loadAddWorkspace,
  recordTaskOutput,
  resolveAddTarget,
  applyResumeThreadOptOut,
} from "./add-target";
import type { AddTarget } from "./add-target";
import { checkAutomationAccess } from "./add-access";
import { checkAddSuggestion, markAddSuggestion } from "./add-suggestion";
import { parseWorkerAddArgs, workerAddUsage } from "./add-args";
import {
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  WAIT_CANCELLED_EXIT_CODE,
  waitEndDetails,
  waitForTasks,
} from "./task-wait";
import type { SettledTaskRow } from "./task-wait";
import { formatTaskResultLines, readDelegatedTaskResult, taskResultOptions } from "./task-result";
import type { AddOptions } from "./add-args";

export { parseWorkerAddArgs } from "./add-args";
export type { AddOptions, ParsedAddArgs } from "./add-args";

export { isReplacementWorkerStarting, WAIT_CANCELLED_EXIT_CODE } from "./task-wait";

/** Printed instead of "No worker is running" when the worker lock cannot be verified. */
const UNVERIFIED_WORKER_NOTICE =
  "Could not verify the worker from this sandbox; the task is queued durably.";

export interface WorkerAddOptions {
  /** Human-readable status sink (defaults to stdout). */
  log?: (message: string) => void;
  /** Failure sink (defaults to stderr). */
  error?: (message: string) => void;
  /** Reads stdin for `--body-file -`; injectable for tests. */
  readStdin?: () => string;
  /** Override the restart grace (`WORKER_RESTART_GRACE_MS`); injectable for tests. */
  restartGraceMs?: number;
  /** Override how often `--wait` re-reads the task row; injectable for tests. */
  waitPollIntervalMs?: number;
  /** Environment read for `DEVINTERN_RUN_ID` / `DEVINTERN_RUN_OUTPUTS`; injectable for tests. */
  env?: NodeJS.ProcessEnv;
  /** Audit actor recorded on the task (default `local:add`; the dashboard passes its caller). */
  actor?: string;
  /**
   * Validated harness/model/effort pinned on a new task (the MCP `delegate_task`
   * tool; validate with `parseAgentEdit`). Not a CLI flag.
   */
  agent?: AgentSelection;
  /**
   * Explicit delegating thread id (the MCP `delegate_task` `thread_id`); wins
   * over `T3CODE_THREAD_ID` in the environment. Not a CLI flag.
   */
  threadId?: string;
  /** `false` opts out of reporting (MCP `notify_thread: false`). Not a CLI flag. */
  notifyThread?: boolean;
}

function displayPath(path: string): string {
  const home = process.env.HOME;
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** The task's repository: the new target's, or the resumed row's. */
function addedRepoName(
  selectedDir: string,
  target: AddTarget | null,
  resumeKey: string | undefined,
): string | undefined {
  if (target) return target.repo.name;
  if (!resumeKey) return undefined;
  const store = new InjectedTaskStore(workspaceDbPath(selectedDir));
  try {
    return store.getByTaskKey(resumeKey)?.repo;
  } finally {
    store.close();
  }
}

/**
 * Enqueue a one-off task for a workspace repo.
 *
 * @returns Process exit code (0 on enqueue, or the run's status with `--wait`).
 */
export async function runWorkerAdd(
  args: string[],
  options: WorkerAddOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));

  const parsed = parseWorkerAddArgs(args);
  if (parsed.kind === "help") {
    log(workerAddUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    return reportCommandFailure(
      {
        code: "invalid_arguments",
        message: parsed.message,
        hints: ["   Run `devintern worker add --help` for usage."],
        subject: { command: "worker add" },
      },
      { json: args.includes("--json"), log, error },
      stepContextFor(rawWorkspaceFlag(args)),
    );
  }
  const { options: add } = parsed;

  // With `--json`, stdout is reserved for the single result object: route every
  // human/status diagnostic (license line, "Enqueued…", the `--wait` spinner)
  // to stderr so `devintern worker add … --json | jq .` parses cleanly.
  const status = add.json ? error : log;
  const steps = stepContextFor(add.workspacePath);
  const fail = (failure: CommandFailure) =>
    reportCommandFailure(failure, { json: add.json, log, error }, steps);
  const selectedDir = steps.workspaceDir;

  const loaded = loadAddWorkspace(steps.configPath);
  if (!loaded.ok) return fail(loaded.failure);
  const config = loaded.value;

  // `--resume` re-queues an existing row, so title/body/repo resolution (and
  // their validation) apply only to a new enqueue.
  let target: AddTarget | null = null;
  if (!add.resume) {
    const resolved = resolveAddTarget(config, add, args, {
      readStdin: options.readStdin ?? readStdin,
      env: options.env ?? process.env,
      ...(options.agent ? { agent: options.agent } : {}),
      threadId: options.threadId,
      notifyThread: options.notifyThread,
      noNotifyThread: add.noNotifyThread,
      warn: status,
    });
    if (!resolved.ok) return fail(resolved.failure);
    target = resolved.value;
  }

  const repoName = addedRepoName(selectedDir, target, add.resume);
  const denied = await checkAutomationAccess(selectedDir, status, config, repoName);
  if (denied) return fail(denied);

  // `"unknown"`: the lock was taken in another PID namespace (this command runs
  // inside a PID-isolated sandbox), so a live worker cannot be ruled out.
  const workerRunning: PidLiveness =
    LockManager.readLockStatus(selectedDir, ".worker.lock")?.running ?? false;
  if (workerRunning === false && add.wait) {
    return fail({
      code: "no_worker",
      message: "--wait needs a running worker, but none is active for this workspace.",
      hints: ["   Start it with `devintern worker`, or drop --wait to enqueue durably."],
    });
  }

  const store = new InjectedTaskStore(workspaceDbPath(selectedDir));
  try {
    const context: TaskContext & { workerRunning: PidLiveness } = {
      store,
      selectedDir,
      steps,
      fail,
      workerRunning,
      log,
      error,
      status,
      wait: add.wait,
      json: add.json,
      waitTimeoutSeconds: add.waitTimeoutSeconds,
      restartGraceMs: options.restartGraceMs,
      waitPollIntervalMs: options.waitPollIntervalMs,
      dependencyModeDefault: config.defaults.dependencyMode,
      dependenciesUnsupported: injectedDependenciesUnsupported(config),
      mergeUnobservable: mergeUnobservableRepos(config),
      noNotifyThread: add.noNotifyThread,
      message: add.message,
      ...(options.actor ? { actor: options.actor } : {}),
    };
    if (add.resume) {
      return await resumeTask(add.resume, context);
    }
    if (!target) {
      return fail({
        code: "unexpected_error",
        message: "Could not resolve the task's repo and body.",
      });
    }
    if (add.suggestion) {
      const refused = checkAddSuggestion(
        workspaceDbPath(selectedDir),
        store,
        { suggestion: add.suggestion, idempotencyKey: add.idempotencyKey },
        steps,
      );
      if (refused) return fail(refused);
    }
    // `await` is load-bearing: without it the surrounding `finally` would
    // `store.close()` while `reportTask`/`waitForTask` is still polling.
    return await enqueueNewTask(add, target, context);
  } catch (enqueueError) {
    // Filesystem/DB failures (including a sandbox denying writes to the
    // workspace state) must not escape as a minified stack trace: agents parse
    // stderr and the exit code, and the raw Node error is not actionable.
    return fail(enqueueFailure(enqueueError, selectedDir));
  } finally {
    store.close();
  }
}

/**
 * Explain why an enqueue could not be written, with the fix for the common
 * permission/sandbox denial.
 *
 * @param cause - Error thrown while writing the prompt file or queue row.
 * @param workspaceDir - Workspace home, for the paths an operator must grant.
 */
function enqueueFailure(cause: unknown, workspaceDir: string): CommandFailure {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const denied = code === "EACCES" || code === "EPERM" || code === "EROFS";
  return {
    code: denied ? "write_failed" : "unexpected_error",
    message: `Could not enqueue the task: ${detail}`,
    ...(denied
      ? {
          hints: [
            "   The workspace state must be writable by this process.",
            `   Grant write access to ${displayPath(injectedTasksDir(workspaceDir))} and ` +
              `${displayPath(workspaceStateDir(workspaceDir))}`,
            "   (under a sandbox, add them to AGENT_SANDBOX_WRITABLE_PATHS).",
          ],
        }
      : {}),
  };
}

/** Shared sinks + task state threaded through the enqueue/report/wait paths. */
interface TaskContext {
  log: (message: string) => void;
  error: (message: string) => void;
  /** Human/status sink: stderr under `--json`, else stdout. */
  status: (message: string) => void;
  wait: boolean;
  json: boolean;
  /** `--wait` deadline in seconds; `0` = no limit, undefined = the default. */
  waitTimeoutSeconds?: number;
  /** How long `--wait` tolerates a missing worker; defaults to the constant. */
  restartGraceMs?: number;
  /** How often `--wait` re-reads the task row; defaults to the constant. */
  waitPollIntervalMs?: number;
  store: InjectedTaskStore;
  selectedDir: string;
  /** Workspace the next steps of a failure name. */
  steps: StepContext;
  /** Report a failure (stderr, plus the `--json` error object) and return its exit code. */
  fail: (failure: CommandFailure) => number;
  /** `[defaults].dependency_mode` of the selected workspace. */
  dependencyModeDefault?: DependencyMode;
  /** Audit actor recorded on a new task. */
  actor?: string;
  /** `--no-notify-thread` on a resume clears the row's captured thread. */
  noNotifyThread?: boolean;
  /** `--message`: the person's reply stored with a `--resume`. */
  message?: string;
  /** Set in automations-only mode: dependencies are rejected with this reason. */
  dependenciesUnsupported?: string;
  /** Repos whose PR merges cannot be observed; a cross-repo dependency on one is rejected. */
  mergeUnobservable?: ReadonlyMap<string, string>;
  /**
   * ISO-8601 end of the earliest usage-limit window when every harness in the
   * worker's chain is limited (set once the task row is known to be pending).
   */
  harnessPausedUntil?: string;
}

/** Create the markdown file + durable row, then optionally wait. */
async function enqueueNewTask(
  add: AddOptions,
  target: AddTarget,
  ctx: TaskContext & { workerRunning: PidLiveness },
): Promise<number> {
  const { repo, body } = target;
  const { store, selectedDir, workerRunning, log, status } = ctx;
  // Only an active (pending/running) task dedupes; a settled one under the
  // same key is history and a new occurrence is enqueued.
  let enqueued: ReturnType<typeof enqueueInjectedTask>;
  try {
    enqueued = enqueueInjectedTask(store, selectedDir, {
      repo: repo.name,
      ...(add.team ? { team: add.team } : {}),
      title: add.title,
      body,
      idempotencyKey: add.idempotencyKey,
      actor: ctx.actor ?? "local:add",
      ...(target.lineage.parentRunId !== undefined
        ? { parentRunId: target.lineage.parentRunId }
        : {}),
      ...(target.threadTarget ? { threadTarget: target.threadTarget } : {}),
      after: add.after,
      agent: target.agent,
      dependencyMode: resolveDependencyMode({
        override: add.dependencyMode,
        configured: ctx.dependencyModeDefault,
        stackMaintained: repoGitHubSlug(repo) !== undefined,
      }),
      ...(ctx.dependenciesUnsupported
        ? { dependenciesUnsupported: ctx.dependenciesUnsupported }
        : {}),
      ...(ctx.mergeUnobservable ? { mergeUnobservable: ctx.mergeUnobservable } : {}),
    });
  } catch (dependencyError) {
    if (!(dependencyError instanceof InjectedTaskDependencyError)) throw dependencyError;
    return ctx.fail({
      code: dependencyErrorCode(dependencyError.message),
      message: dependencyError.message,
      hints: ["   No task was enqueued."],
    });
  }
  const { task, deduplicated, ignoredDependencies } = enqueued;
  if (add.suggestion) {
    markAddSuggestion(
      workspaceDbPath(selectedDir),
      { suggestion: add.suggestion, taskKey: task.taskKey, actor: ctx.actor ?? "local:add" },
      ctx.error,
    );
  }
  if (deduplicated) {
    return await reportTask(task, ctx);
  }
  recordTaskOutput(task, target.lineage, status);
  if (ignoredDependencies.length > 0) {
    status(
      `⚠️  Ignoring 'Depends on:' ${ignoredDependencies.join(", ")}: no ad-hoc task with that key ` +
        "in this workspace (use --after to require one).",
    );
  }
  if (task.dependsOn.length === 0 && add.dependencyMode !== undefined) {
    status(
      `⚠️  ${add.dependencyMode === "stacked" ? "--stack" : "--wait-merge"} has no effect ` +
        "without --after or a 'Depends on:' line.",
    );
  }

  const pause = readHarnessPause(selectedDir);
  if (!add.json) {
    status(`✅ Enqueued ${task.taskKey} for repo "${task.repo}" (task #${task.id}).`);
    if (target.credentialTeam) {
      status(`   Credentials: team "${target.credentialTeam}" (env_file and [teams.env]).`);
    }
    if (task.parentRunId !== undefined) {
      status(`   Sourced from run #${task.parentRunId}.`);
    }
    if (task.dependsOn.length > 0) {
      status(
        `   Depends on ${task.dependsOn.join(", ")} (${task.dependencyMode ?? "merged"} mode)` +
          (task.dependencyState ? `; ${task.dependencyState}: ${task.dependencyReason}` : ""),
      );
    }
    if (workerRunning === "unknown") {
      status(`ℹ️  ${UNVERIFIED_WORKER_NOTICE}`);
    } else if (!workerRunning) {
      status("⚠️  No worker is running; the task stays queued until one starts.");
    } else if (!pause) {
      status("   The worker picks it up on its next poll.");
    }
  }
  const paused = warnHarnessPause(pause, ctx);
  if (!add.json) status(`   Prompt: ${displayPath(task.taskFile)}`);

  if (!add.wait) {
    if (add.json) log(JSON.stringify({ ...serialize(task), deduplicated: false, ...paused }));
    return 0;
  }
  return await waitForTask(
    task.id,
    { ...ctx, ...paused, deduplicated: false, taskKey: task.taskKey },
    task,
  );
}

function serialize(
  task: Pick<InjectedTask, "id" | "taskKey" | "repo" | "status"> &
    Partial<
      Pick<InjectedTask, "dependsOn" | "dependencyMode" | "dependencyState" | "dependencyReason">
    >,
): {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  dependsOn?: string[];
  dependencyMode?: DependencyMode;
  dependencyState?: string;
  dependencyReason?: string;
} {
  const dependent = task.dependsOn !== undefined && task.dependsOn.length > 0;
  return {
    id: task.id,
    taskKey: task.taskKey,
    repo: task.repo,
    status: task.status,
    ...(dependent
      ? {
          dependsOn: task.dependsOn,
          dependencyMode: task.dependencyMode ?? "merged",
          ...(task.status === "pending" && task.dependencyState
            ? { dependencyState: task.dependencyState, dependencyReason: task.dependencyReason }
            : {}),
        }
      : {}),
  };
}

/** Best-effort read of the worker's harness-chain pause; never throws. */
function readHarnessPause(selectedDir: string): WorkerHarnessPause | null {
  try {
    return readWorkerHarnessPause(selectedDir, workspaceDbPath(selectedDir));
  } catch {
    return null;
  }
}

/** Fallback harness suggested when the whole chain is usage-limited. */
const FALLBACK_HARNESS_SUGGESTIONS = ["codex", "claude-code", "opencode"];

/** A registered harness not already in the chain, for the fallback hint. */
function suggestFallbackHarness(chain: readonly string[]): string {
  const candidates = [
    ...FALLBACK_HARNESS_SUGGESTIONS,
    ...listHarnesses().map((harness) => harness.name),
  ];
  return candidates.find((name) => !chain.includes(name)) ?? "codex";
}

/**
 * Warn (on the status sink, so stderr under `--json`) that the pending task
 * cannot start until the earliest usage-limit window of the worker's chain
 * elapses, plus a `--wait` timeout warning when its deadline ends earlier.
 *
 * @returns The `harnessPausedUntil` JSON field, or `{}` when not exhausted.
 */
function warnHarnessPause(
  pause: WorkerHarnessPause | null,
  ctx: TaskContext,
): { harnessPausedUntil?: string } {
  if (!pause) return {};
  const until = new Date(pause.untilMs).toISOString();
  const chain = pause.chain.join(",");
  ctx.status(
    `⏳ Every agent harness in AGENT_HARNESS (${chain}) is usage-limited until ${until}; ` +
      "the worker starts this task after that.",
  );
  const example = [...pause.chain, suggestFallbackHarness(pause.chain)].join(",");
  ctx.status(
    `   Add a fallback harness (e.g. AGENT_HARNESS=${example} in ` +
      `${displayPath(workspaceEnvPath(ctx.selectedDir))}) to keep working through limits.`,
  );
  if (ctx.wait) {
    const timeoutSeconds = ctx.waitTimeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
    if (timeoutSeconds > 0 && Date.now() + timeoutSeconds * 1000 < pause.untilMs) {
      ctx.status(
        `⚠️  --wait-timeout (${timeoutSeconds}s) ends before that reset; ` +
          "the wait will likely time out before the task can start.",
      );
    }
  }
  return { harnessPausedUntil: until };
}

/**
 * Emit the single result for a settled task: the JSON object (with its
 * structured `result`) under `--json`, otherwise a human success/failure line
 * followed by a short result block. Returns the process exit code.
 */
function emitSettled(task: SettledTaskRow, deduplicated: boolean, ctx: TaskContext): number {
  const result = readDelegatedTaskResult(
    workspaceDbPath(ctx.selectedDir),
    task,
    taskResultOptions(ctx.selectedDir, task.repo),
  );
  if (task.status === "cancelled") {
    const detail = describeCancellation(task);
    const message = `${task.taskKey} was cancelled${detail ? ` ${detail}` : ""} before it ran`;
    if (ctx.json) {
      ctx.log(
        JSON.stringify({
          ...serialize(task),
          deduplicated,
          message,
          result,
          ...errorDetails("task_cancelled", ctx.steps, { taskKey: task.taskKey }),
        }),
      );
    } else {
      ctx.error(`⛔ ${message}`);
      for (const line of formatTaskResultLines(result)) ctx.error(line);
    }
    return WAIT_CANCELLED_EXIT_CODE;
  }
  if (ctx.json) {
    ctx.log(
      JSON.stringify({
        ...serialize(task),
        deduplicated,
        ...(task.status === "failed"
          ? { error: task.message ?? "task pipeline did not complete cleanly" }
          : {}),
        result,
        ...(task.status === "failed"
          ? errorDetails("task_failed", ctx.steps, { taskKey: task.taskKey })
          : {}),
      }),
    );
  } else if (task.status === "failed") {
    ctx.error(`❌ ${task.taskKey} failed${task.message ? `: ${task.message}` : ""}`);
    for (const line of formatTaskResultLines(result)) ctx.error(line);
  } else {
    ctx.log(`✅ ${task.taskKey} finished.`);
    for (const line of formatTaskResultLines(result)) ctx.log(line);
  }
  return task.status === "failed" ? 1 : 0;
}

/** Report an existing (idempotent) task, waiting on it when requested. */
async function reportTask(task: InjectedTask, ctx: TaskContext): Promise<number> {
  if (!ctx.json) {
    ctx.status(
      `ℹ️  Idempotency key already used by ${task.taskKey} (task #${task.id}, status: ${task.status}).`,
    );
  }
  // Only a still-pending row is waiting on a harness; a running one started.
  const paused =
    task.status === "pending" ? warnHarnessPause(readHarnessPause(ctx.selectedDir), ctx) : {};
  if (!ctx.wait) {
    if (ctx.json) ctx.log(JSON.stringify({ ...serialize(task), deduplicated: true, ...paused }));
    return 0;
  }
  if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
    return emitSettled(task, true, ctx);
  }
  return await waitForTask(
    task.id,
    { ...ctx, ...paused, deduplicated: true, taskKey: task.taskKey },
    task,
  );
}

/** `--resume` of a task that has not settled: report it (or wait on it) instead of queueing it twice. */
async function reportActiveTask(task: InjectedTask, ctx: TaskContext): Promise<number> {
  const { taskKey } = task;
  // The current attempt would never see the reply, so refuse it out loud.
  if (ctx.message !== undefined) {
    return ctx.fail({
      code: "conflict",
      message: `${taskKey} is already ${task.status}, so your message was not saved. Send it when you re-queue the task after it settles.`,
      subject: { taskKey },
      nextSteps: [showTaskStep(ctx.steps, taskKey)],
    });
  }
  // `--no-notify-thread` also applies to a task that is still active: the
  // captured target is forgotten so its later settlement is not reported.
  applyResumeThreadOptOut(ctx.store, taskKey, ctx.noNotifyThread);
  ctx.status(`ℹ️  ${taskKey} is already ${task.status} (task #${task.id}); not re-queued.`);
  const paused =
    task.status === "pending" ? warnHarnessPause(readHarnessPause(ctx.selectedDir), ctx) : {};
  if (!ctx.wait) {
    if (ctx.json) ctx.log(JSON.stringify({ ...serialize(task), deduplicated: true, ...paused }));
    return 0;
  }
  return await waitForTask(task.id, { ...ctx, ...paused, deduplicated: true, taskKey }, task);
}

/**
 * Re-queue a settled ad-hoc task by key (`worker add --resume`).
 *
 * The row keeps its `task_key`, so the rerun targets the same
 * `feature/local-<slug>` branch the interrupted attempt recorded and session
 * pickup can hand the prior report to the next agent. An already-active row is
 * reported instead of queued twice.
 */
async function resumeTask(
  taskKey: string,
  ctx: TaskContext & { workerRunning: PidLiveness },
): Promise<number> {
  const { store, workerRunning } = ctx;
  if (isTrialRun()) {
    return ctx.fail({ code: "delegation_disabled", message: TRIAL_DELEGATION_REFUSAL });
  }
  const task = store.getByTaskKey(taskKey);
  if (!task) {
    return ctx.fail({
      code: "not_found",
      message: `No ad-hoc task "${taskKey}" in this workspace.`,
      hints: ["   Enqueue it with `devintern worker add --title ...`."],
    });
  }
  if (task.status === "pending" || task.status === "running") {
    return await reportActiveTask(task, ctx);
  }
  // A cancelled row was withdrawn on purpose. A pending cancel produced no
  // work, so it cannot be resumed; a running cancel preserved the attempt's
  // branch and run, so `--resume` continues that work.
  if (task.status === "cancelled") {
    const detail = describeCancellation(task);
    if (!injectedTaskHasRun(workspaceDbPath(ctx.selectedDir), task)) {
      return ctx.fail({
        code: "not_resumable",
        message: `${taskKey} was cancelled${detail ? ` ${detail}` : ""}; a cancelled task cannot be resumed.`,
        hints: ["   Enqueue it again with `devintern worker add --title ...`."],
        nextSteps: [showTaskStep(ctx.steps, taskKey)],
      });
    }
  }

  // A hard-killed worker's detached child may still be running this attempt in
  // the same worktree. Re-queueing would force-remove that worktree underneath
  // it, so refuse until the operator confirms the process is gone.
  if (interruptedChildStillRunning(task)) {
    return ctx.fail({
      code: "not_resumable",
      message: injectedChildStillRunningMessage(taskKey, task.childPid!),
      nextSteps: [showTaskStep(ctx.steps, taskKey)],
    });
  }

  const revived = store.requeueSettled(taskKey, {
    includeCancelled: true,
    ...(ctx.message !== undefined ? { reply: { actor: "cli", message: ctx.message } } : {}),
  });
  if (!revived) {
    return ctx.fail({
      code: "conflict",
      message: `${taskKey} could not be re-queued; it moved on. Reload and try again.`,
      subject: { taskKey },
    });
  }
  applyResumeThreadOptOut(store, taskKey, ctx.noNotifyThread);
  const pause = readHarnessPause(ctx.selectedDir);
  if (!ctx.json) {
    ctx.status(`♻️  Re-queued ${revived.taskKey} (task #${revived.id}, repo "${revived.repo}").`);
    if (ctx.message !== undefined) {
      ctx.status("💬 Saved your message; the agent reads it on the next run.");
    }
    if (workerRunning === "unknown") {
      ctx.status(`ℹ️  ${UNVERIFIED_WORKER_NOTICE}`);
    } else if (!workerRunning) {
      ctx.status("⚠️  No worker is running; the task stays queued until one starts.");
    } else if (!pause) {
      ctx.status(
        "   The worker resumes it on its next poll (same branch when the prior attempt left one).",
      );
    }
  }
  const paused = warnHarnessPause(pause, ctx);
  if (!ctx.wait) {
    if (ctx.json)
      ctx.log(JSON.stringify({ ...serialize(revived), deduplicated: false, ...paused }));
    return 0;
  }
  return await waitForTask(
    revived.id,
    { ...ctx, ...paused, deduplicated: false, taskKey },
    revived,
  );
}

/**
 * Emit the terminal result for a `--wait` failure that never observed a settled
 * row (timeout, worker stopped, or an inconclusive pruned row). Under `--json`
 * stdout still carries exactly one object — the documented `… | jq .` contract
 * holds on failures too — with `status: "failed"`; the human diagnostics stay
 * on stderr. Returns the failure exit code.
 */
function failWait(
  ctx: TaskContext & { deduplicated: boolean; taskKey: string },
  result: { id: number; repo?: string; error: string; details: ErrorDetails },
  errorLines: readonly string[],
): number {
  for (const line of errorLines) {
    ctx.error(line);
  }
  if (ctx.json) {
    ctx.log(
      JSON.stringify({
        id: result.id,
        taskKey: ctx.taskKey,
        repo: result.repo ?? "",
        status: "failed",
        deduplicated: ctx.deduplicated,
        error: result.error,
        ...(ctx.harnessPausedUntil ? { harnessPausedUntil: ctx.harnessPausedUntil } : {}),
        ...result.details,
      }),
    );
  }
  return 1;
}

/**
 * Poll a task row until it settles and emit exactly one result. Fails fast when
 * the worker disappears, and again when the `--wait-timeout` deadline elapses
 * with the row still unsettled, so `--wait` cannot hang forever. The interim
 * "pending" JSON is intentionally not emitted: with `--wait --json` stdout
 * carries a single object describing the final state (including these
 * failures, which are reported as a terminal `status: "failed"` object).
 */
async function waitForTask(
  id: number,
  ctx: TaskContext & { deduplicated: boolean; taskKey: string },
  initialTask: InjectedTask,
): Promise<number> {
  ctx.status(`⏳ Waiting for task #${id} to finish (Ctrl-C to detach)...`);
  const ends = await waitForTasks([{ id, taskKey: ctx.taskKey, repo: initialTask.repo }], {
    store: ctx.store,
    selectedDir: ctx.selectedDir,
    status: ctx.status,
    timeoutSeconds: ctx.waitTimeoutSeconds,
    timeoutFlag: "--wait-timeout",
    restartGraceMs: ctx.restartGraceMs,
    pollIntervalMs: ctx.waitPollIntervalMs,
  });
  const end = ends.get(id);
  if (!end) {
    const error = `Injected task #${id} disappeared while waiting.`;
    const details = errorDetails("not_found", ctx.steps, { taskKey: ctx.taskKey });
    return failWait(ctx, { id, error, details }, []);
  }
  if (end.kind === "settled") return emitSettled(end.task, ctx.deduplicated, ctx);
  if (end.kind === "pruned") {
    // `pruneSettled` retains each row's outcome under its immutable queue ID,
    // so a later task with the same key cannot change this result.
    if (!ctx.json) {
      ctx.status(`ℹ️  Injected task #${id} was pruned after it settled; reporting its outcome.`);
    }
    return emitSettled({ ...end.task, taskKey: ctx.taskKey }, ctx.deduplicated, ctx);
  }
  const details = waitEndDetails(end, ctx.steps, [ctx.taskKey], readHarnessPause(ctx.selectedDir));
  return failWait(ctx, { id, repo: end.repo, error: end.error, details }, end.lines);
}

/** Read all of stdin (used by `--body-file -`). */
function readStdin(): string {
  return readFileSync(0, "utf8");
}
