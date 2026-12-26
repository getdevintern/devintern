/**
 * `POST /api/automations/:id/pause` (`admin`): set `enabled = false` in one
 * `[[automations]]` entry. Nothing else in `workspace.toml` changes, and the
 * running worker applies it without a restart.
 */

import { pauseAutomationEntry } from "../automation/pause-entry";
import type { PauseEntryResult } from "../automation/pause-entry";
import { acquireWorkspaceInitLock } from "../init/worker-init-fs";
import type { ReloadOutcome } from "../proposals/apply-config";
import { readWorkspaceText } from "../proposals/workspace-text";
import { writeFileAtomic } from "../utils/atomic-file";
import { parseWorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import { INVALID_CONFIG_MESSAGE, reportConfigChange } from "./dashboard-config-change";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

const PAUSE_PATH = /^\/api\/automations\/([^/]+)\/pause$/;

/** `POST /api/automations/:id/pause` body on success. */
export interface PausedAutomationResponse {
  automationId: string;
  /** `applied` once the running worker stopped scheduling it. */
  reload: ReloadOutcome["reload"];
  /** What became of the change, as a sentence. */
  message: string;
}

function refusal(
  id: string,
  reason: Extract<PauseEntryResult, { ok: false }>["reason"],
): ApiResponse {
  switch (reason) {
    case "not_found":
      return { status: 404, body: { error: `no automation "${id}" in workspace.toml` } };
    case "already_paused":
      return conflict(`automation "${id}" is already paused`);
    case "unsupported":
      return conflict(
        `the entry of "${id}" is written in a form that cannot be edited here; set enabled = false in workspace.toml yourself`,
      );
  }
}

/** Edit the file, holding the lock other writers of `workspace.toml` take. */
function pauseLocked(
  workspaceDir: string,
  id: string,
): { before: string; after: string } | { failure: ApiResponse } {
  const configPath = workspaceConfigPath(workspaceDir);
  const lock = acquireWorkspaceInitLock(workspaceDir);
  if (!lock.ok) return { failure: conflict(lock.error) };
  try {
    const before = readWorkspaceText(configPath)?.text;
    let paused: PauseEntryResult;
    try {
      if (before === undefined) return { failure: conflict(INVALID_CONFIG_MESSAGE) };
      parseWorkspaceConfig(before, configPath);
      paused = pauseAutomationEntry(before, id);
    } catch {
      return { failure: conflict(INVALID_CONFIG_MESSAGE) };
    }
    if (!paused.ok) return { failure: refusal(id, paused.reason) };
    writeFileAtomic(configPath, paused.text);
    return { before, after: paused.text };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      failure: { status: 500, body: { error: `could not pause the automation: ${message}` } },
    };
  } finally {
    lock.release();
  }
}

/**
 * Route the pause request; null for any other path.
 *
 * @param actor - Audit identity (`dashboard:<login>`)
 */
export async function routePauseAutomation(
  data: DashboardData,
  pathname: string,
  actor: string,
): Promise<ApiResponse | null> {
  const segment = PAUSE_PATH.exec(pathname)?.[1];
  if (segment === undefined) return null;
  let automationId: string;
  try {
    automationId = decodeURIComponent(segment);
  } catch {
    return badRequest("automation id is not valid URL encoding");
  }
  const change = pauseLocked(data.workspaceDir, automationId);
  if ("failure" in change) return change.failure;
  const rationale = `Paused automation "${automationId}"`;
  console.log(`⏸️  ${rationale} (${actor})`);
  const { summary, reload } = await reportConfigChange(data, {
    ...change,
    automationId,
    rationale,
    actor,
  });
  const body: PausedAutomationResponse = { automationId, reload, message: summary };
  return { status: 200, body };
}
