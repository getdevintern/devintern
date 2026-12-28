/**
 * The pull request part of a run's detail response (`GET /api/runs/:id`):
 * what became of the agent PR the run is about, from the local registry only.
 */

import type { CodeHostProvider } from "../code-host/index";
import type { RunRecord } from "../state/run-recorder";
import type { AgentPr } from "../state/worker-state";

export interface RunPrView {
  provider: CodeHostProvider;
  instanceUrl: string;
  /** Project path, as the diff route expects it. */
  repo: string;
  prNumber: number;
  /** `closed` also covers a PR that left the open state for an unknown reason. */
  state: "open" | "merged" | "closed";
  /** When the PR merged (epoch ms); omitted when the time was not recorded. */
  mergedAt?: number;
  /** What the PR is about, from the task that produced it; omitted when unknown. */
  title?: string;
  /** Whether `GET /api/agent-prs/diff` can serve this PR. */
  diffAvailable: boolean;
}

export function prState(pr: AgentPr): RunPrView["state"] {
  if (pr.state === "open") return "open";
  return pr.closeReason === "merged" || pr.mergedAt !== undefined ? "merged" : "closed";
}

export function toRunPrView(
  pr: AgentPr,
  extra: { title?: string; diffAvailable: boolean },
): RunPrView {
  const state = prState(pr);
  return {
    provider: pr.provider,
    instanceUrl: pr.instanceUrl,
    repo: pr.projectPath,
    prNumber: pr.changeNumber,
    state,
    ...(state === "merged" && pr.mergedAt !== undefined ? { mergedAt: pr.mergedAt } : {}),
    ...(extra.title !== undefined ? { title: extra.title } : {}),
    diffAvailable: extra.diffAvailable,
  };
}

/**
 * Name the operator's next step when auto-merge escalated a PR that is still
 * open; any other run keeps its retry info as is.
 */
export function withOpenPrReason<T extends { eligible: boolean; reason?: string }>(
  retry: T,
  run: Pick<RunRecord, "origin" | "status">,
  pr: RunPrView | undefined,
): T {
  const leftForPerson =
    !retry.eligible &&
    run.origin === "auto_merge" &&
    run.status === "escalated" &&
    pr?.state === "open";
  if (!leftForPerson) return retry;
  return {
    ...retry,
    reason: "auto-merge left this PR for a person to review and merge on the code host",
  };
}
