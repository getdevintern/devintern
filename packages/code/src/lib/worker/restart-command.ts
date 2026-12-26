/**
 * `devintern worker restart --when-idle` — restart the running worker without
 * interrupting jobs.
 *
 * The command writes a request file in the workspace home (the same channel
 * `run-now` uses, and the only one that works from a PID-isolated sandbox).
 * The running worker holds new admissions, lets running jobs finish, then
 * exits for the service manager or spawns a successor on the binary currently
 * on disk. The CLI reports the worker's progress and waits briefly for the
 * replacement, but never starts a worker itself.
 */

import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { writeStdout } from "../cli/stdio";
import { LockManager } from "../lock-manager";
import type { LockStatus } from "../lock-manager";
import {
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceWorkerRestartRequestPath,
} from "../workspace/paths";
import {
  clearWorkerRestartRequest,
  clearWorkerRestartStatus,
  DEFAULT_WORKER_RESTART_TIMEOUT_MS,
  MAX_WORKER_RESTART_TIMEOUT_MS,
  readWorkerRestartRequest,
  readWorkerRestartStatus,
  writeWorkerRestartRequest,
} from "./restart-request";
import type { WorkerRestartRequest, WorkerRestartStatus } from "./restart-request";

export const WORKER_RESTART_JSON_SCHEMA = "devintern.worker-restart";
export const WORKER_RESTART_JSON_VERSION = 1;

/** How long the worker may wait for running jobs by default (1 hour). */
const DEFAULT_RESTART_IDLE_TIMEOUT_SECONDS = DEFAULT_WORKER_RESTART_TIMEOUT_MS / 1000;

/** Largest accepted --timeout; mirrors the request parser's bound (one day). */
const MAX_RESTART_IDLE_TIMEOUT_SECONDS = MAX_WORKER_RESTART_TIMEOUT_MS / 1000;

/** How long the CLI waits for the replacement worker after the handover. */
const DEFAULT_RESTART_SUCCESSOR_TIMEOUT_MS = 90_000;

/** Poll cadence while waiting for the worker's status and the replacement. */
const RESTART_POLL_INTERVAL_MS = 250;

/** Extra time past the worker's own timeout before the CLI gives up waiting. */
const REQUEST_GRACE_MS = 10_000;

/**
 * How long the CLI waits for the running worker to acknowledge the request.
 * Independent of the job-idle timeout: a worker without the restart watcher
 * (an older build) must fail promptly instead of looking like a long idle wait.
 */
const DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS = 15_000;

export const WORKER_RESTART_USAGE = [
  "Usage: devintern worker restart --when-idle [options]",
  "",
  "Restart the running worker without interrupting jobs. New work is held, running",
  "jobs finish, then the worker restarts on the binary currently on disk. Queued",
  "work resumes after the restart.",
  "",
  "Options:",
  `  --when-idle       Required: wait for running jobs instead of restarting now`,
  `  --timeout <s>     How long to wait for running jobs (default ${DEFAULT_RESTART_IDLE_TIMEOUT_SECONDS}s, max ${MAX_RESTART_IDLE_TIMEOUT_SECONDS}s; 0 restarts only when already idle)`,
  "  --json            Print one JSON document on stdout",
  "  --workspace <p>   Use this workspace.toml (default: ~/.devintern/)",
  "  -h, --help        Display this help message",
  "",
  "Exit codes: 0 restarted, or a restart was already pending; 1 no worker, the",
  "worker stayed busy past --timeout (admissions released), or the request failed;",
  "3 the restart was requested but the worker has not come back yet.",
  "",
  "For an immediate service restart, use `devintern worker service restart`.",
].join("\n");

export interface RestartCommandArgs {
  whenIdle: boolean;
  timeoutSeconds: number;
  json: boolean;
  workspacePath?: string;
}

export type ParsedRestartArgs =
  | { ok: true; help: true }
  | { ok: true; help: false; args: RestartCommandArgs }
  | { ok: false; error: string; json: boolean };

/** Parse `worker restart` arguments (kept pure for tests). */
export function parseWorkerRestartArgs(argv: string[]): ParsedRestartArgs {
  const json = argv.includes("--json");
  const args: RestartCommandArgs = {
    whenIdle: false,
    timeoutSeconds: DEFAULT_RESTART_IDLE_TIMEOUT_SECONDS,
    json,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const [flag, inline] = arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const value = (): string | undefined => inline ?? argv[++i];
    if (flag === "--help" || flag === "-h") return { ok: true, help: true };
    if (flag === "--when-idle") args.whenIdle = true;
    else if (flag === "--json") args.json = true;
    else if (flag === "--workspace") {
      const path = value();
      if (path === undefined || path.trim() === "" || path.startsWith("-")) {
        return { ok: false, json, error: "--workspace requires a path to workspace.toml." };
      }
      args.workspacePath = path;
    } else if (flag === "--timeout") {
      const raw = value();
      const seconds = raw === undefined ? Number.NaN : Number(raw);
      if (
        raw === undefined ||
        !/^\d+$/.test(raw) ||
        !Number.isSafeInteger(seconds) ||
        seconds > MAX_RESTART_IDLE_TIMEOUT_SECONDS
      ) {
        return {
          ok: false,
          json,
          error: `--timeout needs a whole number of seconds between 0 and ${MAX_RESTART_IDLE_TIMEOUT_SECONDS}.`,
        };
      }
      args.timeoutSeconds = seconds;
    } else {
      return { ok: false, json, error: `Unknown option for worker restart: ${arg}` };
    }
  }
  if (!args.whenIdle) {
    return {
      ok: false,
      json,
      error:
        "worker restart needs --when-idle; use `devintern worker service restart` for an immediate restart.",
    };
  }
  return { ok: true, help: false, args };
}

export interface WorkerRestartReport {
  schema: typeof WORKER_RESTART_JSON_SCHEMA;
  version: typeof WORKER_RESTART_JSON_VERSION;
  /**
   * `restarted` (the replacement is running), `already_pending` (another
   * request is waiting), `released` (the timeout passed and the worker kept
   * running), `starting` (handover requested, replacement not up yet), or
   * `error`.
   */
  result: "restarted" | "already_pending" | "released" | "starting" | "error";
  workspaceDir: string;
  error?: string;
  code?: string;
  /** Pid of the worker that received the request. */
  previousPid?: number;
  /** Pid of the replacement, when it came back. */
  pid?: number;
  requestedAt?: number;
  /** Running jobs at timeout/pending time. */
  running?: number;
  timeoutSeconds?: number;
}

/** Exit code for a finished report. */
export function workerRestartExitCode(report: WorkerRestartReport): number {
  switch (report.result) {
    case "restarted":
    case "already_pending":
      return 0;
    case "starting":
      return 3;
    default:
      return 1;
  }
}

/** Everything the command touches, injectable for tests. */
export interface RestartCommandDeps {
  workspaceDir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  successorTimeoutMs?: number;
  /** How long to wait for the worker to acknowledge the request (tests). */
  ackTimeoutMs?: number;
  readLock?: (workspaceDir: string) => LockStatus | null;
  readStatus?: (workspaceDir: string) => WorkerRestartStatus | null;
  readRequest?: (workspaceDir: string) => WorkerRestartRequest | null;
  writeRequest?: (workspaceDir: string, request: WorkerRestartRequest) => boolean;
  clearRequest?: (workspaceDir: string) => void;
  clearStatus?: (workspaceDir: string) => void;
  log?: (line: string) => void;
  error?: (line: string) => void;
  write?: (text: string) => void;
}

interface Output {
  log: (line: string) => void;
  error: (line: string) => void;
  write: (text: string) => void;
  json: boolean;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function pendingStatus(status: WorkerRestartStatus | null, pid: number): boolean {
  return (
    status !== null &&
    status.pid === pid &&
    (status.state === "waiting" || status.state === "restarting")
  );
}

/**
 * Whether a request for the live worker is still pending.
 *
 * The request stays on disk until the worker accepts it, and the worker writes
 * its first status before clearing it. A second command in either window must
 * not replace the first one's id, so the request itself counts as pending too.
 * The window is the CLI's acknowledgement deadline, not the job-idle timeout:
 * a request is only pending until the first CLI would have given up on it, so
 * a file left behind by an interrupted command cannot block later restarts for
 * up to a day.
 */
function pendingRequest(
  request: WorkerRestartRequest | null,
  pid: number,
  now: number,
  pendingWindowMs: number,
): boolean {
  return request !== null && request.pid === pid && now < request.requestedAt + pendingWindowMs;
}

/** Print the report in the requested format and return its exit code. */
function finish(report: WorkerRestartReport, output: Output): number {
  const exitCode = workerRestartExitCode(report);
  if (output.json) {
    output.write(`${JSON.stringify(report, null, 2)}\n`);
    return exitCode;
  }
  if (report.result === "released") {
    if (report.error) output.error(`❌ ${report.error}`);
    output.error(
      `   ${report.running ?? "Some"} running job(s) did not finish within ${report.timeoutSeconds ?? 0}s; ` +
        "the worker released the hold and is still running.",
    );
    output.error(
      "   Try again with a longer --timeout, or use `devintern worker service restart`.",
    );
  } else if (report.result === "error") {
    if (report.error) output.error(`❌ ${report.error}`);
  } else if (report.result === "restarted") {
    output.log(`✅ Worker restarted (pid ${report.pid ?? "?"}).`);
  } else if (report.result === "already_pending") {
    output.log("ℹ️  A restart is already pending; this request changed nothing.");
    if (report.running !== undefined && report.running > 0) {
      output.log(`   Waiting for ${report.running} running job(s) to finish.`);
    }
  } else {
    output.error(
      `⏳ The restart was requested, but a worker had not come back within ${report.timeoutSeconds ?? 0}s.`,
    );
    output.error("   Check it with `devintern worker status`.");
  }
  return exitCode;
}

interface WorkerTarget {
  pid: number;
}

/**
 * Resolve the running worker from its lock, or the report explaining why there
 * is none to restart.
 */
function resolveRunningWorker(
  options: {
    workspaceDir: string;
    configPath: string;
    readLock: (workspaceDir: string) => LockStatus | null;
  },
  base: WorkerRestartReport,
): { ok: true; target: WorkerTarget } | { ok: false; report: WorkerRestartReport } {
  const { workspaceDir, configPath, readLock } = options;
  const notRunning =
    `No worker is running for ${configPath}. Start it with \`devintern worker\` or ` +
    "`devintern worker service start`; this command does not start one.";
  const lock = readLock(workspaceDir);
  if (!lock) {
    return { ok: false, report: { ...base, code: "no_worker", error: notRunning } };
  }
  if (lock.running === false || lock.pid === undefined) {
    return {
      ok: false,
      report: {
        ...base,
        code: "no_worker",
        error: `No worker is running for ${configPath} (its lock is stale). Start it with \`devintern worker\` or \`devintern worker service start\`; this command does not start one.`,
      },
    };
  }
  if (lock.running === "unknown") {
    return {
      ok: false,
      report: {
        ...base,
        code: "pid_namespace",
        error:
          "Could not verify the running worker from this environment: its lock belongs to another PID namespace. Run this command where it can see the worker (outside the sandbox), or use `devintern worker service restart`.",
      },
    };
  }
  return { ok: true, target: { pid: lock.pid } };
}

type AcceptedResult =
  | { kind: "restarting" }
  | { kind: "released"; status: WorkerRestartStatus }
  | { kind: "replaced"; pid: number }
  | { kind: "gone" }
  | { kind: "no_response" };

/** Wait until the worker reports that it is restarting or released the hold. */
async function waitForRestartAccepted(options: {
  workspaceDir: string;
  request: WorkerRestartRequest;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  ackTimeoutMs: number;
  readStatus: (workspaceDir: string) => WorkerRestartStatus | null;
  readLock: (workspaceDir: string) => LockStatus | null;
  clearRequest: (workspaceDir: string) => void;
  progress: (line: string) => void;
}): Promise<AcceptedResult> {
  const {
    workspaceDir,
    request,
    now,
    sleep,
    pollIntervalMs,
    readStatus,
    readLock,
    clearRequest,
    progress,
  } = options;
  const ackDeadline = request.requestedAt + options.ackTimeoutMs;
  let acknowledgedAt: number | undefined;
  let lastRunning: number | undefined;
  for (;;) {
    const status = readStatus(workspaceDir);
    if (status?.id === request.id) {
      acknowledgedAt ??= now();
      if (status.state === "released") return { kind: "released", status };
      if (status.state === "restarting") return { kind: "restarting" };
      if (status.state === "waiting" && status.running !== lastRunning) {
        lastRunning = status.running;
        if (status.running > 0) {
          progress(`   Waiting for ${status.running} running job(s) to finish...`);
        }
      }
    }
    // The status file only changes while its writer lives. If the worker dies,
    // is killed, or another worker replaces it, the status can keep saying
    // `waiting` forever, so the lock is the liveness authority here too.
    const current = readLock(workspaceDir);
    if (!current || current.running === false || current.pid === undefined) {
      return { kind: "gone" };
    }
    if (current.running === true && current.pid !== request.pid) {
      return { kind: "replaced", pid: current.pid };
    }
    // Before the first acknowledgement, only the short ack deadline applies:
    // an older worker without the watcher must fail promptly. Once the worker
    // reports progress, its own idle timeout (measured from acceptance) plus
    // grace governs the wait.
    const deadline =
      acknowledgedAt === undefined
        ? ackDeadline
        : acknowledgedAt + request.timeoutMs + REQUEST_GRACE_MS;
    if (now() >= deadline) {
      clearRequest(workspaceDir);
      return { kind: "no_response" };
    }
    await sleep(pollIntervalMs);
  }
}

/** Wait for a different worker pid to hold the workspace lock. */
async function waitForSuccessor(options: {
  workspaceDir: string;
  previousPid: number;
  timeoutMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  readLock: (workspaceDir: string) => LockStatus | null;
}): Promise<number | "starting"> {
  const { workspaceDir, previousPid, timeoutMs, now, sleep, pollIntervalMs, readLock } = options;
  const deadline = now() + timeoutMs;
  for (;;) {
    const current = readLock(workspaceDir);
    if (current?.running === true && current.pid !== undefined && current.pid !== previousPid) {
      return current.pid;
    }
    if (now() >= deadline) return "starting";
    await sleep(pollIntervalMs);
  }
}

interface PrepareRestartOptions {
  workspaceDir: string;
  configPath: string;
  args: RestartCommandArgs;
  base: WorkerRestartReport;
  now: () => number;
  /** How long the CLI waits for the worker to acknowledge a request. */
  ackTimeoutMs: number;
  readLock: (workspaceDir: string) => LockStatus | null;
  readStatus: (workspaceDir: string) => WorkerRestartStatus | null;
  readRequest: (workspaceDir: string) => WorkerRestartRequest | null;
  writeRequest: (workspaceDir: string, request: WorkerRestartRequest) => boolean;
  clearRequest: (workspaceDir: string) => void;
}

type PrepareRestartResult =
  | { kind: "ready"; request: WorkerRestartRequest; requestedAt: number }
  | { kind: "pending"; report: WorkerRestartReport; status: WorkerRestartStatus | null }
  | { kind: "error"; report: WorkerRestartReport };

/** Validate the workspace and worker, and write the request when nothing is pending. */
function prepareRestart(options: PrepareRestartOptions): PrepareRestartResult {
  const { workspaceDir, configPath, args, base, now } = options;
  if (isDirectory(configPath)) {
    return {
      kind: "error",
      report: {
        ...base,
        code: "no_workspace",
        error: `${configPath} is a directory; pass the path to a workspace config file.`,
      },
    };
  }
  if (!existsSync(configPath)) {
    return {
      kind: "error",
      report: { ...base, code: "no_workspace", error: `No workspace.toml at ${configPath}.` },
    };
  }
  const target = resolveRunningWorker(
    { workspaceDir, configPath, readLock: options.readLock },
    base,
  );
  if (!target.ok) return { kind: "error", report: target.report };

  const existing = options.readStatus(workspaceDir);
  if (pendingStatus(existing, target.target.pid)) {
    return {
      kind: "pending",
      status: existing,
      report: {
        ...base,
        result: "already_pending",
        previousPid: target.target.pid,
        requestedAt: existing?.requestedAt,
        running: existing?.running,
      },
    };
  }

  // The request file is still present until the worker accepts it (and the
  // worker writes its first status before clearing it), so cover both windows
  // by treating a request inside the acknowledgement window as pending. An
  // older file was abandoned (the CLI was interrupted before the worker read
  // it) and is replaced below instead of blocking this command.
  const nowAt = now();
  const existingRequest = options.readRequest(workspaceDir);
  if (
    pendingRequest(
      existingRequest,
      target.target.pid,
      nowAt,
      options.ackTimeoutMs + REQUEST_GRACE_MS,
    )
  ) {
    return {
      kind: "pending",
      status: null,
      report: {
        ...base,
        result: "already_pending",
        previousPid: target.target.pid,
        requestedAt: existingRequest?.requestedAt,
      },
    };
  }

  const requestedAt = nowAt;
  const request: WorkerRestartRequest = {
    id: randomUUID(),
    pid: target.target.pid,
    requestedAt,
    timeoutMs: args.timeoutSeconds * 1000,
  };
  // A leftover request for a previous pid would be discarded by the worker;
  // replacing it keeps only one request in the workspace at a time.
  options.clearRequest(workspaceDir);
  if (!options.writeRequest(workspaceDir, request)) {
    return {
      kind: "error",
      report: {
        ...base,
        code: "not_writable",
        error: `Could not write the restart request to ${workspaceWorkerRestartRequestPath(workspaceDir)}. The workspace directory must be writable by this process.`,
      },
    };
  }
  return { kind: "ready", request, requestedAt };
}

/**
 * Delete the request only while it is still this command's.
 *
 * Once a worker accepted the request it already cleared the file, and another
 * command may have written its own request for the replacement in the
 * meantime; removing that one would make the other command time out.
 */
function clearOwnRequest(
  workspaceDir: string,
  request: WorkerRestartRequest,
  readRequest: (workspaceDir: string) => WorkerRestartRequest | null,
  clearRequest: (workspaceDir: string) => void,
): void {
  const current = readRequest(workspaceDir);
  if (current === null || current.id === request.id) clearRequest(workspaceDir);
}

/**
 * The report for an acknowledgement cut short by the worker going away.
 *
 * `gone` means no one holds the lock any more; `replaced` means a different
 * worker does, so the restart this command asked for has already happened.
 */
function interruptedAcceptReport(options: {
  workspaceDir: string;
  accepted: Extract<AcceptedResult, { kind: "gone" } | { kind: "replaced" }>;
  base: WorkerRestartReport;
  request: WorkerRestartRequest;
  requestedAt: number;
  readStatus: (workspaceDir: string) => WorkerRestartStatus | null;
  readRequest: (workspaceDir: string) => WorkerRestartRequest | null;
  clearRequest: (workspaceDir: string) => void;
  clearStatus: (workspaceDir: string) => void;
}): WorkerRestartReport {
  const { workspaceDir, accepted, base, request, requestedAt } = options;
  clearOwnRequest(workspaceDir, request, options.readRequest, options.clearRequest);
  if (accepted.kind === "gone") {
    return {
      ...base,
      code: "worker_gone",
      error: `The worker (pid ${request.pid}) stopped before it restarted. Start it with \`devintern worker\` or \`devintern worker service start\`.`,
    };
  }
  if (options.readStatus(workspaceDir)?.id === request.id) {
    options.clearStatus(workspaceDir);
  }
  return {
    ...base,
    result: "restarted",
    previousPid: request.pid,
    pid: accepted.pid,
    requestedAt,
  };
}

/**
 * The report for a finished acknowledgement, or null when the worker is
 * restarting and only the successor wait remains.
 */
function acceptedReport(options: {
  accepted: AcceptedResult;
  workspaceDir: string;
  base: WorkerRestartReport;
  request: WorkerRestartRequest;
  requestedAt: number;
  timeoutSeconds: number;
  readStatus: (workspaceDir: string) => WorkerRestartStatus | null;
  readRequest: (workspaceDir: string) => WorkerRestartRequest | null;
  clearRequest: (workspaceDir: string) => void;
  clearStatus: (workspaceDir: string) => void;
}): WorkerRestartReport | null {
  const { accepted, workspaceDir, base, request, requestedAt } = options;
  if (accepted.kind === "released") {
    return releasedReport(base, request.pid, requestedAt, accepted.status, options.timeoutSeconds);
  }
  if (accepted.kind === "gone" || accepted.kind === "replaced") {
    return interruptedAcceptReport({
      workspaceDir,
      accepted,
      base,
      request,
      requestedAt,
      readStatus: options.readStatus,
      readRequest: options.readRequest,
      clearRequest: options.clearRequest,
      clearStatus: options.clearStatus,
    });
  }
  if (accepted.kind === "no_response") {
    return {
      ...base,
      code: "no_response",
      error:
        "The running worker did not acknowledge the restart request. It may be an older DevIntern version; restart it with `devintern worker service restart`.",
    };
  }
  return null;
}

/** The report for a worker that kept running after its idle timeout. */
function releasedReport(
  base: WorkerRestartReport,
  previousPid: number,
  requestedAt: number,
  status: WorkerRestartStatus,
  timeoutSeconds: number,
): WorkerRestartReport {
  const detail = status.message ? ` (${status.message})` : "";
  return {
    ...base,
    result: "released",
    previousPid,
    requestedAt,
    running: status.running,
    error: `Still busy after ${timeoutSeconds}s${detail}.`,
  };
}

/** Reject arguments and print the shared usage hint (or the JSON error). */
function reportInvalidArgs(
  parsed: Extract<ParsedRestartArgs, { ok: false }>,
  output: Output,
): number {
  if (parsed.json) {
    output.write(
      `${JSON.stringify(
        {
          schema: WORKER_RESTART_JSON_SCHEMA,
          version: WORKER_RESTART_JSON_VERSION,
          result: "error",
          code: "invalid_arguments",
          error: parsed.error,
        },
        null,
        2,
      )}\n`,
    );
    return 1;
  }
  output.error(`❌ ${parsed.error}`);
  output.error("   Run `devintern worker restart --help` for usage.");
  return 1;
}

/**
 * Ask the running worker to restart when idle.
 *
 * @param argv - Arguments after `devintern worker restart`
 * @param deps - Injectable workspace, clock, lock/status seams, and output
 * @returns Process exit code
 */
export async function runWorkerRestartCommand(
  argv: string[],
  deps: RestartCommandDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const baseOutput: Output = {
    json: false,
    log,
    error: deps.error ?? ((line: string) => console.error(line)),
    write: deps.write ?? writeStdout,
  };
  const parsed = parseWorkerRestartArgs(argv);
  if (parsed.ok && parsed.help) {
    log(WORKER_RESTART_USAGE);
    return 0;
  }
  if (!parsed.ok) return reportInvalidArgs(parsed, baseOutput);
  const { args } = parsed;
  const output: Output = {
    ...baseOutput,
    json: args.json,
    log: args.json ? () => undefined : log,
    error: args.json ? () => undefined : baseOutput.error,
  };
  const progress = output.log;
  const done = (report: WorkerRestartReport): number => finish(report, output);

  const workspaceDir =
    deps.workspaceDir ??
    (args.workspacePath ? dirname(resolve(args.workspacePath)) : resolveWorkspaceDir());
  const configPath =
    args.workspacePath !== undefined
      ? resolve(args.workspacePath)
      : workspaceConfigPath(workspaceDir);
  const base: WorkerRestartReport = {
    schema: WORKER_RESTART_JSON_SCHEMA,
    version: WORKER_RESTART_JSON_VERSION,
    result: "error",
    workspaceDir,
    timeoutSeconds: args.timeoutSeconds,
  };

  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const pollIntervalMs = deps.pollIntervalMs ?? RESTART_POLL_INTERVAL_MS;
  const ackTimeoutMs = deps.ackTimeoutMs ?? DEFAULT_ACKNOWLEDGEMENT_TIMEOUT_MS;
  const readLock =
    deps.readLock ?? ((dir: string) => LockManager.readLockStatus(dir, ".worker.lock"));
  const readStatus = deps.readStatus ?? readWorkerRestartStatus;
  const readRequest = deps.readRequest ?? readWorkerRestartRequest;
  const clearRequest = deps.clearRequest ?? clearWorkerRestartRequest;

  const prepared = prepareRestart({
    workspaceDir,
    configPath,
    args,
    base,
    now,
    ackTimeoutMs,
    readLock,
    readStatus,
    readRequest,
    writeRequest: deps.writeRequest ?? writeWorkerRestartRequest,
    clearRequest,
  });
  if (prepared.kind !== "ready") return done(prepared.report);

  progress(
    `⏳ Asked the worker (pid ${prepared.request.pid}) to restart when idle; new work is held until running jobs finish.`,
  );
  const accepted = await waitForRestartAccepted({
    workspaceDir,
    request: prepared.request,
    now,
    sleep,
    pollIntervalMs,
    ackTimeoutMs,
    readStatus,
    readLock,
    clearRequest,
    progress,
  });
  const settled = acceptedReport({
    accepted,
    workspaceDir,
    base,
    request: prepared.request,
    requestedAt: prepared.requestedAt,
    timeoutSeconds: args.timeoutSeconds,
    readStatus,
    readRequest,
    clearRequest,
    clearStatus: deps.clearStatus ?? clearWorkerRestartStatus,
  });
  if (settled) return done(settled);

  progress("🔁 Running jobs finished; the worker is restarting on the current binary...");
  clearRequest(workspaceDir);
  const successorTimeoutMs = deps.successorTimeoutMs ?? DEFAULT_RESTART_SUCCESSOR_TIMEOUT_MS;
  const successor = await waitForSuccessor({
    workspaceDir,
    previousPid: prepared.request.pid,
    timeoutMs: successorTimeoutMs,
    now,
    sleep,
    pollIntervalMs,
    readLock,
  });
  if (successor === "starting") {
    return done({
      ...base,
      result: "starting",
      previousPid: prepared.request.pid,
      requestedAt: prepared.requestedAt,
      timeoutSeconds: Math.round(successorTimeoutMs / 1000),
    });
  }
  (deps.clearStatus ?? clearWorkerRestartStatus)(workspaceDir);
  return done({
    ...base,
    result: "restarted",
    previousPid: prepared.request.pid,
    pid: successor,
    requestedAt: prepared.requestedAt,
  });
}
