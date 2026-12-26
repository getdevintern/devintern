/**
 * One bounded live lookup of a repository on its code host. The only network
 * access of the advisor: the worker's daily pass calls it (`host-refresh.ts`)
 * and setup may, everything else reads the stored numbers.
 */

import { GitHubAppAuth } from "../code-host/github/app-auth";
import { githubTokenEnv, hasGitHubCredential } from "../code-host/github/auth";
import { createGitHubRepoHistory } from "../code-host/github/repo-history";
import { GitHubReviewsClient } from "../code-host/github/reviews";
import { GitLabApi } from "../code-host/gitlab/api";
import { createGitLabRepoHistory } from "../code-host/gitlab/repo-history";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/provider";
import type { CodeHostRepository } from "../code-host/provider";
import type { RepoHistory } from "../code-host/repo-history";
import { resolveGitLabCodeHostConfig } from "../code-host/shared";
import {
  CI_WINDOW_DAYS,
  MIN_PASSED_ON_RERUN,
  MIN_REVIEWS,
  REVIEW_WINDOW_DAYS,
} from "./host-activity";
import type { HostActivity } from "./host-activity";

type Env = Record<string, string | undefined>;

const LOOKUP_TIMEOUT_MS = 30_000;
const DAY_MS = 24 * 60 * 60_000;

export interface HostLookup {
  activity: HostActivity;
  /** The host refused a request because of its rate limit; the rest was not asked. */
  rateLimited: boolean;
}

/** The repository a remote names, or null for a host the worker does not know. */
export function hostRepository(remote: string, env: Env): CodeHostRepository | null {
  return parseGitRemoteUrl(remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
}

/** Null without credentials for the host. */
function openHistory(
  { provider, projectPath, instanceUrl }: CodeHostRepository,
  env: Env,
  signal: AbortSignal,
): RepoHistory | null {
  if (provider === "github") {
    if (hasGitHubCredential(env)) {
      const client = new GitHubReviewsClient({ env, authMode: "token-only" });
      return createGitHubRepoHistory(client, projectPath, signal);
    }
    const appAuth = GitHubAppAuth.fromEnvironment(env);
    if (!appAuth) return null;
    const client = new GitHubReviewsClient({ appAuth, authMode: "app-first" });
    return createGitHubRepoHistory(client, projectPath, signal);
  }
  if (provider !== "gitlab") return null;
  const config = resolveGitLabCodeHostConfig(instanceUrl, env);
  return config.ok ? createGitLabRepoHistory(new GitLabApi(config), projectPath, signal) : null;
}

/** `gh auth token` reads the local sign-in only; `glab` has no such command and asks its host. */
async function isCliReady(
  { provider, instanceUrl }: CodeHostRepository,
  env: Env,
  signal: AbortSignal,
): Promise<boolean | null> {
  if (provider === "bitbucket") return null;
  const cli = provider === "github" ? "gh" : "glab";
  const path = Bun.which(cli, { PATH: env.PATH ?? "" });
  if (!path) return false;
  // Runs get the stored GitHub connection as a token, which `gh` accepts.
  const childEnv = provider === "github" ? await githubTokenEnv(env) : env;
  if (signal.aborted) return null;
  const args = provider === "github" ? ["auth", "token"] : ["auth", "status"];
  const child = Bun.spawn([path, ...args, "--hostname", new URL(instanceUrl).host], {
    env: childEnv,
    stdin: "ignore",
    // `gh auth token` prints the token.
    stdout: "ignore",
    stderr: "ignore",
    signal,
  });
  child.unref();
  const code = await child.exited;
  return signal.aborted ? null : code === 0;
}

/** `work`, given up as soon as `signal` aborts: a retry pause does not watch the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([work, aborted]);
}

/**
 * Look one repository up, within a time limit. Never rejects: whatever cannot
 * be read is null in the result.
 *
 * @param env - Environment a run in the repository gets, with its credentials
 * @param options.signal - Gives up at once
 */
export async function lookupHostActivity(
  remote: string,
  env: Env,
  options: { signal?: AbortSignal; timeoutMs?: number; now?: number } = {},
): Promise<HostLookup> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const now = options.now ?? Date.now();
  const daysAgo = (days: number) => new Date(now - days * DAY_MS);
  const activity: HostActivity = { ci: null, passedOnRerun: null, reviews: null, cliReady: null };
  const repository = hostRepository(remote, env);
  if (!repository) return { activity, rateLimited: false };

  let history: RepoHistory | null = null;
  let rateLimited = false;
  const read = async <T>(work: () => Promise<T | null> | undefined): Promise<T | null> => {
    if (signal.aborted || rateLimited) return null;
    try {
      return await untilAborted(Promise.resolve(work() ?? null), signal);
    } catch (error) {
      rateLimited = history?.isRateLimit(error) ?? false;
      return null;
    }
  };
  activity.cliReady = await read(() => isCliReady(repository, env, signal));
  try {
    history = openHistory(repository, env, signal);
  } catch {
    // Unusable credentials or settings: `worker doctor` reports those.
  }
  activity.ci = await read(() => history?.ciOnDefaultBranch(daysAgo(CI_WINDOW_DAYS)));
  activity.passedOnRerun = await read(() =>
    history?.passedOnRerun?.(daysAgo(CI_WINDOW_DAYS), MIN_PASSED_ON_RERUN),
  );
  activity.reviews = await read(() =>
    history?.reviewComments(daysAgo(REVIEW_WINDOW_DAYS), MIN_REVIEWS),
  );
  return { activity, rateLimited };
}
