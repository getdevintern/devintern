/**
 * Clear (or manually set) one harness usage-limit window from outside the
 * worker: `devintern worker harness clear-limit` and the dashboard action.
 *
 * The persisted `rate_limit:<harness>` row is always updated. When a worker is
 * running, a control request asks it to clear the in-memory window too and
 * persist the newly selected active harness; without a worker the next start's
 * `HarnessFailover.restore` applies the same priority rules.
 */

import { shellQuote } from "../account/worker-pilot";
import { byClosestMatch, errorDetails, workerCommand } from "../cli/error-codes";
import type { ErrorDetails, StepContext } from "../cli/error-codes";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getHarness, listHarnesses } from "@devintern/agent-harness";

import { LockManager } from "../lock-manager";
import { notifyHarnessLimitChanged } from "../notifications/harness-events";
import { WebhookQueue } from "../state/webhook-queue";
import {
  clearWorkerControlStatus,
  readWorkerControlStatus,
  writeWorkerControlRequest,
} from "./control-request";
import type { ClearHarnessLimitControlRequest, ControlActor } from "./control-request";
import { assertStateDbWritable } from "../state/state-write-guard";

/** One clear/set action's result, shared by the CLI and the HTTP handler. */
export interface ClearHarnessLimitResult {
  harness: string;
  /** True when a window was cleared; false when one was set via `until`. */
  cleared: boolean;
  untilMs?: number;
  workerRunning: boolean;
  /** Active harness after the change, when the worker answered. */
  activeHarness?: string;
  message: string;
}

export type ClearHarnessLimitOutcome =
  | { ok: true; result: ClearHarnessLimitResult }
  | {
      ok: false;
      /** Stable code (see `cli/error-codes.ts`). */
      code: "unknown_harness" | "invalid_arguments" | "write_failed" | "request_failed";
      error: string;
      /** Registered harnesses, with `unknown_harness`. */
      available?: string[];
    };

/**
 * The `errorCode`/`nextSteps` of a refused clear: for an unknown name, the
 * same command with the closest registered harness.
 *
 * @param failure - The refusal
 * @param requested - The harness name the caller gave
 * @param steps - Workspace the next steps name
 */
export function clearLimitFailureDetails(
  failure: Extract<ClearHarnessLimitOutcome, { ok: false }>,
  requested: string,
  steps: StepContext,
): ErrorDetails {
  if (failure.code !== "unknown_harness") return errorDetails(failure.code, steps);
  const [closest] = byClosestMatch(requested, failure.available ?? []);
  return errorDetails("unknown_harness", steps, {
    nextSteps: closest
      ? [
          {
            id: "retry-harness",
            message: `Retry with "${closest}", the closest registered harness.`,
            command: workerCommand(steps, `harness clear-limit ${shellQuote(closest)} --json`),
          },
        ]
      : [],
  });
}

export interface ClearHarnessLimitOptions {
  workspaceDir: string;
  dbPath: string;
  harness: string;
  actor: ControlActor;
  /** Set a window ending at this epoch ms instead of clearing. */
  untilMs?: number;
  /** How long to wait for the running worker's answer (default 5 s). */
  waitMs?: number;
}

/** Canonical harness name, or null when it is not registered. */
export function canonicalHarness(name: string): string | null {
  return (getHarness(name) ?? getHarness(name.toLowerCase()))?.name ?? null;
}

function emitNoWorkerNotification(
  dbPath: string,
  harness: string,
  actor: ControlActor,
  untilMs: number | undefined,
): void {
  try {
    assertStateDbWritable(dbPath);
    const db = new Database(dbPath);
    try {
      notifyHarnessLimitChanged(db, {
        harness,
        actor,
        ...(untilMs !== undefined ? { untilMs } : {}),
      });
    } finally {
      db.close();
    }
  } catch {
    // The action must not fail because its notification could not be written.
  }
}

/** Persist the clear/set. Returns an error message, or null on success. */
function persistWindow(
  dbPath: string,
  harness: string,
  untilMs: number | undefined,
): string | null {
  let queue: WebhookQueue | undefined;
  try {
    queue = new WebhookQueue({ dbPath });
    queue.setUsageLimitState(harness, null);
    queue.setQuotaSnapshot(harness, null);
    if (untilMs !== undefined) queue.setRateLimit(harness, untilMs);
    else queue.clearRateLimit(harness);
    return null;
  } catch (error) {
    return `could not update the persisted usage limit: ${(error as Error).message}`;
  } finally {
    queue?.close();
  }
}

function noWorkerResult(
  harness: string,
  actor: ControlActor,
  dbPath: string,
  untilMs: number | undefined,
): ClearHarnessLimitOutcome {
  emitNoWorkerNotification(dbPath, harness, actor, untilMs);
  const message =
    untilMs !== undefined
      ? `Recorded a usage limit for ${harness} until ${new Date(untilMs).toISOString()}; ` +
        "the next worker start applies it."
      : `Cleared the recorded usage limit for ${harness}; the next worker start applies the priority order.`;
  return {
    ok: true,
    result: {
      harness,
      cleared: untilMs === undefined,
      ...(untilMs !== undefined ? { untilMs } : {}),
      workerRunning: false,
      message,
    },
  };
}

/** Poll the worker's answer for one request, leaving the request queued on timeout. */
async function awaitWorkerAnswer(
  workspaceDir: string,
  request: ClearHarnessLimitControlRequest,
  harness: string,
  untilMs: number | undefined,
  waitMs: number,
): Promise<ClearHarnessLimitOutcome> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const status = readWorkerControlStatus(workspaceDir, request.id);
    if (status?.state === "done") {
      clearWorkerControlStatus(workspaceDir, request.id);
      return {
        ok: true,
        result: {
          harness,
          cleared: untilMs === undefined,
          ...(untilMs !== undefined ? { untilMs } : {}),
          workerRunning: true,
          ...(status.activeHarness ? { activeHarness: status.activeHarness } : {}),
          message: status.message ?? `Cleared ${harness}'s usage limit.`,
        },
      };
    }
    if (status?.state === "failed") {
      clearWorkerControlStatus(workspaceDir, request.id);
      return {
        ok: false,
        code: "request_failed",
        error: status.message ?? `the worker could not clear ${harness}'s limit`,
      };
    }
    if (Date.now() >= deadline) {
      return {
        ok: true,
        result: {
          harness,
          cleared: untilMs === undefined,
          ...(untilMs !== undefined ? { untilMs } : {}),
          workerRunning: true,
          message:
            `Cleared the persisted usage limit for ${harness}; the running worker applies it ` +
            "on its next control poll.",
        },
      };
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

/**
 * Apply the action and, when a worker holds the lock, ask it to reconcile its
 * in-memory failover state.
 */
export async function clearHarnessLimitAction(
  options: ClearHarnessLimitOptions,
): Promise<ClearHarnessLimitOutcome> {
  const harness = canonicalHarness(options.harness);
  if (!harness) {
    const available = listHarnesses().map((entry) => entry.name);
    return {
      ok: false,
      code: "unknown_harness",
      error: `unknown harness "${options.harness}"; available harnesses: ${available.join(", ")}`,
      available,
    };
  }
  if (options.untilMs !== undefined && !Number.isFinite(options.untilMs)) {
    return {
      ok: false,
      code: "invalid_arguments",
      error: "--until must be an ISO-8601 timestamp.",
    };
  }
  const persistError = persistWindow(options.dbPath, harness, options.untilMs);
  if (persistError) return { ok: false, code: "write_failed", error: persistError };

  const lock = LockManager.readLockStatus(options.workspaceDir, ".worker.lock");
  if (lock?.pid === undefined || lock.running === false) {
    return noWorkerResult(harness, options.actor, options.dbPath, options.untilMs);
  }
  const request: ClearHarnessLimitControlRequest = {
    id: randomUUID(),
    pid: lock.pid,
    requestedAt: Date.now(),
    kind: "clear-harness-limit",
    harness,
    actor: options.actor,
    ...(options.untilMs !== undefined ? { untilMs: options.untilMs } : {}),
  };
  if (!writeWorkerControlRequest(options.workspaceDir, request)) {
    return {
      ok: false,
      code: "write_failed",
      error: "could not write the harness-limit request to the workspace",
    };
  }
  return awaitWorkerAnswer(
    options.workspaceDir,
    request,
    harness,
    options.untilMs,
    options.waitMs ?? 5_000,
  );
}
