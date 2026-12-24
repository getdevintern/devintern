/** Construction of the fleet's auto-merge watcher. */

import { parseEnvInteger } from "../config/env-integer";
import type { RunStore } from "../state/run-recorder";
import type { WorkspaceConfig } from "./config";
import { isSlugHeld } from "./held-repos";
import { teamAutoMergeSlugs } from "./team-pr-sync";

type FleetGitHubClient = import("../code-host/github/reviews").GitHubReviewsClient;
type AutoMergeWatcherAcquirer = import("../acquirers/auto-merge-watcher").AutoMergeWatcherAcquirer;
type AutoMergeWatcherOptions = import("../acquirers/auto-merge-watcher").AutoMergeWatcherOptions;
type WorkerState = import("../state/worker-state").WorkerState;
type WebhookQueue = import("../state/webhook-queue").WebhookQueue;

/**
 * Auto-merge watcher (off by default): same PR registry and supervisor as
 * reviews; the switch and policy are read live so reloads need no restart.
 */
export async function buildAutoMergeWatcher(params: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: WorkerState;
  queue: WebhookQueue;
  gh: (slug: string) => FleetGitHubClient;
  mergePr: AutoMergeWatcherOptions["mergePr"];
  runStore: RunStore;
  /** Harness to record on a PR run opened for `slug`. */
  harness: (slug: string, pinned: string | undefined) => string;
  intervalSeconds: number;
  verbose: boolean | undefined;
  isStackedBase?: AutoMergeWatcherOptions["isStackedBase"];
  admissionsBlocked?: AutoMergeWatcherOptions["admissionsBlocked"];
}): Promise<AutoMergeWatcherAcquirer> {
  const { config, gh, workspaceDir } = params;
  const { AutoMergeWatcherAcquirer: Watcher, DEFAULT_AUTO_MERGE_QUIET_SECONDS } =
    await import("../acquirers/auto-merge-watcher");
  const { isGitHubNotFound } = await import("../code-host/github/github-errors");
  const { fleetAutoMergePolicyFingerprint } = await import("./fleet-events");
  const { OPEN_PR_LIST_PAGE_SIZE } = await import("../acquirers/team-pr-sweep");
  const settings = config.workspace.autoMerge;
  if (
    settings.enabled &&
    !settings.review &&
    settings.safePaths.length === 0 &&
    config.repos.every((repo) => !repo.autoMergeSafePaths?.length)
  ) {
    console.warn(
      "⚠️  [workspace].auto_merge is on with auto_merge_review = false and no " +
        "auto_merge_safe_paths, so no pull request can ever qualify.",
    );
  }
  return new Watcher({
    intervalSeconds: params.intervalSeconds,
    enabled: () => config.workspace.autoMerge.enabled,
    workerState: params.workerState,
    queue: params.queue,
    fetchPr: async (repo, n, etag) => {
      const [owner = "", name = ""] = repo.split("/");
      try {
        return await gh(repo).conditionalGet(`/repos/${repo}/pulls/${n}`, owner, name, etag);
      } catch (error) {
        if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
        throw error;
      }
    },
    mergePr: params.mergePr,
    runStore: params.runStore,
    // Only a run that can reach the agent review names a harness: the pinned
    // review agent, otherwise the failover entry that is active right now.
    harness: (repo) =>
      config.workspace.autoMerge.review
        ? params.harness(repo, config.workspace.autoMerge.agent?.harness)
        : undefined,
    policyFingerprint: (slug) => fleetAutoMergePolicyFingerprint(config, slug, workspaceDir),
    recheckOnPush: () => config.workspace.autoMerge.recheckOnPush,
    isStackedBase: params.isStackedBase,
    admissionsBlocked: params.admissionsBlocked,
    isRepoHeld: (slug) => isSlugHeld(config, slug),
    // Factory form: reloads toggling `auto_merge_team_prs` apply next tick.
    teamPrRepos: () => teamAutoMergeSlugs(config).filter((slug) => !isSlugHeld(config, slug)),
    listOpenPullRequests: async (repo, etag) => {
      const [owner = "", name = ""] = repo.split("/");
      try {
        return await gh(repo).conditionalGet(
          `/repos/${repo}/pulls?state=open&per_page=${OPEN_PR_LIST_PAGE_SIZE}`,
          owner,
          name,
          etag,
        );
      } catch (error) {
        if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
        throw error;
      }
    },
    quietSeconds: parseEnvInteger(
      "WORKER_AUTO_MERGE_QUIET_SECONDS",
      DEFAULT_AUTO_MERGE_QUIET_SECONDS,
      { min: 0 },
    ),
    verbose: params.verbose,
  });
}
