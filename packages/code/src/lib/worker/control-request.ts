/**
 * Cross-process control-request mailbox for the running worker.
 *
 * `worker cancel` on a running ad-hoc task and `worker harness clear-limit`
 * cannot act on the worker's in-process state directly, and signals are not
 * used for the same reason as `restart --when-idle`: the CLI may run in another
 * PID namespace (a sandbox) where the worker's pid is invisible or collides
 * with an unrelated process. Instead the CLI writes one JSON request into
 * `~/.devintern/.worker.control/`, the worker consumes it, and writes a status
 * file the CLI can poll.
 *
 * Every read treats malformed data as absent. Requests from a previous worker
 * (a pid mismatch) are discarded by the watcher, so a leftover file cannot
 * affect an unrelated process.
 */

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { workspaceWorkerControlDir } from "../workspace/paths";

/** Who asked for an action (audit column on the task/run). */
export type ControlActor = "cli" | "dashboard";

interface ControlRequestBase {
  /** Random id shared by the request and its status file. */
  id: string;
  /** Pid that must answer: the worker holding `.worker.lock`. */
  pid: number;
  /** Epoch ms when the CLI wrote the request. */
  requestedAt: number;
}

/** Stop one running ad-hoc task's child process group. */
export interface CancelTaskControlRequest extends ControlRequestBase {
  kind: "cancel-task";
  taskKey: string;
  actor: ControlActor;
  reason?: string;
  /** How long to let SIGTERM work before SIGKILL (worker side). */
  graceMs?: number;
}

/** Clear (or set) one harness's usage-limit window. */
export interface ClearHarnessLimitControlRequest extends ControlRequestBase {
  kind: "clear-harness-limit";
  harness: string;
  actor: ControlActor;
  /** Epoch ms of a window to set instead of clearing. */
  untilMs?: number;
}

export type WorkerControlRequest = CancelTaskControlRequest | ClearHarnessLimitControlRequest;

export type WorkerControlState = "accepted" | "done" | "failed";

/** The worker's answer for one request. */
export interface WorkerControlStatus {
  id: string;
  pid: number;
  kind: WorkerControlRequest["kind"];
  state: WorkerControlState;
  updatedAt: number;
  /** Outcome token the CLI reports (`cancelling`, `cancelled`, `cleared`, ...). */
  outcome?: string;
  message?: string;
  /** Active harness after a clear-limit request, when known. */
  activeHarness?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function baseFields(value: Record<string, unknown>): ControlRequestBase | null {
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.requestedAt !== "number" || !Number.isFinite(value.requestedAt)) return null;
  return { id: value.id, pid: value.pid, requestedAt: value.requestedAt };
}

/** Parse a `cancel-task` body (base fields already validated). */
function parseCancelTask(
  raw: Record<string, unknown>,
  base: ControlRequestBase,
): CancelTaskControlRequest | null {
  if (typeof raw.taskKey !== "string" || !raw.taskKey.trim()) return null;
  if (raw.actor !== "cli" && raw.actor !== "dashboard") return null;
  if (raw.reason !== undefined && typeof raw.reason !== "string") return null;
  if (
    raw.graceMs !== undefined &&
    (typeof raw.graceMs !== "number" || !Number.isFinite(raw.graceMs) || raw.graceMs < 0)
  ) {
    return null;
  }
  return {
    ...base,
    kind: "cancel-task",
    taskKey: raw.taskKey.trim(),
    actor: raw.actor,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(typeof raw.graceMs === "number" ? { graceMs: raw.graceMs } : {}),
  };
}

/** Parse a `clear-harness-limit` body (base fields already validated). */
function parseClearHarnessLimit(
  raw: Record<string, unknown>,
  base: ControlRequestBase,
): ClearHarnessLimitControlRequest | null {
  if (typeof raw.harness !== "string" || !raw.harness.trim()) return null;
  if (raw.actor !== "cli" && raw.actor !== "dashboard") return null;
  if (
    raw.untilMs !== undefined &&
    (typeof raw.untilMs !== "number" || !Number.isFinite(raw.untilMs))
  ) {
    return null;
  }
  return {
    ...base,
    kind: "clear-harness-limit",
    harness: raw.harness.trim(),
    actor: raw.actor,
    ...(typeof raw.untilMs === "number" ? { untilMs: raw.untilMs } : {}),
  };
}

/** Parse a request read from disk; null when it is not one. */
export function parseWorkerControlRequest(raw: unknown): WorkerControlRequest | null {
  if (!isRecord(raw)) return null;
  const base = baseFields(raw);
  if (!base) return null;
  if (raw.kind === "cancel-task") return parseCancelTask(raw, base);
  if (raw.kind === "clear-harness-limit") return parseClearHarnessLimit(raw, base);
  return null;
}

/** Replace a file atomically. Returns false when the workspace is not writable. */
function writeAtomic(path: string, value: unknown): boolean {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
}

function requestPath(workspaceDir: string, id: string): string {
  return join(workspaceWorkerControlDir(workspaceDir), `request-${id}.json`);
}

function statusPath(workspaceDir: string, id: string): string {
  return join(workspaceWorkerControlDir(workspaceDir), `status-${id}.json`);
}

/** Write a request (atomic). Returns false when the workspace is not writable. */
export function writeWorkerControlRequest(
  workspaceDir: string,
  request: WorkerControlRequest,
): boolean {
  return writeAtomic(requestPath(workspaceDir, request.id), request);
}

/** Read the status for one request, or null when absent/malformed. */
export function readWorkerControlStatus(
  workspaceDir: string,
  id: string,
): WorkerControlStatus | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(statusPath(workspaceDir, id), "utf8"));
    if (!isRecord(raw)) return null;
    if (raw.state !== "accepted" && raw.state !== "done" && raw.state !== "failed") return null;
    if (raw.id !== id) return null;
    if (raw.kind !== "cancel-task" && raw.kind !== "clear-harness-limit") return null;
    if (typeof raw.pid !== "number" || typeof raw.updatedAt !== "number") return null;
    return {
      id,
      pid: raw.pid,
      kind: raw.kind,
      state: raw.state,
      updatedAt: raw.updatedAt,
      ...(typeof raw.outcome === "string" ? { outcome: raw.outcome } : {}),
      ...(typeof raw.message === "string" ? { message: raw.message } : {}),
      ...(typeof raw.activeHarness === "string" ? { activeHarness: raw.activeHarness } : {}),
    };
  } catch {
    return null;
  }
}

/** Write the worker's answer for one request (atomic). Never throws. */
export function writeWorkerControlStatus(
  workspaceDir: string,
  status: WorkerControlStatus,
): boolean {
  return writeAtomic(statusPath(workspaceDir, status.id), status);
}

/** Delete a consumed request file. */
export function clearWorkerControlRequest(workspaceDir: string, id: string): void {
  rmSync(requestPath(workspaceDir, id), { force: true });
}

/** Delete a status file the CLI has reported (and the request when present). */
export function clearWorkerControlStatus(workspaceDir: string, id: string): void {
  rmSync(statusPath(workspaceDir, id), { force: true });
  rmSync(requestPath(workspaceDir, id), { force: true });
}

/**
 * Delete only the status file, leaving the request queued for the worker.
 *
 * A CLI that timed out waiting has not seen the action finish; removing the
 * request would silently drop it while the row still shows the action in
 * flight. The worker rewrites the status when it eventually consumes it.
 */
export function clearWorkerControlStatusFile(workspaceDir: string, id: string): void {
  rmSync(statusPath(workspaceDir, id), { force: true });
}

/** Every parseable pending request, oldest first. Malformed files are ignored. */
export function listWorkerControlRequests(workspaceDir: string): WorkerControlRequest[] {
  let names: string[];
  try {
    names = readdirSync(workspaceWorkerControlDir(workspaceDir));
  } catch {
    return [];
  }
  const requests: WorkerControlRequest[] = [];
  for (const name of names) {
    if (!/^request-.+\.json$/.test(name)) continue;
    try {
      const parsed = parseWorkerControlRequest(
        JSON.parse(readFileSync(join(workspaceWorkerControlDir(workspaceDir), name), "utf8")),
      );
      if (parsed) requests.push(parsed);
    } catch {
      // Malformed or concurrently removed: ignore.
    }
  }
  return requests.sort((a, b) => a.requestedAt - b.requestedAt);
}

/** Age after which an uncollected status file is removed. */
export const WORKER_CONTROL_STATUS_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Remove status files (and leftover temp files) older than `maxAgeMs`. A
 * `--no-wait` cancel or a CLI that timed out never collects its status, so
 * without this the mailbox grows forever. Pending requests are kept: a queued
 * request is still work for the worker. Returns how many files were removed.
 */
export function pruneWorkerControlStatuses(
  workspaceDir: string,
  now: number = Date.now(),
  maxAgeMs: number = WORKER_CONTROL_STATUS_MAX_AGE_MS,
): number {
  const dir = workspaceWorkerControlDir(workspaceDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!/^status-.+\.json$/.test(name) && !name.endsWith(".tmp")) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs < maxAgeMs) continue;
      rmSync(path, { force: true });
      removed += 1;
    } catch {
      // Removed concurrently: nothing to do.
    }
  }
  return removed;
}
