/**
 * What setup can suggest for the repository it just connected. The worker has
 * neither cloned it nor looked it up yet, so this reads the person's checkout
 * and asks the code host itself, once and within a time limit.
 */

import { loadWorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import type { HostActivity } from "./host-activity";
import { lookupHostActivity } from "./host-lookup";
import { repoHostEnv } from "./host-repository";
import { readOpportunities } from "./opportunities";
import type { AdvisorOpportunity } from "./types";

/** The most a slow or unreachable code host adds to setup. */
const SETUP_LOOKUP_TIMEOUT_MS = 10_000;

export interface SetupOpportunityDeps {
  /** Time limit of the code host lookup (tests). */
  lookupTimeoutMs?: number;
}

async function lookUp(
  workspaceDir: string,
  repo: string,
  timeoutMs: number,
): Promise<HostActivity | undefined> {
  const config = workerWorkspaceView(loadWorkspaceConfig(workspaceConfigPath(workspaceDir)));
  const entry = config.repos.find(({ name }) => name === repo);
  if (!entry) return undefined;
  try {
    const env = repoHostEnv(config, entry, workspaceDir);
    return (await lookupHostActivity(entry.remote, env, { timeoutMs })).activity;
  } catch {
    // The files of the checkout may still tell something.
    return undefined;
  }
}

/**
 * The open opportunities of one repository, at most three. Changes nothing, and
 * never rejects or prints: a failure means there is nothing to suggest.
 *
 * @param target.checkout - The person's checkout of the repository
 */
export async function setupOpportunities(
  target: { workspaceDir: string; repo: string; checkout: string },
  { lookupTimeoutMs = SETUP_LOOKUP_TIMEOUT_MS }: SetupOpportunityDeps = {},
): Promise<AdvisorOpportunity[]> {
  const { workspaceDir, repo, checkout } = target;
  try {
    const hostActivity = await lookUp(workspaceDir, repo, lookupTimeoutMs);
    const { opportunities = [] } = readOpportunities(
      {
        dbPath: workspaceDbPath(workspaceDir),
        workspaceDir,
        checkouts: new Map([[repo, checkout]]),
      },
      { focus: { repo, ...(hostActivity ? { hostActivity } : {}) } },
    );
    return opportunities;
  } catch {
    return [];
  }
}
