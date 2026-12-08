/**
 * Show a created pull request on its ticket, for trackers that support it.
 */

import { pullRequestTitle } from "../code-host/shared";
import type { TaskTrackerClient } from "../trackers/client";

/**
 * Link the pull or merge request from the ticket. Failures are logged and
 * never fail the run.
 */
export async function linkPullRequestToTask(input: {
  tracker: TaskTrackerClient;
  taskKey: string;
  summary: string;
  url: string;
  /** `--skip-comments`: nothing is written to the tracker. */
  skipComments?: boolean;
}): Promise<void> {
  const { tracker, taskKey, url } = input;
  if (input.skipComments || !tracker.linkPullRequest) return;
  const number = url.match(/\/(\d+)\/?$/)?.[1];
  const title = pullRequestTitle(taskKey, input.summary);
  try {
    await tracker.linkPullRequest(taskKey, {
      url,
      title: `PR${number ? ` #${number}` : ""}: ${title}`,
    });
    console.log(`🔗 Attached the pull request to ${taskKey}`);
  } catch (error) {
    console.warn(
      `⚠️  Failed to attach the pull request to ${taskKey}: ${(error as Error).message}`,
    );
  }
}
