/**
 * The GitHub Issues questions that follow the credential. `origin` answers the
 * repository question when its issues can be read, and status labels are not
 * part of basic setup, so most setups are asked neither.
 */

import {
  GitHubClient,
  PROBE_TIMEOUT_MS,
  describeGitHubTokenProblem,
  promptSteps,
} from "@devintern/task-trackers";
import type { LogFn, PromptFn } from "@devintern/task-trackers";

import { githubClientToken, resolveGitHubAuthForApi } from "../code-host/github/auth";
import { resolveWorkspaceDir } from "../workspace/paths";
import type { EnvPromptStep } from "./scaffold";

const STATUS_LABELS_KEY = "GITHUB_STATUS_LABELS";

/**
 * Whether a repository can be the source of GitHub issues. `unknown` covers a
 * rejected token and network problems, which the connection check reports.
 */
export type GitHubIssuesStatus = "readable" | "disabled" | "no-access" | "unknown";

/** Looks a repository up with the entered token, or the stored GitHub sign-in without one. */
export type GitHubIssuesCheck = (slug: string, token?: string) => Promise<GitHubIssuesStatus>;

/** How the wizard settles the questions after the GitHub credential. */
export interface GitHubStepOptions {
  /** `owner/repo` of the checkout's GitHub `origin`; without it the repository is asked. */
  originSlug?: string;
  /** Checks that `origin` has readable issues; without it `origin` is trusted. */
  checkIssues?: GitHubIssuesCheck;
  /** Ask every question (`worker init --customize`). */
  customize?: boolean;
}

/** The production {@link GitHubIssuesCheck}: one `GET /repos/{owner}/{repo}`. */
export async function checkGitHubIssues(slug: string, token?: string): Promise<GitHubIssuesStatus> {
  const [owner = "", repo = ""] = slug.split("/");
  try {
    const auth = token
      ? null
      : resolveGitHubAuthForApi({ ...process.env, DEVINTERN_WORKSPACE_DIR: resolveWorkspaceDir() });
    const clientToken = token ?? (auth ? githubClientToken(auth) : undefined);
    if (!clientToken) return "unknown";
    const enabled = await new GitHubClient({
      token: clientToken,
      owner,
      repo,
      requestTimeoutMs: PROBE_TIMEOUT_MS,
    }).hasIssuesEnabled();
    if (enabled === undefined) return "unknown";
    return enabled ? "readable" : "disabled";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return describeGitHubTokenProblem(message, slug)?.kind === "no-access"
      ? "no-access"
      : "unknown";
  }
}

/**
 * Leave the status labels out of a tracker's steps, unless they are already
 * configured (so an update can change them) or every question is wanted.
 */
export function withoutGitHubStatusLabels(
  steps: EnvPromptStep[],
  options: { existing?: Record<string, string>; customize?: boolean } = {},
): EnvPromptStep[] {
  if (options.customize || options.existing?.[STATUS_LABELS_KEY]) return steps;
  return steps.filter((step) => step.key !== STATUS_LABELS_KEY);
}

/** Use `origin` as the issues repository when nothing speaks against it. */
async function acceptOrigin(
  values: Record<string, string>,
  log: LogFn,
  options: GitHubStepOptions,
): Promise<boolean> {
  const { originSlug, checkIssues, customize } = options;
  if (!originSlug || customize) return false;
  // Another repository exported or saved earlier is a deliberate choice: ask.
  const configured = process.env.GITHUB_REPO?.trim();
  if (configured && configured.toLowerCase() !== originSlug.toLowerCase()) return false;
  const status = (await checkIssues?.(originSlug, values.GITHUB_TOKEN)) ?? "readable";
  if (status === "disabled") {
    log(`   Issues are disabled on ${originSlug} (origin). Which repository has your issues?`);
    return false;
  }
  if (status === "no-access") {
    log(`   No access to ${originSlug} (origin). Which repository has your issues?`);
    return false;
  }
  values.GITHUB_REPO = originSlug;
  log(`   Repository: ${originSlug} (from origin)`);
  return true;
}

/**
 * Ask a first GitHub Issues setup: the token (when it is among `steps`), then
 * the repository unless `origin` is used, then the status labels when they are
 * among `steps`.
 */
export async function promptGitHubSteps(
  steps: EnvPromptStep[],
  io: { prompt: PromptFn; promptSecret: PromptFn; log: LogFn },
  values: Record<string, string>,
  options: GitHubStepOptions,
): Promise<void> {
  const ask = (some: EnvPromptStep[]) =>
    promptSteps(some, io.prompt, io.log, values, io.promptSecret);
  await ask(steps.filter((step) => step.key === "GITHUB_TOKEN"));
  const originUsed = await acceptOrigin(values, io.log, options);
  await ask(
    steps.filter(
      (step) => step.key !== "GITHUB_TOKEN" && !(originUsed && step.key === "GITHUB_REPO"),
    ),
  );
  if (!steps.some((step) => step.key === STATUS_LABELS_KEY)) {
    // Two settings: the names to apply, and the labels each transition removes.
    io.log("   Status labels are optional: set their names under [trackers] in workspace.toml,");
    io.log("   and list them all in GITHUB_STATUS_LABELS in the env file so old ones are removed.");
  }
}
