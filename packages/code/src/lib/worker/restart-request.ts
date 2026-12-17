/**
 * Cross-process `worker restart --when-idle` protocol.
 *
 * The CLI cannot signal the daemon reliably: it may run in another PID
 * namespace (a sandbox), where the worker's pid is invisible or collides with
 * an unrelated process. The request and its progress therefore travel through
 * two small files in the workspace home, next to `.run-now`:
 *
 * - `.worker.restart-request.json` — the CLI's request: which worker pid, when,
 *   and how long the worker may wait for running jobs.
 * - `.worker.restart-status.json` — the worker's answer: `waiting` with the
 *   current running/queued counts, `restarting` once it handed over, or
 *   `released` when the timeout passed and admissions were re-opened.
 *
 * Writes are atomic (temp file + rename), and every read treats malformed data
 * as absent. The dashboard only reports a pending restart whose status names
 * the live worker's own pid, so leftovers from a previous process are ignored.
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import {
  workspaceWorkerRestartCancelPath,
  workspaceWorkerRestartRequestPath,
  workspaceWorkerRestartStatusPath,
} from "../workspace/paths";

/**
 * Upper bound for a request's idle timeout (one day). The CLI rejects larger
 * values so an accidentally huge `--timeout` cannot create a request whose
 * deadline never arrives, and the request parser rejects the same bound.
 */
export const MAX_WORKER_RESTART_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Default idle timeout for `worker restart --when-idle` (and config restarts): 1 hour. */
export const DEFAULT_WORKER_RESTART_TIMEOUT_MS = 60 * 60 * 1000;

/** `waiting` for running jobs, `restarting` after the handover, or `released` on timeout. */
export type WorkerRestartState = "waiting" | "restarting" | "released";

/** One `worker restart --when-idle` request. */
export interface WorkerRestartRequest {
  /** Random id shared by the request and its status file. */
  id: string;
  /** Pid that must answer: the worker holding `.worker.lock`. */
  pid: number;
  /** Epoch ms when the CLI wrote the request. */
  requestedAt: number;
  /** How long the worker may wait for running jobs before releasing the hold. */
  timeoutMs: number;
  /** Why the restart was requested (e.g. a config change); shown in the status/dashboard. */
  reason?: string;
  /**
   * Config-triggered restarts keep watching after the idle timeout releases
   * admissions and restart when the worker next becomes idle. The CLI leaves
   * this false so `worker restart --when-idle --timeout` still ends at the
   * timeout without a surprise restart later.
   */
  retryAfterTimeout?: boolean;
}

/** Cancellation marker for a request the worker already accepted. */
export interface WorkerRestartCancel {
  /** Id of the request being cancelled. */
  id: string;
  /** Pid the request named. */
  pid: number;
  /** Epoch ms when the cancellation was written. */
  requestedAt: number;
  /**
   * The request was originally a CLI `worker restart --when-idle` wait that a
   * config edit upgraded to retry after its timeout. Only the config follow-up
   * is cancelled; the CLI's own idle wait must still run to completion.
   */
  followUpOnly?: boolean;
}

/** The running worker's answer to one request. */
export interface WorkerRestartStatus {
  id: string;
  pid: number;
  state: WorkerRestartState;
  requestedAt: number;
  /** Epoch ms of this update; the dashboard says how long a restart has waited. */
  updatedAt: number;
  /** Jobs running when this update was written. */
  running: number;
  /** Jobs deferred or waiting when this update was written. */
  queued: number;
  /** When the worker releases the hold if jobs have not finished (epoch ms). */
  timeoutAt: number;
  /** Why the restart was requested (copied from the request). */
  reason?: string;
  /**
   * Copied from the request: the worker will restart once idle even after the
   * timeout released admissions. Lets a later config edit see that the restart
   * is already armed instead of scheduling a duplicate.
   */
  retryAfterTimeout?: boolean;
  /** `released`: why the worker stopped waiting. */
  message?: string;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parse a request read from disk; null when it is not one. */
function parseWorkerRestartRequest(raw: unknown): WorkerRestartRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.requestedAt !== "number" || !Number.isFinite(value.requestedAt)) return null;
  if (!nonNegativeSafeInteger(value.timeoutMs) || value.timeoutMs > MAX_WORKER_RESTART_TIMEOUT_MS) {
    return null;
  }
  return {
    id: value.id,
    pid: value.pid,
    requestedAt: value.requestedAt,
    timeoutMs: value.timeoutMs,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    ...(value.retryAfterTimeout === true ? { retryAfterTimeout: true } : {}),
  };
}

/** Parse a cancellation marker read from disk; null when it is not one. */
function parseWorkerRestartCancel(raw: unknown): WorkerRestartCancel | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.requestedAt !== "number" || !Number.isFinite(value.requestedAt)) return null;
  return {
    id: value.id,
    pid: value.pid,
    requestedAt: value.requestedAt,
    ...(value.followUpOnly === true ? { followUpOnly: true } : {}),
  };
}

/** Parse a status read from disk; null when it is not one. */
function parseWorkerRestartStatus(raw: unknown): WorkerRestartStatus | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const state = ["waiting", "restarting", "released"].find(
    (candidate) => candidate === value.state,
  ) as WorkerRestartState | undefined;
  if (!state) return null;
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  for (const key of ["requestedAt", "updatedAt", "timeoutAt"] as const) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) return null;
  }
  if (!nonNegativeInteger(value.running) || !nonNegativeInteger(value.queued)) return null;
  return {
    id: value.id,
    pid: value.pid,
    state,
    requestedAt: value.requestedAt as number,
    updatedAt: value.updatedAt as number,
    running: value.running,
    queued: value.queued,
    timeoutAt: value.timeoutAt as number,
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    ...(value.retryAfterTimeout === true ? { retryAfterTimeout: true } : {}),
    ...(typeof value.message === "string" ? { message: value.message } : {}),
  };
}

/** Read the request, or null when it is absent, unreadable, or malformed. */
export function readWorkerRestartRequest(workspaceDir: string): WorkerRestartRequest | null {
  try {
    return parseWorkerRestartRequest(
      JSON.parse(readFileSync(workspaceWorkerRestartRequestPath(workspaceDir), "utf8")),
    );
  } catch {
    return null;
  }
}

/** Read the status, or null when it is absent, unreadable, or malformed. */
export function readWorkerRestartStatus(workspaceDir: string): WorkerRestartStatus | null {
  try {
    return parseWorkerRestartStatus(
      JSON.parse(readFileSync(workspaceWorkerRestartStatusPath(workspaceDir), "utf8")),
    );
  } catch {
    return null;
  }
}

/** Replace one of the two records atomically. Returns false when the write fails. */
function writeRecord(path: string, value: unknown): boolean {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
}

/** Write a restart request (atomic). Returns false when the workspace is not writable. */
export function writeWorkerRestartRequest(
  workspaceDir: string,
  request: WorkerRestartRequest,
): boolean {
  return writeRecord(workspaceWorkerRestartRequestPath(workspaceDir), request);
}

/** Write the worker's restart status (atomic). Never throws. */
export function writeWorkerRestartStatus(
  workspaceDir: string,
  status: WorkerRestartStatus,
): boolean {
  return writeRecord(workspaceWorkerRestartStatusPath(workspaceDir), status);
}

/** Delete the request file once the worker accepted or replaced it. */
export function clearWorkerRestartRequest(workspaceDir: string): void {
  rmSync(workspaceWorkerRestartRequestPath(workspaceDir), { force: true });
}

/** Delete the status file (the CLI removes it after reporting the outcome). */
export function clearWorkerRestartStatus(workspaceDir: string): void {
  rmSync(workspaceWorkerRestartStatusPath(workspaceDir), { force: true });
}

/** Read the accepted-request cancellation marker, or null when it is absent or malformed. */
export function readWorkerRestartCancel(workspaceDir: string): WorkerRestartCancel | null {
  try {
    return parseWorkerRestartCancel(
      JSON.parse(readFileSync(workspaceWorkerRestartCancelPath(workspaceDir), "utf8")),
    );
  } catch {
    return null;
  }
}

/** Write an accepted-request cancellation marker (atomic). Returns false on write failure. */
export function writeWorkerRestartCancel(
  workspaceDir: string,
  cancel: WorkerRestartCancel,
): boolean {
  return writeRecord(workspaceWorkerRestartCancelPath(workspaceDir), cancel);
}

/** Delete the cancellation marker once the watcher consumed it. */
export function clearWorkerRestartCancel(workspaceDir: string): void {
  rmSync(workspaceWorkerRestartCancelPath(workspaceDir), { force: true });
}
