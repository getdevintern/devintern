/** `feature:ci-repair`: people push commits to get the worker's failing pull requests through CI. */

import { isAutomationsOnly } from "../../workspace/worker-mode";
import { judgePulls } from "../agent-pulls";
import type { JudgedPull } from "../agent-pulls";
import { CI_REPAIR_KEY, configChangeAction } from "../config-change";
import { ADVISOR_WINDOW_DAYS, DAY_MS } from "../data";
import { hostRepository, repoHostEnv } from "../host-repository";
import type { OpportunityCheck, OpportunityContext } from "./check";

/** Pull requests a person repaired, over all repositories. */
export const MIN_REPAIRED = 5;

/**
 * Whether CI failed, and the next time it passed a person had committed since.
 * When only the worker had, it repaired the pull request itself.
 */
function repairedByPerson({ pull, isPersonsCommit }: JudgedPull, since: number): boolean {
  let failing = false;
  let helped = false;
  for (const commit of pull.commits ?? []) {
    if (failing && isPersonsCommit(commit)) helped = true;
    if (commit.ci === "failed" && commit.committedAt >= since) failing = true;
    if (commit.ci === "passed") {
      if (failing && helped) return true;
      failing = false;
      helped = false;
    }
  }
  return false;
}

/** Repositories the worker can repair CI in. */
function repairableRepos({ workspace: { config, workspaceDir } }: OpportunityContext): string[] {
  return config.repos.flatMap((repo) => {
    const provider = hostRepository(repo.remote, repoHostEnv(config, repo, workspaceDir))?.provider;
    return provider === "github" || provider === "gitlab" ? [repo.name] : [];
  });
}

export const ciRepair: OpportunityCheck = {
  id: CI_REPAIR_KEY,
  run: (context) => {
    const { workspace, history, hostOf, now } = context;
    const { config } = workspace;
    if (!history || config.workspace.ciFailureFix || isAutomationsOnly(config))
      return { drafts: [] };
    const since = now - ADVISOR_WINDOW_DAYS * DAY_MS;
    const found = config.repos.flatMap((repo) => {
      const pulls = hostOf(repo)?.pullRequests?.pulls ?? [];
      if (pulls.length === 0) return [];
      const count = judgePulls(history.db, repo.remote, pulls).filter((pull) =>
        repairedByPerson(pull, since),
      ).length;
      return count > 0 ? [{ repo: repo.name, count }] : [];
    });
    const total = found.reduce((sum, { count }) => sum + count, 0);
    if (total < MIN_REPAIRED) return { drafts: [] };
    return {
      drafts: [
        {
          key: CI_REPAIR_KEY,
          repo: found[0]?.repo ?? "",
          title: "Let the worker repair failing CI on its pull requests",
          detail:
            `In the last ${ADVISOR_WINDOW_DAYS} days, ${total} of DevIntern's pull requests failed CI and passed only after a person pushed a commit (${found.map(({ repo, count }) => `${repo}: ${count}`).join(", ")}). ` +
            "The worker can repair them itself. Each repair uses tokens and may push commits.",
          action: configChangeAction(CI_REPAIR_KEY, repairableRepos(context)),
          docsPath: "/docs/code/pr-follow-up#ci-failures-on-the-agents-prs",
        },
      ],
    };
  },
};
