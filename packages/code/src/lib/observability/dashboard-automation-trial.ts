/**
 * `POST /api/automations/:id/trial`: run an automation or a bundled pack once
 * without publishing anything. A route of its own rather than a flag on
 * `/run`: a worker that predates trials answers 404 instead of starting a real
 * run.
 */

import type { ManualTriggerOutcome } from "../automation/acquirer";
import type { TrialRequest } from "../automation/trial";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/** Refusal of a dashboard that runs without the worker. */
const TRIAL_NEEDS_WORKER =
  "A trial needs the worker: start `devintern worker` for this workspace and use its dashboard.";

/** Start a trial through the worker's scheduler, which owns admission and overlap. */
export async function startTrial(
  data: DashboardData,
  request: TrialRequest,
  actor: string | undefined,
): Promise<ManualTriggerOutcome> {
  const actions = data.getAutomationActions();
  if (!actions.tryOut) return { ok: false, reason: TRIAL_NEEDS_WORKER };
  return actions.tryOut(request, actor ? { actor } : undefined);
}

/** The optional `{ repo }` body; null when it is malformed. */
function parseTrialBody(raw: unknown): { repo?: string } | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const repo = "repo" in raw ? raw.repo : undefined;
  if (repo === undefined) return {};
  return typeof repo === "string" && repo.trim() ? { repo: repo.trim() } : null;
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
  if (!body) return badRequest("body must be an object with an optional repo name");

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
