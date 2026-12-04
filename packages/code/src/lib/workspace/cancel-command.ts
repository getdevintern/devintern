/**
 * `devintern worker cancel <taskKey>` — withdraw a pending ad-hoc task, or stop
 * a running one.
 *
 * A pending row is cancelled directly in the workspace DB. A running task is
 * owned by the worker process, so the request travels through the control
 * mailbox: the worker sends SIGTERM to the child's process group and SIGKILL
 * after the grace period, then settles the row `cancelled` and finalizes the
 * run. The CLI waits for that (bounded by `--timeout`, default 60 s) unless
 * `--no-wait` is given.
 *
 * When no live worker holds the lock, a running row is settled directly after
 * probing the recorded child pid with the same start-time liveness check
 * startup recovery uses.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { rawWorkspaceFlag, reportCommandFailure, stepContextFor } from "../cli/command-failure";
import { InjectedTaskStore } from "../state/injected-tasks";
import { cancelFailureDetails, cancelOutcomeSucceeded, cancelTaskAction } from "./cancel-task";
import { workspaceDbPath } from "./paths";

/** Upper bound on a `--reason`, so the audit column stays a short note. */
export const MAX_CANCEL_REASON_CHARS = 500;

/** Default `--timeout` for a running cancellation, in seconds. */
export const DEFAULT_CANCEL_TIMEOUT_SECONDS = 60;

export interface WorkerCancelOptions {
  /** Result sink (defaults to stdout). */
  log?: (message: string) => void;
  /** Failure sink (defaults to stderr). */
  error?: (message: string) => void;
  /** Override how often a running cancellation re-reads the row (tests). */
  pollIntervalMs?: number;
  /** Override the wait bound in ms (tests). */
  timeoutMs?: number;
}

export function workerCancelUsage(): string {
  return [
    "Usage: devintern worker cancel <taskKey> [options]",
    "",
    "Cancel an ad-hoc task (from `worker add` or the dashboard).",
    "",
    "A pending task is withdrawn before it starts. A running task is stopped,",
    "its row settles as cancelled (never failed), and its branch is kept so",
    "`worker add --resume <taskKey>` can continue later. Only ad-hoc tasks are",
    "supported; tracker tasks, reviews, and automations are out of scope.",
    "",
    "Options:",
    "  --reason <text>     Note recorded with the cancellation",
    "  --timeout <s>       Wait up to this long for a running task to stop (default 60)",
    "  --no-wait           Return immediately after asking the worker to stop",
    "  --json              Print {taskKey, outcome, message} on stdout",
    "  --workspace <path>  Use this workspace.toml (default: ~/.devintern/)",
    "  -h, --help          Show this help",
    "",
    "Exit status: 0 when the task is cancelled (or the stop request was accepted),",
    "1 otherwise.",
  ].join("\n");
}

type ParsedCancelArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "ok";
      taskKey: string;
      reason?: string;
      json: boolean;
      workspacePath?: string;
      wait: boolean;
      timeoutSeconds: number;
    };

/** Parse `worker cancel` arguments (kept pure for tests). */
export function parseWorkerCancelArgs(args: string[]): ParsedCancelArgs {
  let parsed: ReturnType<typeof parseArgsStrict>;
  try {
    parsed = parseArgsStrict(args);
  } catch (cause) {
    return { kind: "error", message: (cause as Error).message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (positionals.length !== 1 || !positionals[0]?.trim()) {
    return { kind: "error", message: "worker cancel takes exactly one task key." };
  }
  if (values.reason !== undefined && values.reason.length > MAX_CANCEL_REASON_CHARS) {
    return {
      kind: "error",
      message: `--reason is too long (maximum ${MAX_CANCEL_REASON_CHARS} chars).`,
    };
  }
  const timeoutSeconds =
    values.timeout === undefined ? DEFAULT_CANCEL_TIMEOUT_SECONDS : Number(values.timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) {
    return {
      kind: "error",
      message: "--timeout requires a non-negative integer number of seconds.",
    };
  }
  return {
    kind: "ok",
    taskKey: positionals[0].trim(),
    reason: values.reason,
    json: values.json ?? false,
    workspacePath: values.workspace,
    wait: !(values["no-wait"] ?? false),
    timeoutSeconds,
  };
}

function parseArgsStrict(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      reason: { type: "string" },
      timeout: { type: "string" },
      "no-wait": { type: "boolean" },
      json: { type: "boolean" },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/**
 * Start the same cancellation in a detached process for `--no-wait` on a
 * stale pid. Returns false when this is not the CLI entry point or the spawn
 * cannot be prepared, so the caller keeps the stop in this process.
 */
function spawnDetachedCancel(configPath: string, taskKey: string): boolean {
  const entry = process.argv[1];
  if (!entry || process.argv[2] !== "worker" || !existsSync(entry)) return false;
  try {
    const child = spawn(
      process.execPath,
      [entry, "worker", "cancel", taskKey, "--workspace", configPath, "--timeout", "30", "--json"],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Cancel an ad-hoc task, waiting for a running child to stop when needed. */
export async function runWorkerCancel(
  args: string[],
  options: WorkerCancelOptions = {},
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));

  const parsed = parseWorkerCancelArgs(args);
  if (parsed.kind === "help") {
    log(workerCancelUsage());
    return 0;
  }
  if (parsed.kind === "error") {
    return reportCommandFailure(
      {
        code: "invalid_arguments",
        message: parsed.message,
        hints: ["   Run `devintern worker cancel --help` for usage."],
        subject: { command: "worker cancel" },
      },
      { json: args.includes("--json"), log, error },
      stepContextFor(rawWorkspaceFlag(args)),
    );
  }

  const steps = stepContextFor(parsed.workspacePath);
  const { workspaceDir: selectedDir, configPath } = steps;
  if (!existsSync(configPath)) {
    return reportCommandFailure(
      { code: "no_workspace", message: `No workspace.toml at ${configPath}.` },
      { json: parsed.json, log, error },
      steps,
    );
  }

  const status = (message: string) => (parsed.json ? error(message) : log(message));
  const store = new InjectedTaskStore(workspaceDbPath(selectedDir));
  try {
    const report = await cancelTaskAction({
      store,
      workspaceDir: selectedDir,
      taskKey: parsed.taskKey,
      actor: "cli",
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      wait: parsed.wait,
      waitMs: options.timeoutMs ?? parsed.timeoutSeconds * 1_000,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      // Only used by the `--no-wait` stale-pid path.
      detachStaleStop: () => spawnDetachedCancel(configPath, parsed.taskKey),
      progress: status,
    });
    const ok = cancelOutcomeSucceeded(report.outcome);
    if (parsed.json) {
      log(
        JSON.stringify({
          taskKey: report.taskKey,
          outcome: report.outcome,
          message: report.message,
          ...(ok ? {} : cancelFailureDetails(report, steps)),
        }),
      );
      if (!ok) error(`❌ ${report.message}`);
    } else if (ok) {
      log(
        report.outcome === "cancelled" && report.branchKept
          ? `✅ ${report.message} Resume it later with \`devintern worker add --resume ${report.taskKey}\`.`
          : report.outcome === "cancelled"
            ? report.message
            : `ℹ️  ${report.message}`,
      );
    } else {
      error(`❌ ${report.message}`);
    }
    return ok ? 0 : 1;
  } catch (cause) {
    return reportCommandFailure(
      {
        code: "request_failed",
        message: `Could not cancel ${parsed.taskKey}: ${(cause as Error).message}`,
      },
      { json: parsed.json, log, error },
      steps,
    );
  } finally {
    store.close();
  }
}
