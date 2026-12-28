/**
 * Titles for the dashboard's agent PR list: what each PR is about, taken from
 * the task that produced it: the ticket title stored with its run, or one
 * derived from the task's description. Reads the run history only;
 * the code host is never asked.
 */

import { parseGitRemoteUrl } from "../code-host/provider";
import type { DescribedRun } from "../state/run-lookups";
import type { RunStore } from "../state/run-store";
import type { AgentPr } from "../state/worker-state";
import { CONFIDENTIAL_SUMMARY, isConfidentialTitle } from "../task/confidential";
import { loadWorkspaceConfig } from "../workspace/config";
import type { RepoConfig } from "../workspace/config";
import { remoteParseOptions, sameRemoteProject } from "../workspace/manual-run";
import { workspaceConfigPath } from "../workspace/paths";
import { deriveTaskTitle } from "./task-title";

/**
 * Section headings many descriptions open with. Older runs of tracker tickets
 * were stored without the ticket's title, so such a heading is all there is to
 * derive one from; it names no PR, so none is shown.
 */
const SECTION_HEADING =
  /^(?:summary|description|overview|background|context|problem(?: statement)?|issue|goals?|objective|motivation|task|user story|steps to reproduce|acceptance criteria)[\s:.]*$/i;

function runTitle(run: DescribedRun): string | undefined {
  if (run.title) return run.title;
  const title = deriveTaskTitle(run.description);
  // Runs older than the stored title kept a tagged one in their description.
  if (isConfidentialTitle(title)) return CONFIDENTIAL_SUMMARY;
  return title && !SECTION_HEADING.test(title) ? title : undefined;
}

/** The project part of a PR web URL: everything before its `/pull/<n>` or like suffix. */
function projectUrl(prUrl: string): string {
  return prUrl
    .replace(/\/(?:pull|pull-requests|-\/merge_requests)\/\d+(?:[/?#].*)?$/, "")
    .toLowerCase();
}

/** Whether a recorded repo (workspace name or project path) is the PR's project. */
type RepoMatcher = (repo: string, pr: AgentPr) => boolean;

/**
 * Match against the workspace's `[[repos]]`, read once and only when a run
 * recorded no PR URL to compare. A registered name is judged by its remote
 * alone; an unregistered one must equal the PR's project path.
 */
function workspaceRepoMatcher(workspaceDir: string): RepoMatcher {
  let repos: RepoConfig[] | undefined;
  const load = (): RepoConfig[] => {
    try {
      return loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).repos;
    } catch {
      // No usable config: only project paths can be matched.
      return [];
    }
  };
  return (name, pr) => {
    repos ??= load();
    const wanted = name.toLowerCase();
    const registered = repos.find((repo) => repo.name.toLowerCase() === wanted);
    if (!registered) return wanted === pr.projectPath.toLowerCase();
    if (!registered.remote) return false;
    const remote = parseGitRemoteUrl(
      registered.remote,
      remoteParseOptions(registered, workspaceDir),
    );
    return remote !== null && sameRemoteProject(remote, pr);
  };
}

/** Whether a run that only shares the PR's task key worked in the PR's repository. */
function inSameRepo(run: DescribedRun, pr: AgentPr, matchesRepo: RepoMatcher): boolean {
  if (run.prUrl) return projectUrl(run.prUrl) === projectUrl(pr.webUrl);
  return run.repo !== undefined && matchesRepo(run.repo, pr);
}

/**
 * Find a title for each PR, by PR web URL; PRs without a known one are left
 * out. Runs recorded on the PR's own URL win (the registered task's first),
 * then runs of its task key in the same repository. A PR with any confidential
 * run gets the neutral title, even if the ticket was only marked later.
 *
 * @param prs - Registry rows
 * @param runs - Run store to look the PRs up in (one query for all)
 * @param workspaceDir - Workspace whose config names the runs' repositories
 */
export function agentPrTitles(
  prs: readonly AgentPr[],
  runs: Pick<RunStore, "describedRuns">,
  workspaceDir: string,
): Map<string, string> {
  const described = runs.describedRuns({
    prUrls: prs.map((pr) => pr.webUrl),
    taskKeys: prs.flatMap((pr) => pr.taskKey ?? []),
  });
  const matchesRepo = workspaceRepoMatcher(workspaceDir);

  const titles = new Map<string, string>();
  for (const pr of prs) {
    const onPr = described.filter((run) => run.prUrl === pr.webUrl);
    const candidates = [
      ...onPr.filter((run) => run.taskKey === pr.taskKey),
      ...onPr.filter((run) => run.taskKey !== pr.taskKey),
      ...described.filter(
        (run) => pr.taskKey && run.taskKey === pr.taskKey && run.prUrl !== pr.webUrl,
      ),
    ];
    const known = candidates.flatMap((run) => {
      const title = runTitle(run);
      if (!title) return [];
      return run.prUrl === pr.webUrl || inSameRepo(run, pr, matchesRepo) ? [title] : [];
    });
    const title = known.includes(CONFIDENTIAL_SUMMARY) ? CONFIDENTIAL_SUMMARY : known[0];
    if (title) titles.set(pr.webUrl, title);
  }
  return titles;
}
