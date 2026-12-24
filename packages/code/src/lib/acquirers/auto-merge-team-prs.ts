/**
 * Team-PR discovery for the auto-merge watcher (`auto_merge_team_prs = true`
 * per workspace repo): lists each opted-in repo's open PRs (ETag-conditional)
 * and picks teammates' PRs worth checking. Whether one may merge is decided
 * later, on its fresh payload, by `./auto-merge-watcher`.
 */

import { isTeamAuthor, OPEN_PR_LIST_PAGE_SIZE } from "./team-pr-sweep";
import type { PolledPrListItem } from "./team-pr-sweep";
import type { ConditionalResult } from "../review/agent-pr-reconciler";
import { isGitHubAuthError } from "../code-host/github/github-errors";

/** Which repos opted in, and how their open PRs are listed. */
export interface TeamPrSource {
  /**
   * GitHub slugs opted into auto-merging teammates' PRs
   * (`auto_merge_team_prs = true`). Read every tick so reloads apply.
   * Requires {@link TeamPrSource.listOpenPullRequests}.
   */
  teamPrRepos?: () => string[];
  /** List a repo's open PRs (team-PR discovery). */
  listOpenPullRequests?(
    repo: string,
    etag?: string,
  ): Promise<ConditionalResult<PolledPrListItem[]>>;
}

/** Last open-PR list of a team-PR repo (304 reuse). */
interface TeamPrList {
  etag?: string;
  items: PolledPrListItem[];
}

/** Finds teammates' open PRs in opted-in repos, one pass at a time. */
export class TeamPrDiscovery {
  /** Open-PR lists per team-PR repo (lowercased slug). */
  private readonly lists = new Map<string, TeamPrList>();
  /** Team-PR repos whose list sits at the page-size cap (warned once). */
  private readonly capWarned = new Set<string>();
  /** Team-PR repos whose open-PR list returned 404 (warned once until it reads again). */
  private readonly goneWarned = new Set<string>();
  /** Last logged team-PR scope, so enable/disable changes log once. */
  private scope = "";

  /**
   * @param name - Watcher name used as the log prefix
   * @param source - Live watcher options, read on every pass so reloads apply
   * @param onAuthFailure - Reports a credential GitHub rejected for a repo
   */
  constructor(
    private readonly name: string,
    private readonly source: TeamPrSource,
    private readonly onAuthFailure: (repo: string, error: Error) => void,
  ) {}

  /**
   * Teammates' open PRs in opted-in repos: same-repo, non-draft,
   * team-authored, and not already one of the agent's own PRs.
   * A repo whose list cannot be read contributes nothing this pass.
   */
  async discover(ownKeys: ReadonlySet<string>): Promise<Array<{ repo: string; prNumber: number }>> {
    const list = this.source.listOpenPullRequests;
    const repos = this.reposThisPass();
    if (!list || repos.length === 0) return [];
    const found: Array<{ repo: string; prNumber: number }> = [];
    for (const repo of repos) {
      const items = await this.readOpenPrs(repo, list);
      for (const item of items) {
        if (ownKeys.has(`${repo.toLowerCase()}#${item.number}`)) continue;
        if (isTeamCandidate(repo, item)) found.push({ repo, prNumber: item.number });
      }
    }
    return found;
  }

  /** A repo's open PRs, reusing the last list on a 304; empty when it cannot be read. */
  private async readOpenPrs(
    repo: string,
    list: NonNullable<TeamPrSource["listOpenPullRequests"]>,
  ): Promise<PolledPrListItem[]> {
    const repoKey = repo.toLowerCase();
    const cached = this.lists.get(repoKey);
    try {
      const result = await list(repo, cached?.etag);
      if (result.gone) {
        this.lists.delete(repoKey);
        this.warnGoneOnce(repo);
        return [];
      }
      this.goneWarned.delete(repoKey);
      if (result.notModified) return cached?.items ?? [];
      if (!result.data) return [];
      const items = result.data;
      this.lists.set(repoKey, { ...(result.etag ? { etag: result.etag } : {}), items });
      this.checkPageCap(repo, items.length);
      return items;
    } catch (error) {
      if (isGitHubAuthError(error)) {
        this.onAuthFailure(repo, error as Error);
      } else {
        console.warn(
          `⚠️  [${this.name}] listing open PRs on ${repo} failed: ${(error as Error).message}`,
        );
      }
      return [];
    }
  }

  /** Warn once while a team-PR repo's open-PR list answers 404. */
  private warnGoneOnce(repo: string): void {
    const repoKey = repo.toLowerCase();
    if (this.goneWarned.has(repoKey)) return;
    this.goneWarned.add(repoKey);
    console.warn(
      `⚠️  [${this.name}] GitHub returned 404 listing open PRs on ${repo}; skipping ` +
        "team PRs there until access returns",
    );
  }

  /** Team-PR repos active this pass; logs scope changes and prunes stale lists. */
  private reposThisPass(): string[] {
    const bySlug = new Map<string, string>();
    if (this.source.listOpenPullRequests && this.source.teamPrRepos) {
      for (const repo of this.source.teamPrRepos()) {
        if (!bySlug.has(repo.toLowerCase())) bySlug.set(repo.toLowerCase(), repo);
      }
    }
    const active = new Set(bySlug.keys());
    const label = [...active].sort().join(", ");
    if (label !== this.scope) {
      console.log(
        label
          ? `🌐 [${this.name}] auto-merge of team PRs enabled on: ${label}`
          : `🌐 [${this.name}] auto-merge of team PRs disabled`,
      );
      this.scope = label;
    }
    for (const repo of this.lists.keys()) if (!active.has(repo)) this.lists.delete(repo);
    for (const warned of [this.capWarned, this.goneWarned]) {
      for (const repo of warned) if (!active.has(repo)) warned.delete(repo);
    }
    return [...bySlug.values()];
  }

  /** Warn once while a team-PR repo's open-PR list sits at the page-size cap. */
  private checkPageCap(repo: string, length: number): void {
    const repoKey = repo.toLowerCase();
    if (length < OPEN_PR_LIST_PAGE_SIZE) {
      this.capWarned.delete(repoKey);
      return;
    }
    if (this.capWarned.has(repoKey)) return;
    this.capWarned.add(repoKey);
    console.warn(
      `⚠️  [${this.name}] ${repo}'s open-PR list hit the ${OPEN_PR_LIST_PAGE_SIZE}-PR page ` +
        "cap; open PRs past the first page are not considered for team-PR auto-merge",
    );
  }
}

/** Whether an open-PR list entry is a teammate's non-draft, same-repo PR. */
function isTeamCandidate(repo: string, item: PolledPrListItem): boolean {
  const headRepo = item.head?.repo?.full_name;
  if (item.draft === true || (headRepo && headRepo.toLowerCase() !== repo.toLowerCase())) {
    return false;
  }
  return isTeamAuthor(item.author_association);
}
