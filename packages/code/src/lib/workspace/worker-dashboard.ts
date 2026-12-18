/**
 * Embedded dashboard lifecycle for the workspace worker.
 *
 * The first bind runs at startup; when the port is held by another process,
 * the worker keeps running and retries in the background with bounded backoff
 * until the port frees (or the worker stops). A bind failure other than
 * address-in-use keeps the one-shot warning. Stop hooks cancel a pending retry
 * and release a server started by any attempt, so a handing-over process never
 * keeps or reclaims the successor's port.
 */

import type { DashboardServerOptions } from "../../dashboard-server";
import type { DashboardAutomationActions } from "../automation/acquirer";
import { cleanProcessName, findDashboardPortHolder } from "../observability/dashboard-port-holder";
import type { DashboardPortHolder } from "../observability/dashboard-port-holder";
import { resolveDashboardPort } from "../observability/dashboard-port";
import type { DashboardFeedbackDispatcher } from "../review/dashboard-feedback";
import type { PickupGate } from "../worker/schedule";
import type { TaskSupervisor } from "../worker/supervisor";
import type { WorkspaceConfig } from "./config";
import { configuredSourcesOf } from "../observability/dashboard-sources";
import type { WorkerRuntime } from "./worker-runtime";

/** First background retry delay; doubles up to {@link MAX_RETRY_DELAY_MS}. */
const INITIAL_RETRY_DELAY_MS = 3_000;
const MAX_RETRY_DELAY_MS = 30_000;

type DashboardServer = ReturnType<typeof Bun.serve>;

export interface WorkerDashboardOptions {
  runtime: WorkerRuntime;
  config: WorkspaceConfig;
  automationActions: DashboardAutomationActions;
  dispatchPrFeedback?: DashboardFeedbackDispatcher;
  pickupGate: PickupGate;
  supervisor: TaskSupervisor;
  /** Tests: replace the port-holder lookup. */
  findPortHolder?: (port: number) => Promise<DashboardPortHolder | null>;
  /** Tests: replace the server factory (defaults to `startDashboardServer`). */
  startServer?: (options: DashboardServerOptions) => DashboardServer;
  /** Tests: override the first background retry delay. */
  initialRetryDelayMs?: number;
  /** Tests: override the retry delay cap. */
  maxRetryDelayMs?: number;
}

export interface WorkerDashboardHandle {
  /**
   * Stop background retries now (shutdown began): clear the timer, silence the
   * busy warning, and release a server an in-flight attempt binds afterwards.
   * Does not stop an already-bound server; the runtime stop hook does that.
   */
  suspendRetries(): void;
}

const NOOP_HANDLE: WorkerDashboardHandle = { suspendRetries() {} };

type StartAttempt =
  | { kind: "started"; server: DashboardServer }
  | { kind: "stopped" }
  | { kind: "failed"; error: unknown };

/** Error text for the startup warning (never the raw stack or options). */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a bind failure means the port is already in use. Bun throws an
 * Error with `code: "EADDRINUSE"` (Node's errno shape); the message fallback
 * also matches Bun's `Is port N in use?` wording.
 */
export function isAddressInUseError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === "EADDRINUSE") return true;
  return (
    typeof message === "string" &&
    /EADDRINUSE|address already in use|Is port \d+ in use\?/i.test(message)
  );
}

/** Today's plain warning, with the holder appended when it is known. */
function formatDashboardBusyWarning(
  message: string,
  port: number,
  holder: DashboardPortHolder | null,
): string {
  const base = `⚠️  Dashboard could not start (${message}); the worker will continue.`;
  if (!holder) return base;
  return (
    `${base} Port ${port} is held by ${cleanProcessName(holder.name) || "unknown"} ` +
    `(pid ${holder.pid}); retrying in the background.`
  );
}

/**
 * Logs one busy warning per holder (and once when the holder is unknown),
 * skipping repeats across retry attempts. Lookups run in sequence off the
 * startup path, coalescing failures that arrive while one is in flight.
 */
function createBusyWarningLogger(
  port: number,
  findPortHolder: (port: number) => Promise<DashboardPortHolder | null>,
): { report(message: string): void; stop(): void } {
  let lastKey: string | null | undefined;
  let active = false;
  let pendingMessage: string | null = null;
  let stopped = false;

  const logFor = async (message: string): Promise<void> => {
    let holder: DashboardPortHolder | null = null;
    try {
      holder = await findPortHolder(port);
    } catch {
      holder = null;
    }
    if (stopped) return;
    const key = holder ? `${holder.pid}:${holder.name}` : null;
    if (key === null) {
      // Unknown only logs the first time; a failed lookup after a known holder
      // is not evidence that the holder changed.
      if (lastKey !== undefined) return;
    } else if (lastKey === key) {
      return;
    }
    lastKey = key;
    console.warn(formatDashboardBusyWarning(message, port, holder));
  };

  const drain = async (): Promise<void> => {
    try {
      while (pendingMessage !== null && !stopped) {
        const message = pendingMessage;
        pendingMessage = null;
        await logFor(message);
      }
    } finally {
      active = false;
    }
  };

  return {
    report(message) {
      pendingMessage = message;
      if (active) return;
      active = true;
      void drain();
    },
    stop() {
      stopped = true;
      pendingMessage = null;
    },
  };
}

/** Server options identical for the first bind and every retry. */
function dashboardServerOptions(
  options: WorkerDashboardOptions,
  config: WorkspaceConfig,
): DashboardServerOptions {
  const { pickupGate, supervisor } = options;
  return {
    port: config.workspace.dashboardPort,
    allowedOrigins: config.dashboard.allowedOrigins,
    tailscaleAutodetect: config.dashboard.tailscaleAutodetect,
    // Reloads replace `config.dashboard`; read it per request.
    accessSettings: () => config.dashboard.access,
    retryMode: "schedule",
    automationActions: options.automationActions,
    ...(options.dispatchPrFeedback
      ? { assistant: { applyDeps: { dispatchPrFeedback: options.dispatchPrFeedback } } }
      : {}),
    scheduleSnapshot: () => (pickupGate.enabled ? pickupGate.snapshot() : null),
    supervisorQueuedJobs: () => supervisor.queuedJobs?.() ?? [],
    // `[[error_monitors]]` is startup-only, so the polled set is fixed.
    configuredSources: () => configuredSourcesOf(config),
  };
}

function stopServerQuietly(server: DashboardServer): void {
  try {
    void Promise.resolve(server.stop()).catch(() => {
      // Stopping an already-closed listener can reject; shutdown must continue.
    });
  } catch {
    // Already stopped.
  }
}

async function startDashboardAttempt(
  options: WorkerDashboardOptions,
  config: WorkspaceConfig,
  isStopped: () => boolean,
): Promise<StartAttempt> {
  try {
    const startServer =
      options.startServer ?? (await import("../../dashboard-server")).startDashboardServer;
    // Stop may have begun while the dashboard module was loading: never bind
    // the port after shutdown/handover started.
    if (isStopped()) return { kind: "stopped" };
    const server = startServer(dashboardServerOptions(options, config));
    if (isStopped()) {
      stopServerQuietly(server);
      return { kind: "stopped" };
    }
    return { kind: "started", server };
  } catch (error) {
    return isStopped() ? { kind: "stopped" } : { kind: "failed", error };
  }
}

/**
 * Start the local dashboard when `[workspace].dashboard` is on. An
 * address-in-use failure schedules background retries instead of blocking
 * startup; the stop hook cancels them and releases the server if one started.
 */
export async function startWorkerDashboard(
  options: WorkerDashboardOptions,
): Promise<WorkerDashboardHandle> {
  const { runtime, config } = options;
  if (!config.workspace.dashboard) return NOOP_HANDLE;
  const port = resolveDashboardPort(config.workspace.dashboardPort);
  const busyLog = createBusyWarningLogger(port, options.findPortHolder ?? findDashboardPortHolder);
  const maxDelayMs = options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS;
  let nextDelayMs = Math.min(options.initialRetryDelayMs ?? INITIAL_RETRY_DELAY_MS, maxDelayMs);
  let stopped = false;
  let server: DashboardServer | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const isStopped = (): boolean => stopped;

  const suspendRetries = (): void => {
    stopped = true;
    busyLog.stop();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  runtime.onStop("dashboard server", () => {
    suspendRetries();
    if (server !== null) {
      const current = server;
      server = null;
      stopServerQuietly(current);
    }
  });

  function scheduleRetry(): void {
    if (stopped || retryTimer !== null) return;
    const delay = nextDelayMs;
    nextDelayMs = Math.min(maxDelayMs, Math.round(nextDelayMs * 2));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runRetry();
    }, delay);
    retryTimer.unref?.();
  }

  function handleBusy(error: unknown): void {
    busyLog.report(failureMessage(error));
    scheduleRetry();
  }

  async function runRetry(): Promise<void> {
    if (stopped) return;
    const attempt = await startDashboardAttempt(options, config, isStopped);
    if (stopped || attempt.kind === "stopped") {
      if (attempt.kind === "started") stopServerQuietly(attempt.server);
      return;
    }
    if (attempt.kind === "started") {
      server = attempt.server;
      busyLog.stop();
      console.log(`✅ Dashboard came up after retrying on port ${port}.`);
      return;
    }
    if (!isAddressInUseError(attempt.error)) {
      busyLog.stop();
      console.warn(
        `⚠️  Dashboard could not start (${failureMessage(attempt.error)}); the worker will continue.`,
      );
      return;
    }
    handleBusy(attempt.error);
  }

  const first = await startDashboardAttempt(options, config, isStopped);
  if (stopped || first.kind === "stopped") {
    if (first.kind === "started") stopServerQuietly(first.server);
    return { suspendRetries };
  }
  if (first.kind === "started") {
    server = first.server;
  } else if (!isAddressInUseError(first.error)) {
    console.warn(
      `⚠️  Dashboard could not start (${failureMessage(first.error)}); the worker will continue.`,
    );
  } else {
    handleBusy(first.error);
  }
  return { suspendRetries };
}
