/**
 * The tracker the setup pickers preselect (Enter). Kept in one place so a new
 * option (for example "try it on this repo first") only changes the fallback.
 */

import { parseGitRemoteUrl } from "../code-host/index";

/** What the default depends on. */
export interface DefaultTrackerInput {
  /** The checkout's `origin` URL, when it has one. */
  originRemote?: string | null;
  /** True when a GitHub token is available (`GITHUB_TOKEN` or a signed-in `gh`). */
  hasGitHubToken: boolean;
  /** True when `GITLAB_TOKEN` is set. */
  hasGitLabToken: boolean;
  /** Self-managed GitLab root (`GITLAB_CODE_HOST_URL` / `GITLAB_BASE_URL`), when configured. */
  gitlabBaseUrl?: string;
  /** The picker offers "Try it on this repo first"; it replaces the fallback. */
  tryAvailable?: boolean;
}

/** Tracker id used when nothing about the checkout suggests another. */
export const FALLBACK_TRACKER = "markdown";

/**
 * GitHub Issues for a GitHub origin with a token, GitLab for a GitLab origin
 * with a token, otherwise "try" when the picker offers it, else {@link FALLBACK_TRACKER}.
 */
export function defaultTrackerChoice(input: DefaultTrackerInput): string {
  const remote = input.originRemote?.trim()
    ? parseGitRemoteUrl(input.originRemote.trim(), {
        gitlabBaseUrl: input.gitlabBaseUrl || undefined,
      })
    : null;
  if (remote?.provider === "github" && input.hasGitHubToken) return "github";
  if (remote?.provider === "gitlab" && input.hasGitLabToken) return "gitlab";
  return input.tryAvailable ? "try" : FALLBACK_TRACKER;
}
