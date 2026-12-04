/**
 * `devintern worker wait <taskKey>... [--any|--all] [--timeout <s>] [--json]` —
 * wait on ad-hoc tasks that are already queued, typically ones a coding agent
 * delegated with `worker add` and now wants the outcome of.
 *
 * It uses the same wait as `worker add --wait` (`task-wait.ts`), including
 * worker liveness, restart grace, and the sandbox PID-namespace handling.
 *
 * Exit status: 0 when every awaited task succeeded (with `--any`, the first
 * one to settle), 1 when one failed (or the worker went away), 3 when one was
 * cancelled, 4 on timeout, and 2 for invalid usage or unknown task keys. With
 * several outcomes under `--all`, a failure wins over a timeout, which wins
 * over a cancellation.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { rawWorkspaceFlag, reportCommandFailure, stepContextFor } from "../cli/command-failure";
import { errorDetails, waitAgainStep } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import { readWorkerHarnessPause } from "../observability/harness-pause";
import type { WorkerHarnessPause } from "../observability/harness-pause";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { workspaceConfigPath, workspaceDbPath } from "./paths";
import {
  DEFAULT_TASK_FAILURE_ERROR,
  formatTaskResultLines,
  readDelegatedTaskResult,
  taskResultOptions,
} from "./task-result";
import type { DelegatedTaskResult } from "./task-result";
import {
  WAIT_CANCELLED_EXIT_CODE,
  WAIT_TIMEOUT_EXIT_CODE,
  waitEndDetails,
  waitForTasks,
} from "./task-wait";
import type { TaskWaitEnd } from "./task-wait";

/** Exit code for invalid arguments and unknown task keys. */
export const WAIT_USAGE_EXIT_CODE = 2;

export interface WorkerWaitOptions {
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Override the restart grace (tests). */
  restartGraceMs?: number;
  /** Override how often rows are re-read (tests). */
  waitPollIntervalMs?: number;
}

interface WaitArgs {
  taskKeys: string[];
  mode: "all" | "any";
  timeoutSeconds?: number;
  json: boolean;
  workspacePath?: string;
}

type ParsedWaitArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "wait"; options: WaitArgs };

export function workerWaitUsage(): string {
  return [
    "Usage: devintern worker wait <taskKey>... [--any|--all] [--timeout <s>] [--json]",
    "",
    "Wait until ad-hoc tasks (from `worker add`) settle and report their results.",
    "",
    "Options:",
    "  --all                  Wait for every task (default)",
    "  --any                  Return as soon as one task settles",
    "  --timeout <seconds>    Give up after this long (default 21600; 0 waits without a limit)",
    "  --json                 Print one {tasks, timedOut} object on stdout; progress goes to stderr",
    "  --workspace <path>     Use this workspace.toml (default: ~/.devintern/)",
    "  -h, --help             Show this help",
    "",
    "Exit status: 0 every awaited task succeeded (--any: the first to settle),",
    "1 failed, 3 cancelled, 4 timed out, 2 invalid usage or unknown task keys.",
  ].join("\n");
}

/** Parse `worker wait` arguments (pure, for tests). */
export function parseWorkerWaitArgs(args: string[]): ParsedWaitArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        any: { type: "boolean" },
        all: { type: "boolean" },
        timeout: { type: "string" },
        json: { type: "boolean" },
        workspace: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return { kind: "error", message: (error as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.any && values.all) {
    return { kind: "error", message: "--any and --all are mutually exclusive." };
  }
  const taskKeys = [...new Set(positionals.map((key) => key.trim()).filter(Boolean))];
  if (taskKeys.length === 0) {
    return { kind: "error", message: "worker wait needs at least one task key." };
  }
  let timeoutSeconds: number | undefined;
  if (values.timeout !== undefined) {
    timeoutSeconds = Number(values.timeout);
    if (!/^\d+$/.test(values.timeout.trim()) || !Number.isSafeInteger(timeoutSeconds)) {
      return {
        kind: "error",
        message: "--timeout must be a whole number of seconds (0 = no limit).",
      };
    }
  }
  return {
    kind: "wait",
    options: {
      taskKeys,
      mode: values.any ? "any" : "all",
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      json: values.json ?? false,
      ...(values.workspace ? { workspacePath: values.workspace } : {}),
    },
  };
}

/** One task in the `--json` output. */
interface WaitedTask {
  taskKey: string;
  status: string;
  result?: DelegatedTaskResult;
  error?: string;
}

/** What the command decided for one task. */
interface TaskReport {
  entry: WaitedTask;
  exitCode: number;
  timedOut: boolean;
  /** Human lines: the status line, then the result block or the failure detail. */
  lines: string[];
  /** Set when the task did not succeed. */
  details?: ErrorDetails;
}

function settledReport(
  task: Pick<InjectedTask, "taskKey" | "repo" | "status" | "message"> & Partial<InjectedTask>,
  workspaceDir: string,
  steps: StepContext,
): TaskReport {
  const result = readDelegatedTaskResult(
    workspaceDbPath(workspaceDir),
    task,
    taskResultOptions(workspaceDir, task.repo),
  );
  const block = formatTaskResultLines(result);
  if (task.status === "cancelled") {
    return {
      entry: { taskKey: task.taskKey, status: task.status, result },
      exitCode: WAIT_CANCELLED_EXIT_CODE,
      timedOut: false,
      lines: [`⛔ ${task.taskKey} was cancelled.`, ...block],
      details: errorDetails("task_cancelled", steps, { taskKey: task.taskKey }),
    };
  }
  if (task.status === "failed") {
    const error = task.message ?? DEFAULT_TASK_FAILURE_ERROR;
    return {
      entry: { taskKey: task.taskKey, status: task.status, result, error },
      exitCode: 1,
      timedOut: false,
      lines: [`❌ ${task.taskKey} failed: ${error}`, ...block],
      details: errorDetails("task_failed", steps, { taskKey: task.taskKey }),
    };
  }
  return {
    entry: { taskKey: task.taskKey, status: task.status, result },
    exitCode: 0,
    timedOut: false,
    lines: [`✅ ${task.taskKey} finished.`, ...block],
  };
}

/** Where the reports' next steps point: the workspace and the worker's harness pause. */
interface ReportContext {
  workspaceDir: string;
  steps: StepContext;
  pause: WorkerHarnessPause | null;
}

function endReport(task: InjectedTask, end: TaskWaitEnd, ctx: ReportContext): TaskReport {
  if (end.kind === "settled" || end.kind === "pruned") {
    return settledReport({ ...end.task, taskKey: task.taskKey }, ctx.workspaceDir, ctx.steps);
  }
  const details = waitEndDetails(end, ctx.steps, [task.taskKey], ctx.pause);
  if (end.kind === "timeout") {
    return {
      entry: { taskKey: task.taskKey, status: end.status, error: end.error },
      exitCode: WAIT_TIMEOUT_EXIT_CODE,
      timedOut: true,
      lines: end.lines,
      details,
    };
  }
  return {
    entry: { taskKey: task.taskKey, status: "failed", error: end.error },
    exitCode: 1,
    timedOut: false,
    lines: end.lines,
    details,
  };
}

/** Best-effort read of the worker's harness-chain pause; never throws. */
function readPause(workspaceDir: string): WorkerHarnessPause | null {
  try {
    return readWorkerHarnessPause(workspaceDir, workspaceDbPath(workspaceDir));
  } catch {
    return null;
  }
}

/** `--all`: a failure wins over a timeout, which wins over a cancellation. */
function combinedExitCode(reports: readonly TaskReport[]): number {
  const codes = new Set(reports.map((report) => report.exitCode));
  for (const code of [1, WAIT_TIMEOUT_EXIT_CODE, WAIT_CANCELLED_EXIT_CODE]) {
    if (codes.has(code)) return code;
  }
  return 0;
}

/** Look every key up; report the unknown ones together before waiting. */
function resolveTasks(
  store: InjectedTaskStore,
  keys: readonly string[],
): { tasks: InjectedTask[]; unknown: string[] } {
  const tasks: InjectedTask[] = [];
  const unknown: string[] = [];
  for (const key of keys) {
    const task = store.getByTaskKey(key);
    if (task) tasks.push(task);
    else unknown.push(key);
  }
  return { tasks, unknown };
}

/** The `worker wait --json` body; `errorCode`/`nextSteps` are set unless every task succeeded. */
interface WorkerWaitDocument extends Partial<ErrorDetails> {
  tasks: WaitedTask[];
  timedOut: boolean;
}

/** Settings of {@link waitForTaskKeys}. */
interface WaitForTaskKeysSettings {
  mode: "all" | "any";
  /** Deadline in seconds; `0` = no limit, undefined = the default. */
  timeoutSeconds?: number;
  /** Flag named in the timeout hint. */
  timeoutFlag: string;
  /** Progress sink. */
  status: (message: string) => void;
  restartGraceMs?: number;
  pollIntervalMs?: number;
  /** Stop waiting early (an MCP request cancelled by its client). */
  signal?: AbortSignal;
  /** Workspace the next steps of a failure name (default: the workspace's own file). */
  steps?: StepContext;
}

/** How {@link waitForTaskKeys} ended. */
type WaitForTaskKeysOutcome =
  | { kind: "unknown"; unknown: string[]; message: string }
  | { kind: "waited"; document: WorkerWaitDocument; reports: TaskReport[]; exitCode: number };

/**
 * Wait on ad-hoc tasks by key and build the `worker wait --json` body. Shared
 * by `worker wait` and the MCP `wait_for_tasks` tool. Unknown keys are
 * reported together before any waiting.
 *
 * @param store - Workspace queue store
 * @param workspaceDir - Workspace home
 * @param taskKeys - Keys to wait on, de-duplicated by the caller
 * @param settings - Mode, deadline, and sinks
 */
export async function waitForTaskKeys(
  store: InjectedTaskStore,
  workspaceDir: string,
  taskKeys: readonly string[],
  settings: WaitForTaskKeysSettings,
): Promise<WaitForTaskKeysOutcome> {
  const { tasks, unknown } = resolveTasks(store, taskKeys);
  if (unknown.length > 0) {
    const message = `Unknown ad-hoc task key${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
    return { kind: "unknown", unknown, message };
  }
  settings.status(
    `⏳ Waiting for ${tasks.length === 1 ? tasks[0].taskKey : `${tasks.length} tasks`}` +
      `${settings.mode === "any" && tasks.length > 1 ? " (any)" : ""} (Ctrl-C to detach)...`,
  );
  const ends = await waitForTasks(
    tasks.map((task) => ({ id: task.id, taskKey: task.taskKey, repo: task.repo })),
    {
      store,
      selectedDir: workspaceDir,
      status: settings.status,
      timeoutSeconds: settings.timeoutSeconds,
      timeoutFlag: settings.timeoutFlag,
      mode: settings.mode,
      restartGraceMs: settings.restartGraceMs,
      pollIntervalMs: settings.pollIntervalMs,
      signal: settings.signal,
    },
  );
  const steps = settings.steps ?? { workspaceDir, configPath: workspaceConfigPath(workspaceDir) };
  return {
    kind: "waited",
    ...summarize(tasks, ends, {
      mode: settings.mode,
      store,
      report: { workspaceDir, steps, pause: readPause(workspaceDir) },
    }),
  };
}

/** Run `worker wait`. Returns the process exit code. */
export async function runWorkerWait(
  args: string[],
  options: WorkerWaitOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));
  const parsed = parseWorkerWaitArgs(args);
  if (parsed.kind === "help") {
    log(workerWaitUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    return reportCommandFailure(
      {
        code: "invalid_arguments",
        message: parsed.message,
        hints: ["   Run `devintern worker wait --help` for usage."],
        subject: { command: "worker wait" },
        exitCode: WAIT_USAGE_EXIT_CODE,
      },
      { json: args.includes("--json"), log, error },
      stepContextFor(rawWorkspaceFlag(args)),
    );
  }
  const wait = parsed.options;
  const status = wait.json ? error : log;
  const steps = stepContextFor(wait.workspacePath);
  if (!existsSync(steps.configPath)) {
    return reportCommandFailure(
      { code: "no_workspace", message: `No workspace.toml at ${steps.configPath}.` },
      { json: wait.json, log, error },
      steps,
    );
  }
  const workspaceDir = steps.workspaceDir;
  const store = new InjectedTaskStore(workspaceDbPath(workspaceDir));
  try {
    const outcome = await waitForTaskKeys(store, workspaceDir, wait.taskKeys, {
      mode: wait.mode,
      timeoutSeconds: wait.timeoutSeconds,
      timeoutFlag: "--timeout",
      status,
      restartGraceMs: options.restartGraceMs,
      pollIntervalMs: options.waitPollIntervalMs,
      steps,
    });
    if (outcome.kind === "unknown") {
      error(`❌ ${outcome.message}.`);
      error("   List queued tasks with `devintern worker queue`.");
      if (wait.json) {
        log(
          JSON.stringify({
            tasks: [],
            timedOut: false,
            unknown: outcome.unknown,
            error: outcome.message,
            ...errorDetails("not_found", steps),
          }),
        );
      }
      return WAIT_USAGE_EXIT_CODE;
    }
    printWaitOutcome(outcome.document, outcome.reports, { json: wait.json, log, error });
    return outcome.exitCode;
  } finally {
    store.close();
  }
}

/** Decide each task's report, the `--json` body, and the exit code. */
function summarize(
  tasks: readonly InjectedTask[],
  ends: Map<number, TaskWaitEnd>,
  ctx: { mode: "all" | "any"; store: InjectedTaskStore; report: ReportContext },
): { document: WorkerWaitDocument; reports: TaskReport[]; exitCode: number } {
  const reports: TaskReport[] = [];
  const entries: WaitedTask[] = [];
  for (const task of tasks) {
    const end = ends.get(task.id);
    if (end) {
      const taskReport = endReport(task, end, ctx.report);
      reports.push(taskReport);
      entries.push(taskReport.entry);
    } else {
      // `--any` (or a cancelled wait): a task still in flight is listed with its current status.
      const current = ctx.store.getById(task.id) ?? task;
      entries.push({ taskKey: task.taskKey, status: current.status });
    }
  }
  const exitCode = ctx.mode === "any" ? (reports[0]?.exitCode ?? 1) : combinedExitCode(reports);
  const timedOut = reports.some((taskReport) => taskReport.timedOut);
  const details = combinedDetails(reports, exitCode, entries, ctx.report.steps);
  return { document: { tasks: entries, timedOut, ...details }, reports, exitCode };
}

/**
 * The document's `errorCode`/`nextSteps`: those of the task that decided the
 * exit code. A wait that ended with no settled task (an `--any` wait cancelled
 * by its caller) asks to wait again.
 */
function combinedDetails(
  reports: readonly TaskReport[],
  exitCode: number,
  entries: readonly WaitedTask[],
  steps: StepContext,
): Partial<ErrorDetails> {
  if (exitCode === 0) return {};
  const deciding = reports.find((taskReport) => taskReport.exitCode === exitCode)?.details;
  if (deciding) return deciding;
  return errorDetails("wait_timeout", steps, {
    nextSteps: [
      waitAgainStep(
        steps,
        entries.map((entry) => entry.taskKey),
      ),
    ],
  });
}

/** Print the outcome of the wait. */
function printWaitOutcome(
  document: WorkerWaitDocument,
  reports: readonly TaskReport[],
  ctx: { json: boolean; log: (message: string) => void; error: (message: string) => void },
): void {
  if (ctx.json) {
    ctx.log(JSON.stringify(document));
    for (const taskReport of reports) {
      if (taskReport.timedOut || taskReport.entry.status === "failed") {
        for (const line of taskReport.lines) ctx.error(line);
      }
    }
    return;
  }
  for (const taskReport of reports) {
    const sink = taskReport.exitCode === 0 ? ctx.log : ctx.error;
    for (const line of taskReport.lines) sink(line);
  }
}
