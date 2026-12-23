/**
 * What `worker doctor` says about the GitHub credential the worker uses: a
 * personal access token (`pat`), a "Sign in with GitHub" connection (`oauth`,
 * with the login and whether it needs re-authorization), or nothing yet.
 */

import {
  GitHubReauthRequiredError,
  getGitHubIdentity,
  loadGitHubOAuthCredential,
  resolveGitHubAuth,
} from "@devintern/task-trackers";
import type { GitHubCredentialScope } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { CREATE_PR_PATTERN } from "../automation/config";
import { hasGitHubAppCredentials } from "../code-host/github/app-setup";
import { hasGitHubPrCredential, resolveGitHubAuthForApi } from "../code-host/github/auth";
import { isAuthUnreachable } from "../relay/oauth-relay-common";
import { githubOAuthSupport } from "../relay/github-oauth";
import { loadRelayState, resolveRelayUrl } from "../relay/state";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { gitHubSlugFromRemote, parseEnvFile, teamTrackerEnv } from "../workspace/env";
import { fleetTaskArgs } from "../workspace/fleet-executor";
import {
  gitHubRepoRunEnvs,
  gitHubRepoRunEnvsFor,
  hasPullRequestAutomation,
} from "../workspace/github-run-envs";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { isAutomationsOnly } from "../workspace/worker-mode";
import { polledSources } from "./polled-sources";
import type { PolledSource } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";

type Env = Record<string, string | undefined>;

const ROW = { id: "github-credential", label: "GitHub credential" } as const;

/** ` --team …` / ` --workspace …` for a command about one stored connection. */
export function commandFlags(workspaceDir: string, team: string | undefined): string {
  return `${team ? ` --team ${team}` : ""}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
}

/**
 * The `github_authorize` step: sign in with GitHub, for the first time or again.
 *
 * @param flags - ` --team …` / ` --workspace …` for the command
 */
export function githubAuthorizeStep(flags = "", again = false) {
  return {
    id: "github_authorize",
    message:
      (again ? "Sign in with GitHub again" : "Sign in with GitHub (needs the DevIntern sign-in)") +
      "; pull requests, comments and commits will appear as the GitHub account that approves. " +
      "The command prints a url to approve and the command to finish" +
      (again ? "" : ". Or set GITHUB_TOKEN instead"),
    command: `devintern worker connect github --no-wait --json${flags}`,
  };
}

/** The failed row for a connection GitHub no longer accepts. */
function needsReauthRow(
  detail: string,
  workspaceDir: string,
  team: string | undefined,
): Omit<ReadinessCheck, "id" | "label"> {
  return {
    status: "fail",
    detail,
    hint: `Run \`devintern worker connect github${commandFlags(workspaceDir, team)}\` to sign in again`,
    nextStep: githubAuthorizeStep(commandFlags(workspaceDir, team), true),
  };
}

/** What deciding whether "Sign in with GitHub" is on offer needs. */
export interface GitHubSignInContext {
  /** Whether the relay offers "Sign in with GitHub"; defaults to asking it. */
  githubOAuthSupport?: (relayUrl: string) => Promise<"yes" | "no" | "unknown">;
  offline: boolean;
  noRelay?: boolean;
  processEnv: Env;
  workspaceDir: string;
}

/** What the relay question needs from the doctor run. */
interface RelayQuestion extends GitHubSignInContext {
  /** A GitHub Issues source already reports the missing sign-in. */
  trackerWaits?: boolean;
  /** A GitHub HTTPS remote could not be checked until someone signs in. */
  repoWaits?: boolean;
}

/** Whether "Sign in with GitHub" is an option here. `--offline` cannot ask the relay. */
export async function signInAvailable(ctx: GitHubSignInContext): Promise<boolean> {
  if (ctx.noRelay || ctx.offline) return false;
  const relayUrl = resolveRelayUrl({
    WORKER_RELAY_URL:
      ctx.processEnv.WORKER_RELAY_URL ||
      parseEnvFile(workspaceEnvPath(ctx.workspaceDir)).WORKER_RELAY_URL,
  });
  return (await (ctx.githubOAuthSupport ?? githubOAuthSupport)(relayUrl)) === "yes";
}

/**
 * The Repository access row for a reachable GitHub remote with no PR
 * credential: branches push, pull requests cannot be opened. Offers the
 * GitHub connect step when the relay supports sign-in; otherwise the caller
 * maps it to `fix-credentials`.
 */
export async function missingGitHubPrCredentialCheck(
  name: string,
  leading: string,
  ctx: GitHubSignInContext,
): Promise<ReadinessCheck> {
  const canSignIn = await signInAvailable(ctx);
  const flags = commandFlags(ctx.workspaceDir, undefined);
  const envPath = workspaceEnvPath(ctx.workspaceDir);
  const consequence =
    "branches push, pull requests cannot be opened (no GITHUB_TOKEN, GitHub sign-in, or GitHub App)";
  return {
    id: "repo",
    label: "Repository access",
    status: "action",
    detail: `${name}: ${leading ? `${leading}; ` : ""}${consequence}`,
    hint: canSignIn
      ? `Run \`devintern worker connect github${flags}\` to sign in with GitHub, or set GITHUB_TOKEN in ${envPath}`
      : `Set GITHUB_TOKEN in ${envPath} or configure a GitHub App (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY_PATH), then run \`devintern worker doctor\``,
    ...(canSignIn ? { nextStep: githubAuthorizeStep(flags) } : {}),
  };
}

/** How git reports an HTTPS remote that wants credentials it was not given. */
const GIT_NEEDS_CREDENTIALS =
  /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Repository not found|returned error: 40[134]/i;

/**
 * The "Repository access" row of a GitHub HTTPS remote that git was refused
 * only because GitHub is not connected yet: access cannot be checked before
 * the sign-in, so it warns, and the credential row asks for the sign-in.
 *
 * @returns Null when the failure stands
 */
export async function repoAccessAwaitingSignIn(
  remote: string,
  name: string,
  env: Env,
  reason: string,
  ctx: RelayQuestion,
): Promise<ReadinessCheck | null> {
  if (!/^https:/i.test(remote) || !gitHubSlugFromRemote(remote)) return null;
  if (!GIT_NEEDS_CREDENTIALS.test(reason)) return null;
  if (resolveGitHubAuth(env) || env.GITHUB_APP_ID) return null;
  if (!(await signInAvailable(ctx))) return null;
  return {
    id: "repo",
    label: "Repository access",
    status: "warn",
    detail: `${name}: not checked yet (GitHub is not connected)`,
    hint:
      "Sign in with GitHub, then rerun `devintern worker doctor` to check repository access. " +
      "GitHub answers the same way for a repository that does not exist, so also check that the remote URL is right",
  };
}

/**
 * Environments that decide a GitHub credential: the runs of each GitHub
 * repository (with the env of every team that can route to it) and each Issues
 * team, or the `[defaults]` Issues source (which does not read `[repos.env]`)
 * when there are no teams.
 */
function githubEnvs(
  config: WorkspaceConfig,
  workspaceDir: string,
  processEnv: Env,
): (Env & { DEVINTERN_WORKSPACE_REPO?: string })[] {
  const envs: (Env & { DEVINTERN_WORKSPACE_REPO?: string })[] = gitHubRepoRunEnvs(
    config,
    workspaceDir,
    processEnv,
  );
  for (const team of config.teams) {
    if (team.tracker !== "github") continue;
    envs.push({ ...processEnv, ...teamTrackerEnv(team, workspaceDir) });
  }
  if (config.teams.length === 0) {
    const issues = polledSources(config, workspaceDir, processEnv).filter(
      (source) => source.tracker === "github",
    );
    envs.push(...issues.map((source) => source.env));
  }
  return envs;
}

/** Whether every run the worker starts for `repo` resolves a GitHub PR credential. */
export function repoHasGitHubPrCredential(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): boolean {
  const envs = gitHubRepoRunEnvsFor(config, repo, workspaceDir, processEnv);
  return envs.length > 0 && envs.every((env) => hasGitHubPrCredential(env));
}

/**
 * Whether the worker's runs in `repo` open pull requests: the task args in
 * effect (the built-in `--create-pr` default included, PR flags dropped in
 * automations-only mode), or an automation with `open_pr`.
 */
function repoOpensPullRequests(config: WorkspaceConfig, repo: RepoConfig): boolean {
  return (
    fleetTaskArgs(config).some((arg) => CREATE_PR_PATTERN.test(arg)) ||
    hasPullRequestAutomation(config, repo)
  );
}

/**
 * Whether `repo` is a GitHub remote where the worker opens pull requests but a
 * run lacks a GitHub PR credential. A worker that never opens them needs none.
 */
export function repoMissingPrCredential(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  processEnv: Env,
): boolean {
  return (
    Boolean(gitHubSlugFromRemote(repo.remote)) &&
    repoOpensPullRequests(config, repo) &&
    !repoHasGitHubPrCredential(config, repo, workspaceDir, processEnv)
  );
}

async function oauthRow(
  scope: GitHubCredentialScope,
  env: Env,
  ctx: RelayQuestion,
): Promise<ReadinessCheck> {
  const who = scope.team ? ` (team ${scope.team})` : "";
  let refreshError: string | undefined;
  let unreachable = false;
  if (!ctx.offline) {
    // May refresh the token, which is also what finds a revoked authorization.
    const auth = resolveGitHubAuthForApi(env);
    if (auth?.kind === "oauth") {
      try {
        await auth.getToken();
        await getGitHubIdentity(scope);
      } catch (error) {
        if (!(error instanceof GitHubReauthRequiredError)) {
          refreshError = error instanceof Error ? error.message : String(error);
          unreachable = isAuthUnreachable(error);
        }
      }
    }
  }
  const credential = loadGitHubOAuthCredential(scope);
  const login = credential?.login ? `login ${credential.login}` : "username not available yet";
  if (!credential || credential.needsReauth) {
    return {
      ...ROW,
      ...needsReauthRow(`oauth${who}, ${login}, needsReauth`, ctx.workspaceDir, scope.team),
    };
  }
  if (refreshError) {
    return {
      ...ROW,
      status: "warn",
      detail: `oauth${who}, ${login}: ${refreshError}`,
      hint: unreachable
        ? "Check this machine's network connection, then run `devintern worker doctor` again"
        : "Check that the DevIntern relay and GitHub are reachable (`devintern worker login` if signed out), then run `devintern worker doctor` again",
    };
  }
  return { ...ROW, status: "ok", detail: `oauth${who}, ${login}` };
}

/**
 * Whether the worker is configured to open pull requests in one of `repos`:
 * `--create-pr` in `[defaults].worker_task_args`, or an automation with
 * `open_pr`. The built-in default task args do not count here; the repository
 * row ({@link repoMissingPrCredential}) asks for the credential then.
 */
function opensPullRequests(
  config: WorkspaceConfig,
  repos: ReadonlySet<string | undefined>,
): boolean {
  const createPr =
    Boolean(config.defaults.workerTaskArgs?.trim()) &&
    fleetTaskArgs(config).some((arg) => CREATE_PR_PATTERN.test(arg)) &&
    config.repos.some((repo) => !repo.manualOnly && repos.has(repo.name));
  return (
    createPr ||
    config.automations.some(
      (automation) =>
        automation.enabled && automation.openPr && (!automation.repo || repos.has(automation.repo)),
    )
  );
}

/**
 * The `action` row for GitHub repositories whose runs have no credential while
 * setup must not finish without one: the workspace opens pull requests there,
 * or setup left a `gh` token unsaved for "Sign in with GitHub".
 *
 * @param ctx.signIn - Signing in is possible now; otherwise the fix is a token
 * @param ctx.rerun - The setup command to run again with a token
 */
export function uncredentialedGitHubCheck(
  config: WorkspaceConfig,
  ctx: { workspaceDir: string; processEnv: Env; signIn: boolean; rerun: string },
): ReadinessCheck | null {
  const unconnected = new Set(
    gitHubRepoRunEnvs(config, ctx.workspaceDir, ctx.processEnv)
      .filter((env) => !hasGitHubPrCredential(env))
      .map((env) => env.DEVINTERN_WORKSPACE_REPO),
  );
  if (unconnected.size === 0) return null;
  if (!ctx.signIn && !opensPullRequests(config, unconnected)) return null;
  const flags = commandFlags(ctx.workspaceDir, undefined);
  const envPath = workspaceEnvPath(ctx.workspaceDir);
  return {
    ...ROW,
    status: "action",
    detail: "GitHub is not connected yet",
    hint: ctx.signIn
      ? `Run \`devintern worker connect github${flags}\` to sign in with GitHub, or set GITHUB_TOKEN in ${envPath}`
      : `Set GITHUB_TOKEN in ${envPath} (or pass it with --env-file) so the worker can open pull requests`,
    nextStep: ctx.signIn
      ? githubAuthorizeStep(flags)
      : {
          id: "fix-credentials",
          message:
            "The worker is configured to open pull requests but has no GitHub credential. " +
            "Set GITHUB_TOKEN and re-run setup",
          command: ctx.rerun,
        },
  };
}

/**
 * The row for GitHub repositories with no credential. A token is optional for
 * a worker that takes its tasks elsewhere, so this only blocks when a remote
 * waits for the sign-in or the worker is configured to open pull requests;
 * otherwise it warns, and polling-only workspaces get no row at all.
 *
 * @param repos - Names of the GitHub repositories without a credential
 */
function unconnectedRow(
  config: WorkspaceConfig,
  ctx: RelayQuestion,
  repos: ReadonlySet<string | undefined>,
): ReadinessCheck | null {
  const required = ctx.repoWaits || opensPullRequests(config, repos);
  if (!required) {
    if (isAutomationsOnly(config) || !loadRelayState(ctx.workspaceDir)?.relayToken) return null;
  }
  const flags = commandFlags(ctx.workspaceDir, undefined);
  return {
    ...ROW,
    status: required ? "action" : "warn",
    detail: required
      ? "GitHub is not connected yet"
      : "GitHub is not connected (needed only to open pull requests)",
    hint: `Run \`devintern worker connect github${flags}\` to sign in with GitHub, or set GITHUB_TOKEN in ${workspaceEnvPath(ctx.workspaceDir)}`,
    nextStep: githubAuthorizeStep(flags),
  };
}

/**
 * The "GitHub credential" rows: one per credential the workspace's GitHub
 * repositories and Issues teams use. None when nothing is configured and
 * signing in is not an option (the repository checks cover that).
 */
export async function githubCredentialChecks(
  config: WorkspaceConfig,
  ctx: RelayQuestion,
): Promise<ReadinessCheck[]> {
  const envs = githubEnvs(config, ctx.workspaceDir, ctx.processEnv);
  const checks: ReadinessCheck[] = [];
  const scopes = new Map<string, { scope: GitHubCredentialScope; env: Env }>();
  let pat = false;
  const unconnected = new Set<string | undefined>();
  for (const env of envs) {
    const auth = resolveGitHubAuth(env);
    if (auth?.kind === "oauth") scopes.set(auth.scope.team ?? "", { scope: auth.scope, env });
    else if (auth) pat = true;
    else if (!hasGitHubAppCredentials(env)) unconnected.add(env.DEVINTERN_WORKSPACE_REPO);
  }
  if (pat) checks.push({ ...ROW, status: "ok", detail: "pat (GITHUB_TOKEN)" });
  for (const { scope, env } of scopes.values()) checks.push(await oauthRow(scope, env, ctx));
  if (unconnected.size > 0 && !ctx.trackerWaits) {
    // Decide from local state first, so a row that is skipped never asks the relay.
    const row = unconnectedRow(config, ctx, unconnected);
    if (row && (await signInAvailable(ctx))) checks.push(row);
  }
  return checks;
}

/**
 * The "Tracker credentials" row of a GitHub Issues source whose credential is
 * a revoked sign-in, or that has none yet while signing in is possible.
 *
 * @returns Null when the usual token checks apply
 */
export async function githubTrackerCredentialRow(
  source: PolledSource,
  ctx: RelayQuestion,
  missing: readonly string[],
): Promise<{ check: ReadinessCheck; outcome: "unconnected" | "rejected" } | null> {
  if (source.tracker !== "github") return null;
  const row = { id: "credentials", label: "Tracker credentials" } as const;
  const auth = resolveGitHubAuth(source.env);
  if (auth?.kind === "oauth" && auth.credential.needsReauth) {
    return {
      outcome: "rejected",
      check: {
        ...row,
        ...needsReauthRow(
          `${source.name}: GitHub sign-in expired or was revoked`,
          ctx.workspaceDir,
          auth.scope.team,
        ),
      },
    };
  }
  // Only a missing token waits for a person; a missing GITHUB_REPO is a mistake.
  if (missing.length !== 1 || missing[0] !== "GITHUB_TOKEN") return null;
  if (!(await signInAvailable(ctx))) return null;
  const flags = commandFlags(ctx.workspaceDir, source.team?.name);
  return {
    outcome: "unconnected",
    check: {
      ...row,
      status: "action",
      detail: `${source.name}: GitHub is not connected yet`,
      hint: `Run \`devintern worker connect github${flags}\` to sign in with GitHub, or set GITHUB_TOKEN in ${source.credentialLocation}`,
      nextStep: githubAuthorizeStep(flags),
    },
  };
}
