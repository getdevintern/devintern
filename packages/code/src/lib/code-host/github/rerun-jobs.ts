/** Re-run the failed jobs of a GitHub Actions workflow run. */

import { Utils } from "../../utils";
import { apiErrorMessage } from "./github-errors";
import { errorDetail } from "./response-schemas";
import type { GitHubReviewsClient } from "./reviews";

/**
 * Re-run only the failed jobs (and the jobs that depend on them) of one
 * workflow run. Needs `Actions: Write`. The request is sent exactly once: a
 * retry after a lost response could start a second re-run.
 *
 * @throws When GitHub refuses the request or cannot be reached
 */
export async function rerunFailedWorkflowJobs(
  client: Pick<GitHubReviewsClient, "getToken">,
  owner: string,
  repo: string,
  runId: number,
): Promise<void> {
  const token = await client.getToken(owner, repo);
  const response = await Utils.fetchWithRetry(
    `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "devintern",
      },
    },
    { maxRetries: 0 },
  );
  if (!response.ok) {
    throw new Error(apiErrorMessage(response.status, await errorDetail(response)));
  }
}
