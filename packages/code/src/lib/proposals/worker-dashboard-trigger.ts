/**
 * Start an automation run from outside the worker process, through the
 * running worker's own dashboard "Run now" route
 * (`POST /api/automations/:id/run`, `handleRunAutomation`).
 *
 * Workspace automation runs go through the fleet pipeline (routing, base
 * worktrees, per-repo locks) that only exists inside the worker, so the CLI
 * cannot start one itself; asking the worker's dashboard keeps every
 * safeguard of the dashboard button (enabled check, overlap check, schedule
 * lease). An in-process caller (the worker's dashboard) passes
 * `handleRunAutomation` directly instead.
 */

import { LockManager } from "../lock-manager";
import { resolveDashboardPort } from "../observability/dashboard-port";
import { loadWorkspaceConfig } from "../workspace/config";
import { parseEnvFile } from "../workspace/env";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";

/** Outcome of one trigger attempt. */
export type AutomationTriggerOutcome =
  | { ok: true; status: number; body: unknown }
  | {
      ok: false;
      error: string;
      /** HTTP status, when the worker answered. */
      status?: number;
      /** The worker took longer than we wait; the run may still start. */
      timedOut?: boolean;
    };

const TRIGGER_TIMEOUT_MS = 15_000;
/** A trial answers once it has a worker slot, so another run can delay it. */
const TRIAL_TIMEOUT_MS = 60_000;

function bodyError(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return undefined;
}

/** One request to the worker's dashboard. */
interface WorkerRequest {
  path: string;
  body: Record<string, unknown>;
  /** Subject of the messages, such as "Running an automation". */
  what: string;
  timeoutMs: number;
  /** What to do instead when the dashboard is off, as the end of a sentence. */
  alternative?: string;
  configPath?: string;
}

/** POST to the running worker's dashboard; ok on 202. */
async function postToWorkerDashboard(
  workspaceDir: string,
  request: WorkerRequest,
  fetchImpl: typeof fetch,
): Promise<AutomationTriggerOutcome> {
  const running = LockManager.readLockStatus(workspaceDir, ".worker.lock")?.running ?? false;
  if (running === false) {
    return {
      ok: false,
      error: `${request.what} needs a running worker; start it with \`devintern worker\`.`,
    };
  }
  let config;
  try {
    config = loadWorkspaceConfig(request.configPath ?? workspaceConfigPath(workspaceDir));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!config.workspace.dashboard) {
    return {
      ok: false,
      error:
        `${request.what} goes through the worker's dashboard, which is off ` +
        `([workspace].dashboard = false). Turn it on${request.alternative ?? ""}.`,
    };
  }
  const env = { ...process.env, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };
  const origin = `http://127.0.0.1:${resolveDashboardPort(config.workspace.dashboardPort, env)}`;
  try {
    const response = await fetchImpl(`${origin}${request.path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 202) return { ok: true, status: response.status, body };
    return {
      ok: false,
      status: response.status,
      error: bodyError(body) ?? `the worker dashboard answered ${response.status}`,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return { ok: false, timedOut: true, error: "The worker did not answer in time." };
    }
    return {
      ok: false,
      error:
        `Could not reach the worker dashboard at ${origin} ` +
        `(${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}

/**
 * Ask the running worker of `workspaceDir` to run `automationId` now.
 *
 * @param workspaceDir - Workspace home
 * @param automationId - Automation id as listed by `worker automations`
 * @param fetchImpl - HTTP client (tests)
 */
export async function triggerAutomationViaWorkerDashboard(
  workspaceDir: string,
  automationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AutomationTriggerOutcome> {
  return postToWorkerDashboard(
    workspaceDir,
    {
      path: `/api/automations/${encodeURIComponent(automationId)}/run`,
      body: {},
      what: "Running an automation",
      timeoutMs: TRIGGER_TIMEOUT_MS,
      alternative: ", or wait for the automation's next scheduled run",
    },
    fetchImpl,
  );
}

/**
 * Ask the running worker to try an automation or bundled pack: one run that
 * publishes nothing.
 *
 * @param workspace - Workspace home and the config file it uses
 * @param request - Automation or pack id, and the repo a pack runs in
 * @param fetchImpl - HTTP client (tests)
 */
export async function tryAutomationViaWorkerDashboard(
  workspace: { workspaceDir: string; configPath?: string },
  request: { id: string; repo?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<AutomationTriggerOutcome> {
  const outcome = await postToWorkerDashboard(
    workspace.workspaceDir,
    {
      path: `/api/automations/${encodeURIComponent(request.id)}/trial`,
      body: request.repo ? { repo: request.repo } : {},
      what: "A trial",
      timeoutMs: TRIAL_TIMEOUT_MS,
      ...(workspace.configPath ? { configPath: workspace.configPath } : {}),
    },
    fetchImpl,
  );
  if (outcome.ok) return outcome;
  // The route itself answers 202, 400, 409 or 500.
  if (outcome.status === 404 || outcome.status === 405) {
    return {
      ok: false,
      error: "The running worker does not support trials yet; update and restart it.",
    };
  }
  return outcome;
}
