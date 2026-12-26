import type { MergeStateAnswer } from "../dependencies/gate";
import type { WorkerState } from "../state/worker-state";
import type { WorkspaceConfig } from "./config";
import { gitHubSlugFromRemote } from "./env";
import { createFleetGitHubClientResolver } from "./fleet-event-acquirers";

/**
 * Build the injected-task acquirer's merge-state lookup: ask GitHub whether a
 * dependency PR the gate waits on (closed with an unknown reason, or still
 * `open` in the registry, or merged without a host merge time the gate needs
 * to order stacked merges) merged or closed, and record the answer (with
 * GitHub's `merged_at` and base ref for a merge) in `agent_prs`, so the
 * dependency gate (and later readers) never ask again.
 * The open case covers workspaces where no review poller watches the PR
 * (e.g. no fleet GitHub credentials). An open PR returns `null`.
 *
 * Only GitHub repos are looked up; GitLab pollers record the outcome when they
 * observe the close, and anything unresolvable (e.g. Bitbucket) stays unknown
 * (the dependent keeps waiting). Auth follows the mode the event wiring chose
 * (`token-only` for relay-hosted workspaces, else `app-first`).
 */
export function createDependencyMergeStateResolver(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: Pick<WorkerState, "markAgentPrClosed">;
}): (lookup: {
  repo: string;
  pr: { number: number };
  signal?: AbortSignal;
}) => Promise<MergeStateAnswer | null> {
  const { config, workspaceDir, workerState } = options;
  let resolver:
    | ((slug: string) => import("../code-host/github/reviews").GitHubReviewsClient)
    | undefined;
  return async ({ repo, pr, signal }) => {
    const repoConfig = config.repos.find((candidate) => candidate.name === repo);
    const slug = repoConfig
      ? (repoConfig.env.GITHUB_REPO ?? gitHubSlugFromRemote(repoConfig.remote))
      : undefined;
    if (!slug) return null;
    const { GITHUB_AUTH_MODE_ENV, GitHubReviewsClient } =
      await import("../code-host/github/reviews");
    const { closeReasonFromPr, mergeDetailsFromPr } = await import("../review/agent-pr-reconciler");
    resolver ??= createFleetGitHubClientResolver(
      config,
      workspaceDir,
      process.env[GITHUB_AUTH_MODE_ENV] === "token-only",
      GitHubReviewsClient,
    );
    const [owner = "", name = ""] = slug.split("/");
    const result = await resolver(slug).conditionalGet<
      import("../review/agent-pr-reconciler").PolledPr
    >(`/repos/${slug}/pulls/${pr.number}`, owner, name, undefined, signal);
    if (!result.data) return null;
    const reason = closeReasonFromPr("closed", result.data);
    if (!reason || result.data.state === "open") return null;
    const merge = reason === "merged" ? mergeDetailsFromPr(result.data) : undefined;
    workerState.markAgentPrClosed(slug, pr.number, reason, merge);
    return { state: reason, ...merge };
  };
}
