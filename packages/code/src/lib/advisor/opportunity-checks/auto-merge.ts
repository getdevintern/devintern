/**
 * `feature:auto-merge`: people merge the worker's pull requests without
 * changing them, after days of waiting. The one opportunity that touches merge
 * protection, so every doubt about any affected repository means no suggestion.
 */

import type { RepoConfig, WorkspaceConfig } from "../../workspace/config-types";
import { gitHubSlugFromRemote } from "../../workspace/env";
import { isAutomationsOnly } from "../../workspace/worker-mode";
import { median } from "../../state/run-stats-math";
import { judgePulls } from "../agent-pulls";
import type { JudgedPull } from "../agent-pulls";
import { AUTO_MERGE_KEY, configChangeAction } from "../config-change";
import { ADVISOR_WINDOW_DAYS, DAY_MS } from "../data";
import type { OpportunityCheck, OpportunityContext } from "./check";

/** Pull requests people merged, in each repository. */
export const MIN_MERGED = 15;
/** Share of those that needed neither requested changes nor a person's commit, in percent. */
export const MIN_UNTOUCHED_PERCENT = 90;
/** Median time from ready for review to merged. */
export const MIN_MEDIAN_WAIT_MS = DAY_MS;

/**
 * Whether the configuration already allows more than the suggested change, or
 * would once auto-merge is on. Such a choice is a person's; suggesting to
 * switch it on is not the advisor's place.
 */
function isLooser({ workspace, repos }: WorkspaceConfig): boolean {
  const { autoMerge } = workspace;
  return (
    autoMerge.policy !== "strict" ||
    autoMerge.requireChecks === false ||
    autoMerge.safePaths.length > 0 ||
    repos.some(
      (repo) =>
        (repo.autoMergePolicy ?? "strict") !== "strict" ||
        repo.autoMergeRequireChecks === false ||
        (repo.autoMergeSafePaths ?? []).length > 0 ||
        repo.autoMergeTeamPrs === true,
    )
  );
}

interface RepoEvidence {
  repo: string;
  merged: JudgedPull[];
  untouched: number;
  medianWait: number;
}

const waitOf = ({ pull }: JudgedPull) => (pull.mergedAt ?? 0) - pull.readyAt;

/** The evidence of one repository; null when it fails a condition or lacks data. */
function judgeRepo(
  repo: RepoConfig,
  { history, hostOf, now }: OpportunityContext,
): RepoEvidence | null {
  // Auto-merge exists on GitHub only.
  if (!history || !gitHubSlugFromRemote(repo.remote)) return null;
  const lookedUp = hostOf(repo)?.pullRequests;
  if (!lookedUp?.complete) return null;
  const since = now - ADVISOR_WINDOW_DAYS * DAY_MS;
  const recent = lookedUp.pulls.filter(
    ({ mergedAt, mergedByPerson }) => mergedByPerson && mergedAt !== null && mergedAt >= since,
  );
  if (recent.length < MIN_MERGED) return null;
  const merged = judgePulls(history.db, repo.remote, recent).filter((item) => !item.autoMerged);
  if (merged.length < MIN_MERGED) return null;
  // Null is unknown, which is not "was not reverted".
  if (merged.some(({ pull }) => pull.reverted !== false || !pull.hasChecks)) return null;
  const untouched = merged.filter(
    ({ pull, onlyAgentCommits }) => !pull.changesRequested && onlyAgentCommits,
  ).length;
  if (untouched * 100 < merged.length * MIN_UNTOUCHED_PERCENT) return null;
  const medianWait = median(merged.map(waitOf)) ?? 0;
  if (medianWait < MIN_MEDIAN_WAIT_MS) return null;
  return { repo: repo.name, merged, untouched, medianWait };
}

/** Rounded down: a wait is never told longer than it was. */
function days(ms: number): string {
  const value = Math.floor((ms / DAY_MS) * 10) / 10;
  return `${value} ${value === 1 ? "day" : "days"}`;
}

/** What strict mostly merges; empty when the changed files of any are unknown. */
function docsSentence(merged: readonly JudgedPull[]): string {
  if (merged.some(({ pull }) => pull.docsOrTestsOnly === null)) return "";
  const small = merged.filter(({ pull }) => pull.docsOrTestsOnly);
  if (small.length === 0) return ` None of the ${merged.length} changed only docs or tests.`;
  const wait = days(median(small.map(waitOf)) ?? 0);
  return ` ${small.length} of the ${merged.length} changed only docs or tests and waited ${wait} (median).`;
}

export const autoMerge: OpportunityCheck = {
  id: AUTO_MERGE_KEY,
  run: (context) => {
    const { config } = context.workspace;
    const { autoMerge: settings } = config.workspace;
    // Without the agent review nothing could merge under the suggested settings.
    if (settings.enabled || !settings.review || isAutomationsOnly(config)) return { drafts: [] };
    if (config.repos.length === 0 || isLooser(config)) return { drafts: [] };
    const judged: RepoEvidence[] = [];
    for (const repo of config.repos) {
      const evidence = judgeRepo(repo, context);
      if (!evidence) return { drafts: [] };
      judged.push(evidence);
    }
    const names = judged.map(({ repo }) => repo);
    const perRepo = judged.map(
      ({ repo, merged, untouched, medianWait }) =>
        `${repo}: people merged ${merged.length} of DevIntern's pull requests, ${untouched} of them without requesting changes or adding commits, after a median wait of ${days(medianWait)}`,
    );
    return {
      drafts: [
        {
          key: AUTO_MERGE_KEY,
          repo: names[0] ?? "",
          title: "Let the worker merge its safe pull requests",
          detail:
            `In the last ${ADVISOR_WINDOW_DAYS} days, ${perRepo.join("; ")}. None was reverted.` +
            docsSentence(judged.flatMap(({ merged }) => merged)) +
            " Under the strict policy an agent reviews each pull request once CI has passed, which uses tokens, and only docs, tests, and changes that keep all behavior merge without you.",
          action: configChangeAction(AUTO_MERGE_KEY, names),
          docsPath: "/docs/code/pr-follow-up#auto-merging-safe-prs",
        },
      ],
    };
  },
};
