/**
 * What a repository's recent CI and review history adds up to, for the
 * advisor. Neutral contract and counting; the providers only read pages.
 * Results are numbers: comment text is looked at to leave out the worker's own
 * comments and never returned.
 */

/** CI results of the last commits pushed to the default branch. */
export interface CiHistory {
  failedCommits: number;
  commits: number;
}

export interface ReviewHistory {
  comments: number;
  /** Merged pull or merge requests the comments are on. */
  changes: number;
}

/** Bounded reads of one repository. Each throws when it fails and is null when it cannot tell. */
export interface RepoHistory {
  ciOnDefaultBranch(since: Date): Promise<CiHistory>;
  /**
   * Workflow runs that failed and then passed when re-run on the same commit.
   * Absent where the API does not list re-runs.
   *
   * @param enough - The smallest count worth telling apart from none
   */
  passedOnRerun?(since: Date, enough: number): Promise<number | null>;
  /** People's comments on the code of changes merged since then; stops at `enough`. */
  reviewComments(since: Date, enough: ReviewHistory): Promise<ReviewHistory | null>;
  isRateLimit(error: unknown): boolean;
}

export const HISTORY_PAGE_SIZE = 100;
const MAX_PAGES = 3;
const MAX_COMMITS = 20;

/** @param runs - Finished runs, newest first. A commit fails when any of its runs did. */
export function summarizeCi(runs: readonly { sha: string; failed: boolean }[]): CiHistory {
  const failedBySha = new Map<string, boolean>();
  for (const { sha, failed } of runs) {
    if (!failedBySha.has(sha) && failedBySha.size >= MAX_COMMITS) continue;
    failedBySha.set(sha, failed || failedBySha.get(sha) === true);
  }
  return {
    failedCommits: [...failedBySha.values()].filter(Boolean).length,
    commits: failedBySha.size,
  };
}

export interface HistoryPage {
  /** Numbers of the changes this page contributes: merged ones, or one per comment. */
  changes: number[];
  last: boolean;
}

/**
 * Count comments on merged changes, reading as few pages as it takes. Null when
 * the page limit is reached before there are `enough`.
 */
export async function countReviewComments(
  enough: ReviewHistory,
  mergedPage: (page: number) => Promise<HistoryPage>,
  commentPage: (page: number, merged: ReadonlySet<number>) => Promise<HistoryPage>,
): Promise<ReviewHistory | null> {
  const merged = new Set<number>();
  let complete = false;
  for (let page = 1; page <= MAX_PAGES && !complete; page++) {
    const { changes, last } = await mergedPage(page);
    for (const change of changes) merged.add(change);
    complete = last;
  }
  if (complete && merged.size < enough.changes) return { comments: 0, changes: 0 };
  const commented = new Set<number>();
  let comments = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { changes, last } = await commentPage(page, merged);
    for (const change of changes) {
      if (!merged.has(change)) continue;
      comments++;
      commented.add(change);
    }
    const found = { comments, changes: commented.size };
    if (comments >= enough.comments && commented.size >= enough.changes) return found;
    if (last) return complete ? found : null;
  }
  return null;
}
