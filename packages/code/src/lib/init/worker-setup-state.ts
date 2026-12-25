/**
 * What `devintern init` says and does in a checkout the worker already manages:
 * whether the worker setup stopped partway, decided from local files only (no
 * network call, no prompt), and the matching text.
 */

import { readStoredSession } from "@devintern/auth";
import { shouldSkipLicenseCheck } from "@devintern/license-check";

import { shellQuote } from "../account/worker-pilot";
import { loadSupabaseConfig } from "../cli/bootstrap";
import { hasNothingToAcquire } from "../observability/work-sources-readiness";
import type { WorkspaceConfig } from "../workspace/config";
import { parseEnvFile } from "../workspace/env";
import {
  legacyWorkspaceConfigDir,
  workspaceCodeStateDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";

/** A part of the worker setup that is still missing. */
export type WorkerSetupGap = "task-query" | "sign-in";

const GAP_TEXT: Record<WorkerSetupGap, string> = {
  "task-query": "set the ready-tasks query",
  "sign-in": "sign in to start your 14-day Worker Pilot",
};

/** A sign-in is stored for the worker; whether it is still accepted is `worker doctor`'s question. */
async function hasStoredSignIn(workspaceDir: string): Promise<boolean> {
  // An older release's session stays in the legacy directory until the next worker command.
  for (const dir of [workspaceCodeStateDir(workspaceDir), legacyWorkspaceConfigDir(workspaceDir)]) {
    if (await readStoredSession(loadSupabaseConfig(dir))) return true;
  }
  return false;
}

/**
 * What an interrupted `worker init` left undone, in setup order. An expired
 * Pilot or license is not a gap: that setup is finished and `worker doctor`
 * explains it. Empty when setup is finished, or when its state cannot be read.
 *
 * @param processEnv - Environment under the workspace `.env`, whose values win as in the worker
 */
export async function workerSetupGaps(
  workspace: { workspaceDir: string; config: WorkspaceConfig },
  processEnv: Record<string, string | undefined> = process.env,
): Promise<WorkerSetupGap[]> {
  const { workspaceDir, config } = workspace;
  try {
    const env = { ...processEnv, ...parseEnvFile(workspaceEnvPath(workspaceDir)) };
    const entitled =
      shouldSkipLicenseCheck(env) ||
      Boolean(env.LICENSE_KEY) ||
      (await hasStoredSignIn(workspaceDir));
    return [
      ...(hasNothingToAcquire(config) ? (["task-query"] as const) : []),
      ...(entitled ? [] : (["sign-in"] as const)),
    ];
  } catch {
    return [];
  }
}

/** "set the ready-tasks query and sign in to …", for a `Left:` line. */
export function describeSetupGaps(gaps: readonly WorkerSetupGap[]): string {
  return new Intl.ListFormat("en").format(gaps.map((gap) => GAP_TEXT[gap]));
}

/** The short status of a finished worker checkout. */
export function finishedSetupLines(repoName: string, workspaceDir: string): string[] {
  return [
    `✅ This checkout is set up for the worker as "${repoName}".`,
    "   Check it:         devintern worker doctor",
    `   Hand it a task:   devintern worker add --repo ${shellQuote(repoName)} --title '…'`,
    `   Change settings:  devintern worker init   (config: ${workspaceConfigPath(workspaceDir)})`,
  ];
}
