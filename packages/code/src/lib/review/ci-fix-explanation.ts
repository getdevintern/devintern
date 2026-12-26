/**
 * The CI fix agent's explanation for making no change.
 *
 * The repair subprocess stores the agent's final answer on its run, and the
 * worker's watcher reads it back for the exhausted-attempts comment. The text
 * is agent output influenced by untrusted CI logs and ends up where others can
 * read it, so it is cleaned before it is stored.
 */
import { recordRunStage } from "../state/run-recorder";
import type { RunStore } from "../state/run-recorder";
import { cleanAgentExplanation } from "./agent-text";

/** The part of a CI-fix run's `implementation` stage detail that is read back. */
interface NoChangeDetail {
  /** Head commit the agent looked at. */
  noChangeHeadSha: string;
  /** Cleaned final answer; the dashboard renders `report` as Markdown. */
  report: string;
  /** Watcher ids of the CI results the agent looked at. */
  noChangeFailureIds?: string[];
}

/**
 * Keep the agent's final answer with the current run (best effort).
 *
 * @param headSha - Head commit the failing checks ran on
 * @param answer - The agent's stdout; never the combined output, which can echo the prompt
 * @param failureIds - Watcher ids of the CI results the agent was given
 */
export function recordNoChangeExplanation(
  headSha: string,
  answer: string | undefined,
  failureIds?: string[],
): void {
  const report = cleanAgentExplanation(answer ?? "");
  if (!report) return;
  const detail: NoChangeDetail = {
    noChangeHeadSha: headSha,
    report,
    ...(failureIds ? { noChangeFailureIds: failureIds } : {}),
  };
  recordRunStage("implementation", {
    status: "skipped",
    summary: "agent made no change and explained why",
    detail,
  });
}

/** The no-change detail in a stage detail, when it is one for this head commit. */
function noChangeForHead(detail: string | undefined, headSha: string): NoChangeDetail | undefined {
  if (!detail) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { noChangeHeadSha, report, noChangeFailureIds } = parsed as Partial<
    Record<keyof NoChangeDetail, unknown>
  >;
  if (noChangeHeadSha !== headSha || typeof report !== "string" || !report) return undefined;
  return {
    noChangeHeadSha: headSha,
    report,
    noChangeFailureIds: Array.isArray(noChangeFailureIds)
      ? noChangeFailureIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/**
 * Walk the no-change details of this PR/MR's CI-fix runs on one head commit.
 *
 * @yields Details, latest run first
 */
function* noChangeDetails(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): Generator<NoChangeDetail> {
  const runs = store
    .listRuns({ origin: "ci_fix", limit: 1_000 })
    .filter((run) => run.repo === repo && run.prNumber === prNumber);
  for (const run of runs) {
    for (const stage of store.listStages(run.id)) {
      const detail = noChangeForHead(stage.detail, headSha);
      if (detail) yield detail;
    }
  }
}

/**
 * Explanation from the latest CI-fix run on this PR/MR that made no change on
 * this head commit.
 *
 * @param store - Run store shared with the repair subprocess
 * @param repo - Repository slug (GitLab: project path) stored on the run
 */
export function latestNoChangeExplanation(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): string | undefined {
  for (const detail of noChangeDetails(store, repo, prNumber, headSha)) return detail.report;
  return undefined;
}

/**
 * Ids of the CI results on this head commit for which a repair already
 * concluded, with an explanation, that no code change is right.
 *
 * @param repo - Repository slug (GitLab: project path) stored on the run
 */
export function explainedCiFailureIds(
  store: Pick<RunStore, "listRuns" | "listStages">,
  repo: string,
  prNumber: number,
  headSha: string,
): Set<string> {
  const ids = new Set<string>();
  for (const detail of noChangeDetails(store, repo, prNumber, headSha)) {
    for (const id of detail.noChangeFailureIds ?? []) ids.add(id);
  }
  return ids;
}
