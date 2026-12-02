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
  | { ok: false; error: string };

const TRIGGER_TIMEOUT_MS = 15_000;

function bodyError(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return undefined;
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
  const running = LockManager.readLockStatus(workspaceDir, ".worker.lock")?.running ?? false;
  if (running === false) {
    return {
      ok: false,
      error: "Running an automation needs a running worker; start it with `devintern worker`.",
    };
  }
  let config;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!config.workspace.dashboard) {
    return {
      ok: false,
      error:
        "Running an automation goes through the worker's dashboard, which is off " +
        "([workspace].dashboard = false). Turn it on, or wait for the automation's next scheduled run.",
    };
  }
  const env = { ...process.env, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };
  const origin = `http://127.0.0.1:${resolveDashboardPort(config.workspace.dashboardPort, env)}`;
  try {
    const response = await fetchImpl(
      `${origin}/api/automations/${encodeURIComponent(automationId)}/run`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: "{}",
        signal: AbortSignal.timeout(TRIGGER_TIMEOUT_MS),
      },
    );
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 202) return { ok: true, status: response.status, body };
    return {
      ok: false,
      error: bodyError(body) ?? `the worker dashboard answered ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      error:
        `Could not reach the worker dashboard at ${origin} ` +
        `(${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}
