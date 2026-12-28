/**
 * Best-effort registration of a freshly created PR in the agent PR registry.
 * Split out of `worker-state.ts` to keep that module within its size limit.
 */

import { parseChangeRequestUrl } from "../code-host/index";
import type { ChangeRequestIdentity } from "../code-host/index";
import { buildTicketUrl } from "../task/ticket-url";
import { WorkerState } from "./worker-state";

/**
 * Best-effort registration of a freshly created PR in the agent PR registry.
 * Never throws — a bookkeeping failure must not fail the run that just
 * successfully created a PR.
 *
 * The ticket URL is derived here, in the worker/CLI process that has the
 * project's tracker configuration loaded, and frozen in the registry so the
 * dashboard never has to re-derive it from its own (possibly unrelated)
 * environment.
 *
 * @param prUrl - PR URL returned by the PR client
 * @param branch - Source branch of the PR
 * @param taskKey - Task tracker key the PR implements
 * @param identity - Provider identity returned directly by the creation client
 * @param changedLines - Lines the PR adds plus removes, when known
 */
export function recordAgentPrFromUrl(
  prUrl: string,
  branch?: string,
  taskKey?: string,
  identity?: ChangeRequestIdentity,
  changedLines?: number,
): void {
  try {
    const parsed =
      identity ??
      parseChangeRequestUrl(prUrl, {
        gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
      });
    if (!parsed) {
      return;
    }
    const ticketUrl = buildTicketUrl(process.env.TASK_TRACKER, taskKey);
    const state = new WorkerState();
    try {
      state.recordAgentChangeRequest(parsed, { branch, taskKey, ticketUrl, changedLines });
    } finally {
      state.close();
    }
  } catch (error) {
    console.warn(`⚠️  Could not record agent PR for polling: ${(error as Error).message}`);
  }
}
