/**
 * DevIntern's own pull requests: which ones the daily lookup asks the code host
 * about, and whose the commits on them are.
 *
 * The worker commits with the git identity of its host, often the same person's
 * who reviews, so an author name alone proves nothing. What does is when a
 * commit was made: every run on a pull request is recorded with its times.
 */

import type { Database } from "bun:sqlite";

import type { CommitFacts, PullFacts } from "../code-host/pull-facts";
import { collectFacts } from "../observability/dashboard-pr-outcomes";
import { listAgentPrStatsRows } from "../state/agent-pr-stats";
import { RunPrWorkReader } from "../state/run-pr-work";
import { gitHubSlugFromRemote } from "../workspace/env";
import { ADVISOR_WINDOW_DAYS, DAY_MS } from "./data";
import { hasTable } from "./history-store";

/** Pull requests looked up per repository and day; with more, auto-merge is not judged. */
export const MAX_LOOKED_UP_PULLS = 200;

export interface AgentPullNumbers {
  numbers: number[];
  /** Whether these are all that count. */
  complete: boolean;
}

/** The registered pull requests of a GitHub repository that are open or closed within the window. */
export function agentPullNumbers(
  db: Database,
  remote: string,
  now: number,
): AgentPullNumbers | undefined {
  const slug = gitHubSlugFromRemote(remote);
  if (!slug || !hasTable(db, "agent_prs")) return undefined;
  const rows = db
    .query<{ pr_number: number }, [string, number, number]>(
      `SELECT pr_number FROM agent_prs
       WHERE provider = 'github' AND lower(repo) = lower(?)
         AND (state = 'open' OR updated_at >= ?)
       ORDER BY pr_number DESC LIMIT ?`,
    )
    .all(slug, now - ADVISOR_WINDOW_DAYS * DAY_MS, MAX_LOOKED_UP_PULLS + 1);
  return {
    numbers: rows.slice(0, MAX_LOOKED_UP_PULLS).map((row) => row.pr_number),
    complete: rows.length <= MAX_LOOKED_UP_PULLS,
  };
}

/** Git keeps whole seconds only. */
const GIT_CLOCK_MS = 1000;
/** Distance from every run at which a commit is certainly not the worker's. */
const APART_MS = 60_000;

/** A looked up pull request, with what the recorded runs tell about it. */
export interface JudgedPull {
  pull: PullFacts;
  /** The worker's auto-merge merged it. */
  autoMerged: boolean;
  /** Whether every commit is certainly the worker's. */
  onlyAgentCommits: boolean;
  /** Whether a commit is certainly a person's own work. */
  isPersonsCommit: (commit: CommitFacts) => boolean;
}

/** Tie looked up pull requests to the runs that worked on them. */
export function judgePulls(
  db: Database,
  remote: string,
  pulls: readonly PullFacts[],
): JudgedPull[] {
  const slug = gitHubSlugFromRemote(remote)?.toLowerCase();
  const wanted = new Set(pulls.map((pull) => pull.number));
  const rows = listAgentPrStatsRows(db, 0).filter(
    (row) => row.repo.toLowerCase() === slug && wanted.has(row.prNumber),
  );
  const { facts } = collectFacts(rows, new RunPrWorkReader(db));
  const byNumber = new Map(facts.map((fact) => [fact.pr.prNumber, fact]));
  const finishedAt = new Map(
    (
      db.query("SELECT id, finished_at FROM runs WHERE finished_at IS NOT NULL").all() as {
        id: number;
        finished_at: number;
      }[]
    ).map((row) => [row.id, row.finished_at]),
  );
  return pulls.map((pull) => {
    const fact = byNumber.get(pull.number);
    const runs = fact ? [...fact.taskRuns, ...fact.followUps] : [];
    const inRun = (at: number, slack: number, unfinishedEnd: number) =>
      runs.some(
        (run) =>
          at >= run.startedAt - slack && at <= (finishedAt.get(run.id) ?? unfinishedEnd) + slack,
      );
    const byAgent = (commit: CommitFacts) =>
      commit.likeFirst &&
      inRun(commit.authoredAt, GIT_CLOCK_MS, 0) &&
      inRun(commit.committedAt, GIT_CLOCK_MS, 0);
    return {
      pull,
      autoMerged:
        fact?.followUps.some((run) => run.origin === "auto_merge" && run.status === "succeeded") ??
        false,
      onlyAgentCommits:
        !pull.rewritten && Boolean(pull.commits?.length) && (pull.commits ?? []).every(byAgent),
      isPersonsCommit: (commit) =>
        // Without the run that opened it, runs are missing from this database.
        fact?.implementation !== undefined &&
        !pull.rewritten &&
        commit.byUser &&
        !commit.isMerge &&
        !inRun(commit.authoredAt, APART_MS, Infinity) &&
        !inRun(commit.committedAt, APART_MS, Infinity),
    };
  });
}
