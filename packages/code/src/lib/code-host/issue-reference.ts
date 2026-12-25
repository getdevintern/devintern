/**
 * How a pull or merge request body names the GitHub or GitLab issue its task
 * came from. The host closes the issue on merge when the body says
 * `Closes #12` and the request targets the default branch.
 */

import type { Task } from "../../types/task-tracker";
import type { TaskTrackerClient, TrackerIssueReference } from "../trackers/client";
import { breakClosingKeywords, inertLine } from "../utils/inert-text";
import { normalizeCodeHostUrl } from "./provider";
import type { CodeHostRepository } from "./provider";

/** The source issue, as seen from the repository the pull request is opened in. */
export interface PullRequestIssue {
  number: number;
  /** Full project path, for a reference from another repository. */
  projectPath: string;
  sameRepository: boolean;
}

/** The issue `tracker` fetched `task` from; `undefined` when it is not a host issue. */
export function sourceIssue(
  tracker: TaskTrackerClient | undefined,
  task: Task,
): TrackerIssueReference | undefined {
  return tracker?.issueReference?.(task);
}

function sameInstance(left: string, right: string): boolean {
  try {
    return normalizeCodeHostUrl(left) === normalizeCodeHostUrl(right);
  } catch {
    return false;
  }
}

/**
 * Relate the source issue to the pull request's repository.
 *
 * @returns `undefined` when they live on different hosts: there `owner/repo#12`
 *   would name an unrelated project of the same name
 */
export function issueInPullRequest(
  issue: TrackerIssueReference | undefined,
  repository: Pick<CodeHostRepository, "provider" | "instanceUrl" | "projectPath">,
): PullRequestIssue | undefined {
  if (!issue || !Number.isInteger(issue.number) || issue.number <= 0) return undefined;
  if (issue.provider !== repository.provider) return undefined;
  if (!sameInstance(issue.instanceUrl, repository.instanceUrl)) return undefined;
  return {
    number: issue.number,
    projectPath: issue.projectPath,
    sameRepository: issue.projectPath.toLowerCase() === repository.projectPath.toLowerCase(),
  };
}

/** `Closes #12`, `Part of #12` for unfinished work, or `Task owner/repo#12` elsewhere. */
export function renderIssueReference(issue: PullRequestIssue, partial: boolean): string {
  if (!issue.sameRepository) return `Task ${issue.projectPath}#${issue.number}`;
  return `${partial ? "Part of" : "Closes"} #${issue.number}`;
}

/** The issue title, untrusted, as text that cannot close or notify anything. */
export function inertIssueTitle(title: string): string {
  return breakClosingKeywords(inertLine(title));
}

/** Whether an existing body already says the pull request is only part of the issue. */
export function saysPartOfIssue(body: string, issue: PullRequestIssue): boolean {
  return new RegExp(`^Part of #${issue.number}(?!\\w)`, "m").test(body);
}

/**
 * Drop reference lines an earlier build of this body wrote, so a rebuilt body
 * carries one. Lines with other text after the reference are the author's.
 */
export function stripIssueReferences(text: string, issue: PullRequestIssue, title: string): string {
  const own = new Set<string>();
  for (const partial of [true, false]) {
    const reference = renderIssueReference(issue, partial);
    own
      .add(reference)
      .add(`${reference}.`)
      .add(`${reference}: ${inertIssueTitle(title)}`);
  }
  own.add(`Task ${issue.number}: ${title}`.trim());
  return text
    .split("\n")
    .filter((line) => !own.has(line.trim()))
    .join("\n")
    .trim();
}
