/**
 * Flags-mode input of the `worker init` steps: the tracker, workspace, and
 * query steps validate every input without touching the filesystem. The save
 * step applies the plan (`worker-init-noninteractive-apply.ts`).
 */

import { existsSync, readFileSync, statSync } from "fs";

import {
  PROBE_TIMEOUT_MS,
  defaultProbe,
  resolveGitHubAuth,
  resolveLinearAuth,
  withTimeout,
} from "@devintern/task-trackers";

import { DEVINTERN_LABEL, isDefaultTaskQuery, newWorkspaceQuery } from "../trackers/capabilities";
import { githubOAuthSupport } from "../relay/github-oauth";
import { linearOAuthAvailability } from "../relay/linear-oauth-availability";
import { resolveRelayUrl } from "../relay/state";
import { trackerRequiredEnv } from "../trackers/manager";
import { Utils } from "../utils";
import { detectCheckoutBranches } from "../workspace/checkout-branches";
import { gitHubSlugFromRemote, parseWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import {
  buildRepoCredentialEnv,
  parseEnvFile,
  parseEnvFileContent,
  teamTrackerEnv,
} from "../workspace/env";
import { findWorkspaceRepoForCheckout } from "../workspace/manual-run";
import { readRepoEnv, repoDefaultProjectKey, splitRepoEnv } from "../workspace/init";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { isGitHubAuthRejection, readGitHubCliToken } from "./github-cli-token";
import type { GitHubCliToken, GitHubTokenSource } from "./github-cli-token";
import { JIRA_TOKEN_VARIABLES, jiraTokenRequired } from "./worker-init-noninteractive-jira";
import { resolveMarkdownTasksDir } from "./markdown-tasks-dir";
import { TRACKER_SETUP } from "./scaffold";
import { errorMessage } from "./worker-init-fs";
import type {
  Env,
  InitErrorCode,
  NonInteractiveInitArgs,
} from "./worker-init-noninteractive-types";

/** Read the `--env-file`, refusing files readable by group or others. */
export function readEnvFile(
  path: string,
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (error) {
    return { ok: false, error: `Cannot read --env-file ${path}: ${errorMessage(error)}` };
  }
  if ((mode & 0o077) !== 0) {
    return {
      ok: false,
      error:
        `Refusing to read --env-file ${path}: mode ${(mode & 0o777).toString(8).padStart(4, "0")} ` +
        `lets group or others read it. Fix: chmod 600 ${path}`,
    };
  }
  try {
    return { ok: true, values: parseEnvFileContent(readFileSync(path, "utf8")) };
  } catch (error) {
    return { ok: false, error: `Cannot read --env-file ${path}: ${errorMessage(error)}` };
  }
}

/**
 * Resolve the current checkout's `origin` for `--repo-from-cwd`. Any remote is
 * accepted (as in `worker add-repo`); `slug` is set only for GitHub remotes and
 * is used solely to default `GITHUB_REPO` for the github tracker.
 */
async function detectCwdRepo(cwd: string): Promise<
  | {
      ok: true;
      root: string;
      remote: string;
      slug: string | null;
      /** Branch the checkout is on (`undefined` when detached). */
      branch?: string;
      /** `origin/HEAD`'s branch, else the checked-out branch. */
      defaultBranch?: string;
    }
  | { ok: false; error: string }
> {
  const top = await Utils.executeGitCommand(["rev-parse", "--show-toplevel"], { cwd });
  if (!top.success || !top.output.trim()) {
    return { ok: false, error: `--repo-from-cwd: ${cwd} is not inside a git repository.` };
  }
  const root = top.output.trim();
  const remoteResult = await Utils.executeGitCommand(["remote", "get-url", "origin"], {
    cwd: root,
  });
  const remote = remoteResult.success ? remoteResult.output.trim() : "";
  if (!remote) {
    return {
      ok: false,
      error: `--repo-from-cwd: ${root} has no origin remote. Add one with \`git remote add origin <url>\`.`,
    };
  }
  const { branch, defaultBranch } = await detectCheckoutBranches(root);
  return {
    ok: true,
    root,
    remote,
    slug: gitHubSlugFromRemote(remote),
    branch,
    defaultBranch,
  };
}

/** Validated inputs and the writes they imply. */
export interface Plan {
  tracker: string;
  taskQuery: string;
  /** Flags named on the command line (only these are updated in an existing workspace). */
  setTracker: boolean;
  setTaskQuery: boolean;
  /** No `--task-query` and none saved for this tracker: `taskQuery` is its default. */
  taskQueryDefaulted: boolean;
  /** Says that the query saved for another tracker is replaced by this tracker's default. */
  replacedQueryWarning?: string;
  /**
   * `slug` is the GitHub `owner/name`, or null for a non-GitHub remote.
   * `conflicts`/`projectKey` come from the checkout's `.devintern-code/.env`,
   * exactly as `worker add-repo` uses them.
   */
  repo?: {
    remote: string;
    slug: string | null;
    root: string;
    conflicts: Record<string, string>;
    projectKey?: string;
    branch?: string;
    defaultBranch?: string;
  };
  /** Composed credentials: workspace `.env` < process env < `--env-file`. */
  credentialEnv: Env;
  /** Keys to save to the workspace `.env`. */
  envUpdates: Record<string, string>;
  /** Where this run's `GITHUB_TOKEN` came from (absent when none was used). */
  tokenSource?: GitHubTokenSource;
  /** The GitHub CLI token probe failed, so this run will not save that token. */
  githubTokenProbeFailed?: boolean;
  /** The failure was GitHub rejecting the token (401/403/404), not a transport error. */
  githubTokenAuthRejected?: boolean;
  /** Why the probe failed, for the warning and failed-check message. */
  githubTokenFailure?: string;
  /** A `gh` token was left unsaved because "Sign in with GitHub" is available. */
  githubSignInPreferred?: boolean;
  /** One-line notes for the text output (for example a path made absolute). */
  notes: string[];
  /** Snapshot of workspace.toml when validated (null when absent). */
  configSnapshot: string | null;
  /** Absolute `--env-file` path, when one was given. */
  envFilePath?: string;
  /** Write the recommended worker settings explicitly (the settings step decides). */
  writeRecommendedPolicy: boolean;
}

/** A planning failure: one message and its stable code. */
export interface PlanFailure {
  ok: false;
  error: string;
  code: InitErrorCode;
  tracker?: string;
  missing?: string[];
}

/** Snapshot and parse an existing workspace.toml. */
function readExistingWorkspace(workspaceDir: string):
  | {
      ok: true;
      configSnapshot: string | null;
      existing?: WorkspaceConfig;
    }
  | PlanFailure {
  const configPath = workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) return { ok: true, configSnapshot: null };
  let configSnapshot: string;
  try {
    configSnapshot = readFileSync(configPath, "utf8");
  } catch (error) {
    return {
      ok: false,
      code: "workspace_invalid",
      error: `Cannot read ${configPath}: ${errorMessage(error)}`,
    };
  }
  try {
    return { ok: true, configSnapshot, existing: parseWorkspaceConfig(configSnapshot, configPath) };
  } catch (error) {
    return {
      ok: false,
      code: "workspace_invalid",
      error: `Cannot update ${configPath}: ${errorMessage(error)}`,
    };
  }
}

/**
 * Without Linear sign-in (`--no-relay`, or a relay that lacks it) Linear cannot
 * be connected after setup, so the API key is required unless every source
 * already has a credential.
 */
async function linearKeyRequired(
  tracker: string | undefined,
  args: { noRelay?: boolean },
  credentialEnv: Env,
  existing: WorkspaceConfig | undefined,
  workspaceDir: string,
): Promise<boolean> {
  if (tracker !== "linear" || credentialEnv.LINEAR_API_KEY) return false;
  const teams = existing?.teams.filter((team) => team.tracker === "linear") ?? [];
  const sources =
    teams.length > 0
      ? teams.map((team) => teamTrackerEnv(team, workspaceDir))
      : [
          {
            ...credentialEnv,
            DEVINTERN_WORKSPACE_DIR: workspaceDir,
            DEVINTERN_WORKSPACE_TEAM: undefined,
          },
        ];
  if (sources.every((env) => resolveLinearAuth(env))) return false;
  const relayUrl = resolveRelayUrl(credentialEnv);
  return !(await linearOAuthAvailability(relayUrl, { noRelay: args.noRelay }));
}

/**
 * GitHub Issues without a token needs `GITHUB_TOKEN` up front only when
 * signing in with GitHub is not an option (`--no-relay`, a relay without it)
 * and no sign-in is stored; otherwise the checks ask for the sign-in.
 */
async function githubTokenRequired(
  tracker: string | undefined,
  args: { noRelay?: boolean },
  credentialEnv: Env,
  workspaceDir: string,
  support: PlanQueryDeps["githubOAuthSupport"],
): Promise<boolean> {
  if (tracker !== "github" || credentialEnv.GITHUB_TOKEN) return false;
  if (hasStoredGitHubSignIn(credentialEnv, workspaceDir)) return false;
  return !(await githubSignInAvailable(args, credentialEnv, support));
}

/** Whether "Sign in with GitHub" is an option for this run. */
async function githubSignInAvailable(
  args: { noRelay?: boolean },
  credentialEnv: Env,
  support: PlanQueryDeps["githubOAuthSupport"],
): Promise<boolean> {
  if (args.noRelay) return false;
  const ask = support ?? ((url: string) => githubOAuthSupport(url));
  return (await ask(resolveRelayUrl(credentialEnv))) === "yes";
}

function hasStoredGitHubSignIn(credentialEnv: Env, workspaceDir: string): boolean {
  const env = { ...credentialEnv, DEVINTERN_WORKSPACE_DIR: workspaceDir };
  return resolveGitHubAuth(env)?.kind === "oauth";
}

/** Every missing flag and tracker variable, in one list. */
function missingInputs(
  tracker: string | undefined,
  taskQuery: string | undefined,
  credentialEnv: Env,
  required: { linearKey: boolean; jiraToken: boolean; githubToken: boolean },
): string[] {
  const missing: string[] = [];
  if (!tracker) missing.push("--tracker");
  if (!taskQuery) missing.push("--task-query");
  if (tracker) {
    for (const key of trackerRequiredEnv(tracker)) {
      if (credentialEnv[key]) continue;
      // Linear, Jira Cloud and GitHub can be connected with OAuth after setup:
      // the checks ask for that.
      if (key === "LINEAR_API_KEY" && !required.linearKey) continue;
      if (key === "GITHUB_TOKEN" && tracker === "github" && !required.githubToken) continue;
      const jiraKey = (JIRA_TOKEN_VARIABLES as readonly string[]).includes(key);
      if (tracker === "jira" && jiraKey && !required.jiraToken) continue;
      missing.push(key);
    }
  }
  return missing;
}

/**
 * Why a query cannot be meant for this tracker, or `undefined`. GitHub search
 * has no `field = value` comparisons and no `ORDER BY`, so a JQL-style query
 * would silently become a free-text search that matches nothing.
 */
export function wrongQueryLanguage(tracker: string, query: string): string | undefined {
  if (tracker !== "github") return undefined;
  const comparison = /(?:^|[\s(])[A-Za-z_][\w."]*\s*(?:!=|=|~|\bin\s*\()/i;
  if (!comparison.test(query) && !/\border\s+by\b/i.test(query)) return undefined;
  return (
    `--task-query "${query}" looks like Jira JQL, but the github tracker uses GitHub issue ` +
    "search qualifiers, for example `is:open label:devintern` or `is:open assignee:@me`."
  );
}

/**
 * Values to save to the workspace `.env`: every `--env-file` value, plus this
 * tracker's settings and the PR token from the environment, so the service
 * and `worker doctor` see them later. Unchanged values are left alone.
 */
function computeEnvUpdates(
  tracker: string,
  credentialEnv: Env,
  workspaceEnv: Record<string, string>,
  envFileValues: Record<string, string>,
): Record<string, string> {
  const trackerKeys = new Set([
    ...trackerRequiredEnv(tracker),
    ...(TRACKER_SETUP[tracker] ?? []).map((step) => step.key),
    "GITHUB_TOKEN",
  ]);
  const envUpdates: Record<string, string> = {};
  for (const key of trackerKeys) {
    const value = credentialEnv[key];
    if (value && workspaceEnv[key] !== value) envUpdates[key] = value;
  }
  for (const [key, value] of Object.entries(envFileValues)) {
    if (workspaceEnv[key] !== value) envUpdates[key] = value;
  }
  if (workspaceEnv.TASK_TRACKER && workspaceEnv.TASK_TRACKER !== tracker) {
    envUpdates.TASK_TRACKER = tracker;
  }
  return envUpdates;
}

/**
 * The credentials a run may promote into the shared workspace `.env`: the
 * layers every repo sees (workspace, process env, `--env-file`). A registered
 * checkout's repo layer is only that repo's overlay, so it fills a missing key
 * but never replaces a shared value another repo relies on.
 */
function sharedPersistEnv(
  workspaceEnv: Record<string, string>,
  processEnv: Env,
  envFileValues: Record<string, string>,
  repoEnv: Record<string, string>,
): Env {
  const persistEnv: Env = { ...workspaceEnv, ...processEnv, ...envFileValues };
  for (const [key, value] of Object.entries(repoEnv)) {
    if (persistEnv[key] === undefined) persistEnv[key] = value;
  }
  return persistEnv;
}

/**
 * Values this run resolved above the shared layers, applied to the persist
 * view: the absolute markdown folder, the GitHub repo derived from the
 * checkout, and the accepted GitHub CLI token.
 */
function applyPersistOverrides(
  persistEnv: Env,
  credentialEnv: Env,
  tracker: string | undefined,
  repoSlug: string | undefined,
  githubToken: string | undefined,
): void {
  if (tracker === "markdown" && credentialEnv.MARKDOWN_TASKS_DIR) {
    persistEnv.MARKDOWN_TASKS_DIR = credentialEnv.MARKDOWN_TASKS_DIR;
  }
  if (tracker === "github" && !persistEnv.GITHUB_REPO && repoSlug) {
    persistEnv.GITHUB_REPO = repoSlug;
  }
  if (githubToken) persistEnv.GITHUB_TOKEN = githubToken;
}

/** The `missing_input` failure naming every missing flag and variable. */
function missingInputFailure(tracker: string | undefined, missing: string[]): PlanFailure {
  const markdownDir =
    tracker === "markdown" && missing.includes("MARKDOWN_TASKS_DIR")
      ? " MARKDOWN_TASKS_DIR is the folder that holds the Markdown task files; set it to an " +
        "absolute path, for example MARKDOWN_TASKS_DIR=$PWD/tasks."
      : "";
  return {
    ok: false,
    code: "missing_input",
    missing,
    tracker,
    error:
      `missing: ${missing.join(", ")}. Pass the flags, and set credentials in the ` +
      `environment or in a file passed with --env-file <path> (mode 0600).${markdownDir}`,
  };
}

/** Inputs the tracker and workspace steps validated; the query step completes the plan. */
export interface PlanDraft {
  /** `--tracker`, lowercased (undefined: keep the workspace's). */
  flagTracker?: string;
  envFilePath?: string;
  envFileValues: Record<string, string>;
  configSnapshot: string | null;
  existing?: WorkspaceConfig;
  repo?: Plan["repo"];
  /** `--tracker try`: the Markdown tasks folder the suggested tasks go to. */
  trial?: { tasksDir: string };
}

/** Workspace step: read the existing workspace.toml and resolve `--repo-from-cwd`. */
export async function planWorkspace(
  args: NonInteractiveInitArgs,
  draft: PlanDraft,
  ctx: { cwd: string; workspaceDir: string },
): Promise<PlanFailure | null> {
  const read = readExistingWorkspace(ctx.workspaceDir);
  if (!read.ok) return read;
  draft.configSnapshot = read.configSnapshot;
  draft.existing = read.existing;
  if (!args.repoFromCwd) return null;
  const detected = await detectCwdRepo(ctx.cwd);
  if (!detected.ok) return { ...detected, code: "not_a_repository" };
  draft.repo = {
    remote: detected.remote,
    slug: detected.slug,
    root: detected.root,
    conflicts: {},
    branch: detected.branch,
    defaultBranch: detected.defaultBranch,
  };
  return null;
}

/** Injectable inputs of {@link planQuery} that touch the network for a GitHub CLI token. */
export interface PlanQueryDeps {
  /** Tracker credential probe; defaults to the wizard's probe. */
  probe?: (trackerId: string, env: Record<string, string>) => Promise<void>;
  /** Reads a signed-in GitHub CLI token; defaults to `gh`. */
  githubCliToken?: () => GitHubCliToken | null;
  /** Probe timeout (the run's own probe timeout). */
  probeTimeoutMs?: number;
  /** Whether the relay offers "Sign in with GitHub"; defaults to asking it. */
  githubOAuthSupport?: (relayUrl: string) => Promise<"yes" | "no" | "unknown">;
}

/** `owner/repo` of a GitHub remote this setup knows about, if any. */
function githubSlugForToken(draft: PlanDraft, credentialEnv: Env): string | undefined {
  if (credentialEnv.GITHUB_REPO) return credentialEnv.GITHUB_REPO;
  if (draft.repo?.slug) return draft.repo.slug;
  for (const repo of draft.existing?.repos ?? []) {
    const slug = gitHubSlugFromRemote(repo.remote);
    if (slug) return slug;
  }
  return undefined;
}

/** Whether this setup needs a `GITHUB_TOKEN`: the GitHub tracker, or a GitHub remote for PRs. */
function needsGitHubToken(
  tracker: string | undefined,
  draft: PlanDraft,
  credentialEnv: Env,
): boolean {
  if (!tracker) return false;
  if (tracker === "github") return true;
  return Boolean(githubSlugForToken(draft, credentialEnv));
}

/** Where a token already present in the composed credentials came from. */
function credentialTokenSource(
  draft: PlanDraft,
  ctx: { processEnv: Env },
  workspaceEnv: Record<string, string>,
  repoEnv: Record<string, string>,
): GitHubTokenSource | undefined {
  if (draft.envFileValues.GITHUB_TOKEN) return "env-file";
  if (ctx.processEnv.GITHUB_TOKEN) return "env";
  // A registered repo's `env_file` layers over the workspace `.env` for task
  // runs, so it is the effective source there.
  if (repoEnv.GITHUB_TOKEN) return "env-file";
  if (workspaceEnv.GITHUB_TOKEN) return "env-file";
  return undefined;
}

/**
 * Resolve and probe `gh`'s token when this setup needs a GitHub token and none
 * is set. A token whose probe fails is never kept in the saved credentials; a
 * rejected token for the GitHub tracker stops the run, while the same failure
 * for a non-GitHub tracker only warns, because that token is the optional PR
 * token there.
 */
async function githubCliTokenForPlan(
  tracker: string | undefined,
  draft: PlanDraft,
  credentialEnv: Env,
  deps: PlanQueryDeps & { signInAvailable: () => Promise<boolean> },
  notes: string[],
): Promise<{
  token?: string;
  source?: GitHubTokenSource;
  failure?: { rejected: boolean; message: string };
  signInPreferred?: boolean;
}> {
  if (!needsGitHubToken(tracker, draft, credentialEnv) || credentialEnv.GITHUB_TOKEN) {
    return {};
  }
  let token: GitHubCliToken | null;
  try {
    token = (deps.githubCliToken ?? readGitHubCliToken)();
  } catch {
    token = null;
  }
  if (!token) return {};
  // `gh` is the last option, also before the DevIntern sign-in: a saved
  // GITHUB_TOKEN would override "Sign in with GitHub".
  if (await deps.signInAvailable()) return { signInPreferred: true };

  const slug = githubSlugForToken(draft, credentialEnv);
  const probeEnv: Record<string, string> = { GITHUB_TOKEN: token.token };
  if (slug) probeEnv.GITHUB_REPO = slug;
  try {
    await withTimeout(
      (deps.probe ?? defaultProbe)("github", probeEnv),
      deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const rejected = isGitHubAuthRejection(message);
    notes.push(
      rejected
        ? `⚠️  The GitHub CLI token was rejected (${message}); it will not be saved. ` +
            "Use a token with repository access, or re-run with --env-file."
        : `⚠️  Could not verify the GitHub CLI token (${message}); it will not be saved. ` +
            "Check the network, or re-run with --env-file.",
    );
    return { token: token.token, failure: { rejected, message } };
  }
  notes.push(`🔑 Using the GitHub CLI token${token.account ? ` for ${token.account}` : ""}.`);
  return { token: token.token, source: "gh" };
}

/**
 * A registered checkout's `env_file` layers over the workspace `.env` for
 * task runs; read it here too, or a saved token it overrides would still be
 * named as this run's `tokenSource`.
 */
async function registeredRepoEnv(
  draft: PlanDraft,
  ctx: { cwd: string; workspaceDir: string },
): Promise<Record<string, string>> {
  if (!draft.existing?.repos.length) return {};
  const registered = await findWorkspaceRepoForCheckout({
    cwd: ctx.cwd,
    workspaceDir: ctx.workspaceDir,
  });
  return registered ? buildRepoCredentialEnv(registered.repo, ctx.workspaceDir) : {};
}

/** The plan fields that say why a GitHub CLI token was not used. */
function githubCliPlanFields({
  failure,
  signInPreferred,
}: {
  failure?: { rejected: boolean; message: string };
  signInPreferred?: boolean;
}): Partial<Plan> {
  if (signInPreferred) return { githubSignInPreferred: true };
  if (!failure) return {};
  return {
    githubTokenProbeFailed: true,
    ...(failure.rejected ? { githubTokenAuthRejected: true } : {}),
    githubTokenFailure: failure.message,
  };
}

/** Text-output note naming the query used in place of `--task-query`. */
function fallbackQueryNote(tracker: string, query: string): string {
  return isDefaultTaskQuery(tracker, query)
    ? `ℹ️  No --task-query: picking up open tickets labeled ${DEVINTERN_LABEL} (${query})`
    : `ℹ️  No --task-query: picking up tasks that match ${query}`;
}

/** The ready-tasks query of this run, and where it came from. */
interface QueryChoice {
  /** Undefined when the tracker has no default: `--task-query` is missing. */
  taskQuery?: string;
  /** `taskQuery` is the tracker's default. */
  defaulted: boolean;
  /** The saved query that is dropped because it was written for `tracker`. */
  replaced?: { query: string; tracker: string };
}

/**
 * `--task-query`, else the saved query, else the tracker's default. A saved
 * query is in its own tracker's language, so it is reused only while the
 * tracker stays the same.
 */
function chooseTaskQuery(
  flagQuery: string | undefined,
  tracker: string | undefined,
  saved: WorkspaceConfig["defaults"] | undefined,
): QueryChoice {
  if (flagQuery) return { taskQuery: flagQuery, defaulted: false };
  const switched = Boolean(saved?.tracker) && saved?.tracker !== tracker;
  if (saved?.taskQuery && !switched) return { taskQuery: saved.taskQuery, defaulted: false };
  const taskQuery = newWorkspaceQuery(tracker);
  return {
    taskQuery,
    defaulted: Boolean(taskQuery),
    // Trackers can share a default (GitHub and GitLab): nothing is replaced then.
    ...(saved?.taskQuery && saved.taskQuery !== taskQuery
      ? { replaced: { query: saved.taskQuery, tracker: saved.tracker } }
      : {}),
  };
}

/**
 * Query step: the query and the credentials it runs with complete the plan
 * (every missing flag and variable is reported at once). Touches nothing on disk.
 */
export async function planQuery(
  args: NonInteractiveInitArgs,
  draft: PlanDraft,
  ctx: { cwd: string; processEnv: Env; workspaceDir: string },
  deps: PlanQueryDeps = {},
): Promise<{ ok: true; plan: Plan } | PlanFailure> {
  const { flagTracker, configSnapshot, existing, repo, envFilePath } = draft;
  let { envFileValues } = draft;
  const tracker = flagTracker ?? existing?.defaults.tracker;
  const flagQuery = args.taskQuery?.trim();
  const { taskQuery, defaulted, replaced } = chooseTaskQuery(
    flagQuery,
    tracker,
    existing?.defaults,
  );
  // Same parser the worker and `worker doctor` use, so all three agree.
  const workspaceEnv = parseEnvFile(workspaceEnvPath(ctx.workspaceDir));
  const repoEnv = await registeredRepoEnv(draft, ctx);
  const credentialEnv: Env = { ...workspaceEnv, ...repoEnv, ...ctx.processEnv, ...envFileValues };
  if (tracker === "github" && !credentialEnv.GITHUB_REPO && repo?.slug) {
    credentialEnv.GITHUB_REPO = repo.slug;
  }

  const notes: string[] = [];
  if (tracker === "markdown") {
    envFileValues = await resolveMarkdownTasksDir(args, envFileValues, credentialEnv, ctx, notes);
  }

  // A saved `gh` token would take precedence over a sign-in, so `gh` is not
  // read while a sign-in is stored.
  const githubCli = hasStoredGitHubSignIn(credentialEnv, ctx.workspaceDir)
    ? {}
    : await githubCliTokenForPlan(
        tracker,
        draft,
        credentialEnv,
        {
          ...deps,
          signInAvailable: () =>
            githubSignInAvailable(args, credentialEnv, deps.githubOAuthSupport),
        },
        notes,
      );
  if (githubCli.token) credentialEnv.GITHUB_TOKEN = githubCli.token;
  const tokenSource = githubCli.source ?? credentialTokenSource(draft, ctx, workspaceEnv, repoEnv);

  const persistEnv = sharedPersistEnv(workspaceEnv, ctx.processEnv, envFileValues, repoEnv);
  applyPersistOverrides(
    persistEnv,
    credentialEnv,
    tracker,
    repo?.slug ?? undefined,
    githubCli.token,
  );

  const missing = missingInputs(tracker, taskQuery, credentialEnv, {
    linearKey: await linearKeyRequired(tracker, args, credentialEnv, existing, ctx.workspaceDir),
    jiraToken: await jiraTokenRequired(tracker, args, credentialEnv, existing, ctx.workspaceDir),
    githubToken: await githubTokenRequired(
      tracker,
      args,
      credentialEnv,
      ctx.workspaceDir,
      deps.githubOAuthSupport,
    ),
  });
  if (missing.length > 0) return missingInputFailure(tracker, missing);
  if (defaulted && !replaced) notes.push(fallbackQueryNote(tracker!, taskQuery!));

  const wrongLanguage = wrongQueryLanguage(tracker!, taskQuery!);
  if (wrongLanguage) {
    return { ok: false, code: "invalid_query", tracker, error: wrongLanguage };
  }

  const envUpdates = computeEnvUpdates(tracker!, persistEnv, workspaceEnv, envFileValues);
  if (githubCli.failure) delete envUpdates.GITHUB_TOKEN;
  if (repo) {
    // Same import as `worker add-repo`: the checkout's project env fills keys
    // the workspace `.env` lacks; differing values stay repo-local. Compared
    // after this run's credential updates, which always win.
    const repoEnv = readRepoEnv(ctx.cwd);
    const split = splitRepoEnv(repoEnv, { ...workspaceEnv, ...envUpdates });
    Object.assign(envUpdates, split.additions);
    repo.conflicts = split.conflicts;
    repo.projectKey = repoDefaultProjectKey(repoEnv);
  }

  return {
    ok: true,
    plan: {
      tracker: tracker!,
      taskQuery: taskQuery!,
      setTracker: Boolean(flagTracker) || configSnapshot === null,
      setTaskQuery: Boolean(flagQuery) || defaulted || configSnapshot === null,
      taskQueryDefaulted: defaulted,
      ...(replaced
        ? {
            replacedQueryWarning:
              `The saved query "${replaced.query}" was for ${replaced.tracker}; ` +
              `picking up tasks that match ${taskQuery}`,
          }
        : {}),
      repo,
      credentialEnv,
      envUpdates,
      ...(tokenSource ? { tokenSource } : {}),
      ...githubCliPlanFields(githubCli),
      notes,
      configSnapshot,
      writeRecommendedPolicy: false,
      ...(envFilePath ? { envFilePath } : {}),
    },
  };
}
