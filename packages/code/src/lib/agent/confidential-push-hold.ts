import { PRManager } from "../code-host/manager";
import type { RepositoryVisibility } from "../code-host/shared";
import { confidentialPushBlocker, isConfidentialTask } from "../task/confidential";
import type { ConfidentialSignals } from "../task/confidential";
import { outcomeRunDisposition, parseImplementationOutcome } from "./implementation-outcome";

/**
 * Why publish must not push at all: the agent reported the goal as not met on a
 * confidential task, and the repository is not confirmed private. A successful
 * run publishes as usual (with neutral text).
 *
 * @param task - The task being delivered
 * @param agentOutput - Agent output carrying the outcome marker
 * @param visibility - Repository visibility lookup (tests)
 */
export async function confidentialPushHold(
  task: ConfidentialSignals,
  agentOutput: string,
  visibility: () => Promise<RepositoryVisibility | undefined> = () =>
    new PRManager().getRepositoryVisibility(),
): Promise<string | undefined> {
  if (!isConfidentialTask(task)) return undefined;
  const { status } = outcomeRunDisposition(parseImplementationOutcome(agentOutput));
  if (status !== "escalated") return undefined;
  const why = await confidentialPushBlocker(visibility);
  return why && `the agent reported the goal as blocked; ${why}: the branch was not pushed`;
}
