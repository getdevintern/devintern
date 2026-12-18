/**
 * "Dashboard port" readiness row for `worker doctor`: whether the workspace's
 * dashboard port is free, held by the running worker, or held by someone else.
 */

import { createServer } from "net";
import type { WorkspaceConfig } from "../workspace/config";
import type { WorkerStatusView } from "./dashboard-api";
import { resolveDashboardPort } from "./dashboard-port";
import type { ReadinessCheck } from "./readiness";

type Env = Record<string, string | undefined>;

export interface DashboardPortDeps {
  /** True when the TCP port is already bound on the dashboard host. */
  isPortInUse?: (port: number) => Promise<boolean>;
  /**
   * Pid of the process serving a DevIntern dashboard on `port` (from
   * `GET /api/worker`); `undefined` when nothing answers like a dashboard.
   */
  dashboardServerPid?: (port: number) => Promise<number | undefined>;
}

/** Timeout for asking a busy dashboard port who owns it. */
const DASHBOARD_PROBE_TIMEOUT_MS = 2_000;

/** Default ownership probe: `serverPid` from the loopback dashboard's `/api/worker`. */
async function defaultDashboardServerPid(port: number): Promise<number | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/worker`, {
      signal: AbortSignal.timeout(DASHBOARD_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("serverPid" in body)) return undefined;
    return typeof body.serverPid === "number" ? body.serverPid : undefined;
  } catch {
    return undefined;
  }
}

/** Default liveness: the same lock lookup `devintern worker status` uses. */
/** True when nothing else holds `port` on the dashboard's loopback host. */
function defaultIsPortInUse(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolvePromise(error.code === "EADDRINUSE" || error.code === "EACCES");
    });
    server.once("listening", () => {
      server.close(() => resolvePromise(false));
    });
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Dashboard port row. A busy port is reported ok only when the dashboard on it
 * says it is served by the live worker's own process; anything else warns.
 */
export async function dashboardPortCheck(
  config: WorkspaceConfig,
  workspaceEnv: Env,
  worker: WorkerStatusView,
  deps: DashboardPortDeps,
): Promise<ReadinessCheck> {
  const base = { id: "dashboard-port", label: "Dashboard port" } as const;
  if (!config.workspace.dashboard) {
    return { ...base, status: "ok", detail: "dashboard disabled" };
  }
  const port = resolveDashboardPort(config.workspace.dashboardPort, workspaceEnv);
  let busy = false;
  try {
    busy = await (deps.isPortInUse ?? defaultIsPortInUse)(port);
  } catch {
    busy = false;
  }
  if (!busy) return { ...base, status: "ok", detail: `127.0.0.1:${port} free` };
  if (worker.status === "running" && worker.pid !== undefined) {
    // The port may not be the worker's: dashboard settings are startup-only, so
    // an edited port, or a dashboard that failed to bind, leaves someone else on it.
    const serverPid = await (deps.dashboardServerPid ?? defaultDashboardServerPid)(port).catch(
      () => undefined,
    );
    if (serverPid === worker.pid) {
      return { ...base, status: "ok", detail: `127.0.0.1:${port} in use by the running worker` };
    }
    return {
      ...base,
      status: "warn",
      detail: `127.0.0.1:${port} is in use by another process, not the running worker (pid ${worker.pid})`,
      hint:
        "The running worker retries binding the dashboard automatically once the port is free; " +
        "stop the process holding it, or pick another [workspace].dashboard_port and restart the worker",
    };
  }
  return {
    ...base,
    status: "warn",
    detail: `127.0.0.1:${port} is already in use (another worker or dashboard running?)`,
    hint: "Stop the process holding the port or set [workspace].dashboard_port in workspace.toml",
  };
}
