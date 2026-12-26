/**
 * One bounded live lookup of a repository on its code host. The only network
 * access of the advisor: the worker's daily pass calls it (`host-refresh.ts`)
 * and setup may, everything else reads the stored numbers.
 */

import { GitHubAppAuth } from "../code-host/github/app-auth";
import { githubTokenEnv, hasGitHubCredential } from "../code-host/github/auth";
import { readGitHubPullFacts } from "../code-host/github/pull-facts";
import { createGitHubRepoHistory } from "../code-host/github/repo-history";
import { GitHubReviewsClient } from "../code-host/github/reviews";
import { GitLabApi } from "../code-host/gitlab/api";
import { createGitLabRepoHistory } from "../code-host/gitlab/repo-history";
import type { CodeHostRepository } from "../code-host/provider";
import type { RepoHistory } from "../code-host/repo-history";
import { resolveGitLabCodeHostConfig } from "../code-host/shared";
import {
  CI_WINDOW_DAYS,
  MIN_PASSED_ON_RERUN,
  MIN_REVIEWS,
  REVIEW_WINDOW_DAYS,
} from "./host-activity";
import type { AgentPullNumbers } from "./agent-pulls";
import type { HostActivity } from "./host-activity";
import { hostRepository } from "./host-repository";
import type { Env } from "./host-repository";

const LOOKUP_TIMEOUT_MS = 30_000;
/**
 * A failed request is not repeated: waiting out a `Retry-After` would use up the
 * time limit and hide the rate limit. The next daily pass asks again.
 */
const NO_RETRY = { maxRetries: 0 };
const DAY_MS = 24 * 60 * 60_000;

export interface HostLookup {
  activity: HostActivity;
  /** The host refused a request because of its rate limit; the rest was not asked. */
  rateLimited: boolean;
}

/** What one repository is read with; `client` only on GitHub. */
interface OpenHistory {
  history: RepoHistory;
  client?: GitHubReviewsClient;
}

/** Null without credentials for the host. */
function openHistory(
  { provider, projectPath, instanceUrl }: CodeHostRepository,
  env: Env,
  signal: AbortSignal,
): OpenHistory | null {
  if (provider === "github") {
    if (hasGitHubCredential(env)) {
      const client = new GitHubReviewsClient({ env, authMode: "token-only", ...NO_RETRY });
      return { client, history: createGitHubRepoHistory(client, projectPath, signal) };
    }
    const appAuth = GitHubAppAuth.fromEnvironment(env, { ...NO_RETRY, quiet: true });
    if (!appAuth) return null;
    const client = new GitHubReviewsClient({ appAuth, authMode: "app-first", ...NO_RETRY });
    return { client, history: createGitHubRepoHistory(client, projectPath, signal) };
  }
  if (provider !== "gitlab") return null;
  const config = resolveGitLabCodeHostConfig(instanceUrl, env);
  if (!config.ok) return null;
  const api = new GitLabApi(config);
  const request: GitLabApi["request"] = (path, init) => api.request(path, init, NO_RETRY);
  return { history: createGitLabRepoHistory({ request }, projectPath, signal) };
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
  const childEnv = provider === "github" ? await githubTokenEnv(env, { quiet: true }) : env;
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

/** `work`, given up as soon as `signal` aborts: getting a token does not watch the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([work, aborted]);
}

/**
 * Look one repository up, within a time limit. Never rejects or prints: whatever
 * cannot be read is null in the result.
 *
 * @param env - Environment a run in the repository gets, with its credentials
 * @param options.signal - Gives up at once
 * @param options.agentPulls - DevIntern's own pull requests to look up, on GitHub
 */
export async function lookupHostActivity(
  remote: string,
  env: Env,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    now?: number;
    agentPulls?: AgentPullNumbers;
  } = {},
): Promise<HostLookup> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const now = options.now ?? Date.now();
  const daysAgo = (days: number) => new Date(now - days * DAY_MS);
  const activity: HostActivity = { ci: null, passedOnRerun: null, reviews: null, cliReady: null };
  const repository = hostRepository(remote, env);
  if (!repository) return { activity, rateLimited: false };

  let opened: OpenHistory | null = null;
  let rateLimited = false;
  const read = async <T>(work: () => Promise<T | null> | undefined): Promise<T | null> => {
    if (signal.aborted || rateLimited) return null;
    try {
      return await untilAborted(Promise.resolve(work() ?? null), signal);
    } catch (error) {
      rateLimited = opened?.history.isRateLimit(error) ?? false;
      return null;
    }
  };
  activity.cliReady = await read(() => isCliReady(repository, env, signal));
  try {
    opened = openHistory(repository, env, signal);
  } catch {
    // Unusable credentials or settings: `worker doctor` reports those.
  }
  activity.ci = await read(() => opened?.history.ciOnDefaultBranch(daysAgo(CI_WINDOW_DAYS)));
  activity.passedOnRerun = await read(() =>
    opened?.history.passedOnRerun?.(daysAgo(CI_WINDOW_DAYS), MIN_PASSED_ON_RERUN),
  );
  activity.reviews = await read(() =>
    opened?.history.reviewComments(daysAgo(REVIEW_WINDOW_DAYS), MIN_REVIEWS),
  );
  const { client } = opened ?? {};
  const { agentPulls } = options;
  const pulls = await read(
    () =>
      client &&
      agentPulls &&
      readGitHubPullFacts(client, repository.projectPath, agentPulls.numbers, signal),
  );
  if (pulls && agentPulls) {
    activity.pullRequests = { pulls, complete: agentPulls.complete };
  }
  return { activity, rateLimited };
}
