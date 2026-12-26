/** `quiet-repo`: a registered repository gets no work while the others do. */

import type { RepoConfig } from "../../workspace/config-types";
import { ADVISOR_WINDOW_DAYS, DAY_MS } from "../data";
import type { AdvisorRun } from "../data";
import { HISTORY_DAYS, readWorkerDays } from "../history-store";
import type { OpportunityDraft } from "../types";
import type { OpportunityCheck } from "./check";

const ID = "quiet-repo";
const MIN_REGISTERED_DAYS = 14;
/** Days within the window on which the worker ran with the repository registered. */
const MIN_WORKER_DAYS = 7;
const MIN_OTHER_RUNS = 5;

const lastSegment = (path: string) =>
  path
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .at(-1);

/**
 * Whether a run may be the repository's: runs record its workspace name or its
 * project path. A project of the same name under another owner counts too, so a
 * repository with work is never called quiet.
 */
function mayBelongTo(run: AdvisorRun, repo: RepoConfig): boolean {
  if (run.repo === undefined) return false;
  if (run.repo.toLowerCase() === repo.name.toLowerCase()) return true;
  return run.repo.includes("/") && lastSegment(run.repo) === lastSegment(repo.remote);
}

export const quietRepo: OpportunityCheck = {
  id: ID,
  run: ({ workspace: { config }, history, now, reposWithPack }) => {
    if (!history) return { drafts: [] };
    history.data.requireColumns("runs", ["repo"]);
    const runs = history.data.runs();
    const windowStart = now - ADVISOR_WINDOW_DAYS * DAY_MS;
    const drafts = config.repos.flatMap((repo): OpportunityDraft[] => {
      if (reposWithPack.has(repo.name) || runs.some((run) => mayBelongTo(run, repo))) return [];
      const others = config.repos.filter((other) => other !== repo);
      // Runs of the worker: a manual one says nothing about it.
      const otherRuns = runs.filter(
        (run) => run.origin !== "manual" && others.some((other) => mayBelongTo(run, other)),
      ).length;
      const days = readWorkerDays(history.db, repo.name, now - HISTORY_DAYS * DAY_MS);
      const registeredAt = days[0];
      if (registeredAt === undefined || registeredAt > now - MIN_REGISTERED_DAYS * DAY_MS) {
        return [];
      }
      if (days.filter((at) => at >= windowStart).length < MIN_WORKER_DAYS) return [];
      if (otherRuns < MIN_OTHER_RUNS) return [];
      return [
        {
          key: `${ID}:${repo.name}`,
          repo: repo.name,
          title: `Give ${repo.name} some work`,
          detail:
            `${repo.name} had no runs in the last ${ADVISOR_WINDOW_DAYS} days, while the worker did ${otherRuns} in other repositories. ` +
            `Queue a task with \`devintern worker add --repo ${repo.name}\`, route tickets to it, or schedule an automation there.`,
          action: { kind: "open_docs" },
          docsPath: "/docs/code/delegation",
        },
      ];
    });
    return { drafts };
  },
};
