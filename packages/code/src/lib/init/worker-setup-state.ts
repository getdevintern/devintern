/**
 * What `devintern init` says and does in a checkout the worker already manages:
 * whether the worker setup stopped partway, decided from local files only (no
 * network call, no prompt), and the matching text.
 */

import { readStoredSession } from "@devintern/auth";
import { shouldSkipLicenseCheck } from "@devintern/license-check";
import { resolveGitHubAuth, resolveJiraAuth, resolveLinearAuth } from "@devintern/task-trackers";

import { shellQuote } from "../account/worker-pilot";
import { loadSupabaseConfig } from "../cli/bootstrap";
import { resolveWorkerStatus } from "../observability/dashboard-worker-status";
import { polledSources } from "../observability/polled-sources";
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
export type WorkerSetupGap = "task-query" | "sign-in" | "tracker";

const GAP_TEXT: Record<WorkerSetupGap, string> = {
  "task-query": "set the ready-tasks query",
  "sign-in": "sign in to start your 14-day Worker Pilot",
  tracker: "connect your tracker",
};

/** Trackers the wizard can leave unconnected, and how each finds its credential. */
const CONNECTABLE = new Map<string, (env: Record<string, string | undefined>) => unknown>([
  ["github", resolveGitHubAuth],
  ["jira", resolveJiraAuth],
  ["linear", resolveLinearAuth],
]);

/**
 * Whether the workspace tracker was left for after setup and still has no
 * credential, not even a revoked one. `[[teams]]` connect one by one with
 * `worker connect`, so the wizard has nothing to offer them.
 */
function trackerNotConnected(
  config: WorkspaceConfig,
  workspaceDir: string,
  processEnv: Record<string, string | undefined>,
): boolean {
  return polledSources(config, workspaceDir, processEnv).some((source) => {
    const resolveAuth = source.team ? undefined : CONNECTABLE.get(source.tracker);
    return resolveAuth !== undefined && !resolveAuth(source.env);
  });
}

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
 * explains it. Neither is a stopped worker: running it in a terminal, or not at
 * all, is a choice, so {@link savedSetupLines} reports it instead. Empty when
 * nothing is left to answer, or when the state cannot be read.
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
      ...(trackerNotConnected(config, workspaceDir, processEnv) ? (["tracker"] as const) : []),
    ];
  } catch {
    return [];
  }
}

/** "set the ready-tasks query and sign in to …", for a `Left:` line. */
export function describeSetupGaps(gaps: readonly WorkerSetupGap[]): string {
  return new Intl.ListFormat("en").format(gaps.map((gap) => GAP_TEXT[gap]));
}

/**
 * The first lines of the status, from the worker's local lock file. Only a
 * running worker counts as set up: setup can also have stopped after the
 * sign-in, at the GitHub App or service step, so that nothing picks up tickets.
 */
function workerStateLines(repoName: string, workspaceDir: string): string[] {
  const worker = resolveWorkerStatus(workspaceDir);
  if (worker.status === "running") {
    return [`✅ This checkout is set up for the worker as "${repoName}".`];
  }
  const saved = `ℹ️  The worker settings for "${repoName}" are saved, but`;
  if (worker.reason === "pid-namespace") {
    return [
      `${saved} it cannot be checked from this sandbox whether a worker is running.`,
      "   On the host:      devintern worker status",
    ];
  }
  return [
    `${saved} no worker is running, so nothing picks up tickets.`,
    "   Start it:         devintern worker service install   (or in a terminal: devintern worker)",
    "   Repeat setup:     devintern worker init   (if it stopped before the GitHub App or service step)",
  ];
}

/** The short status of a worker checkout with no {@link workerSetupGaps}. */
export function savedSetupLines(repoName: string, workspaceDir: string): string[] {
  return [
    ...workerStateLines(repoName, workspaceDir),
    "   Check it:         devintern worker doctor",
    `   Hand it a task:   devintern worker add --repo ${shellQuote(repoName)} --title '…'`,
    `   Change settings:  devintern worker init   (config: ${workspaceConfigPath(workspaceDir)})`,
  ];
}
