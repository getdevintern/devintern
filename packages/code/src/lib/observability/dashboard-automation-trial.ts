/**
 * `POST /api/automations/:id/trial`: run an automation or a bundled pack once
 * without publishing anything. A route of its own rather than a flag on
 * `/run`: a worker that predates trials answers 404 instead of starting a real
 * run.
 */

import type { ManualTriggerOutcome } from "../automation/acquirer";
import type { TrialRequest } from "../automation/trial";
import { parsePackSchedule } from "./pack-schedule";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";
import { resolveWorkerStatus } from "./dashboard-worker-status";

export const automationTrialPattern = /^\/api\/automations\/([^/]+)\/trial$/;

/**
 * Lift the server's idle timeout for a trial request. Its answer comes once
 * the run has a worker slot, which can take as long as the runs before it.
 */
export function allowSlowTrialStart(
  request: Request,
  pathname: string,
  server: { timeout(request: Request, seconds: number): void },
): void {
  if (automationTrialPattern.test(pathname)) server.timeout(request, 0);
}

/** Why this dashboard cannot start a trial at all, or undefined when it can. */
export function trialsUnavailable(data: DashboardData): string | undefined {
  if (data.getAutomationActions().tryOut) return undefined;
  const { status, reason } = resolveWorkerStatus(data.workspaceDir);
  return status === "running" || reason === "pid-namespace"
    ? "This dashboard runs apart from the worker. Open the worker's own dashboard to try an automation."
    : "The worker is not running. Start it with `devintern worker`, then try the automation from its dashboard.";
}

/** Start a trial through the worker's scheduler, which owns admission and overlap. */
export async function startTrial(
  data: DashboardData,
  request: TrialRequest,
  actor: string | undefined,
): Promise<ManualTriggerOutcome> {
  const actions = data.getAutomationActions();
  if (!actions.tryOut) {
    return { ok: false, reason: trialsUnavailable(data) ?? "this dashboard cannot start trials" };
  }
  return actions.tryOut(request, actor ? { actor } : undefined);
}

/** The optional `{ repo, schedule }` body, or why it is malformed. */
function parseTrialBody(raw: unknown): Omit<TrialRequest, "id"> | { error: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "body must be an object" };
  const repo = "repo" in raw ? raw.repo : undefined;
  const text = "schedule" in raw ? raw.schedule : undefined;
  if (repo !== undefined && (typeof repo !== "string" || !repo.trim())) {
    return { error: "repo must be a repository name" };
  }
  if (text !== undefined && typeof text !== "string") return { error: "schedule must be text" };
  const parsed = text === undefined ? undefined : parsePackSchedule(text);
  if (parsed && "error" in parsed) return parsed;
  return {
    ...(repo ? { repo: repo.trim() } : {}),
    ...(parsed ? { schedule: parsed.schedule } : {}),
  };
}

/**
 * Handle one trial request. 202 once the run started (it waits for a free
 * worker slot first); 409 with the reason when it cannot start.
 *
 * @param idParam - Raw automation or pack id path segment
 * @param raw - Decoded JSON body
 */
export async function handleTryAutomation(
  data: DashboardData,
  idParam: string,
  raw: unknown,
  actor?: string,
): Promise<ApiResponse> {
  let id: string;
  try {
    id = decodeURIComponent(idParam).trim();
  } catch {
    return badRequest("invalid automation id");
  }
  if (!id) return badRequest("automation id is required");
  const body = parseTrialBody(raw);
  if ("error" in body) return badRequest(body.error);

  // Also sees a run an earlier worker process left behind.
  const active = data
    .listRuns({ automationId: id, status: "in_progress", limit: 10, offset: 0 })
    .runs.find((run) => body.repo === undefined || run.repo === body.repo);
  if (active) {
    return conflict(
      `automation "${id}" already has a run in progress (run ${active.id}); wait for it to finish`,
    );
  }
  try {
    const outcome = await startTrial(data, { id, ...body }, actor);
    if (!outcome.ok) return conflict(outcome.reason);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not start the trial: ${message}` } };
  }
  return { status: 202, body: { status: "triggered", automationId: id, trial: true } };
}
