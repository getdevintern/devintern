/** Workspace-only `devintern worker connect` orchestration. */

import { existsSync } from "fs";
import { dirname, resolve } from "path";
import { writeStderr, writeStdout } from "../cli/stdio";

import { workerLoginCommandFor } from "../account/worker-pilot";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/index";
import {
  connectRelayTarget,
  hasGitHubRelayRegistration,
  hasGitLabRelayRegistration,
  loadRelayState,
} from "../relay/connect";
import type {
  ConnectOutcome,
  RelayConnectTarget,
  WorkspaceRelayConnectDeps,
} from "../relay/connect";
import { publicReposOnlyDenial } from "../relay/state";
import { isSentryCloudUrl } from "../observability/sentry-auth";
import { jiraConnectMode } from "../relay/jira-oauth";
import { linearConnectMode } from "../relay/linear-oauth";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { buildRepoEnv, buildTeamEnv, gitHubSlugFromRemote, parseEnvFile } from "../workspace/env";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import {
  buildConnectDocument,
  buildTargetDocument,
  exitCodeForResult,
} from "./worker-connect-json";
import type { ConnectJsonDocument, ConnectTargetJson } from "./worker-connect-json";
import { WORKER_CONNECT_HELP } from "./worker-connect-help";
import { runGitHubConnectWithSignIn } from "./worker-connect-github";
import { runSentryConnectTarget } from "./worker-connect-sentry";
import type { SentrySetupPromptFn, SentryValidationOptions } from "./worker-sentry-setup";

const TRACKER_TARGETS = new Set(["linear", "asana", "trello", "azure-devops", "jira"]);

/**
 * Every target `worker connect` accepts. Single source of truth for command
 * validation and for bounding `worker_connect` analytics target cardinality.
 */
export const WORKER_CONNECT_TARGETS: ReadonlySet<string> = new Set([
  "all",
  "github",
  "gitlab",
  ...TRACKER_TARGETS,
  "sentry",
  "status",
]);

export interface WorkerConnectCommandDeps {
  workspaceDir?: string;
  workspacePath?: string;
  getAccessToken?: () => Promise<string>;
  runConnect?: typeof connectRelayTarget;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  cwd?: string;
  prompt?: SentrySetupPromptFn;
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
  /** Opens the Sentry install or GitHub sign-in page (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
  /** Delay between GitHub sign-in checks (tests). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Reuse a `parseConnectArgs` result from the caller so analytics attribution
   * and command execution share one parse instead of drifting apart.
   */
  parsed?: ParsedConnectArgs;
  /** Collects the per-target `--json` documents; set only while a JSON run is active. */
  sink?: JsonSink;
  /** Where the `--json` document goes (tests); defaults to stdout. */
  writeStdout?: (text: string) => void;
  /** Where human text goes during a `--json` run (tests); defaults to stderr. */
  writeStderr?: (text: string) => void;
  /** Credential environment for the non-interactive Sentry flow (tests); defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

/** Documents and error lines gathered during a `--json` run. */
export interface JsonSink {
  docs: ConnectTargetJson[];
  errors: string[];
}

export interface ParsedConnectArgs {
  target: string;
  workspacePath?: string;
  team?: string;
  repo?: string;
  help: boolean;
  disconnect: boolean;
  json: boolean;
  /** GitHub, Linear, Jira and Sentry: begin the authorization and exit without waiting. */
  noWait: boolean;
  /** GitHub, Linear, Jira and Sentry: check the recorded authorization once. */
  status: boolean;
  /** Linear: use `LINEAR_API_KEY` instead of OAuth. */
  apiKey: boolean;
  /** Jira: use the API-token ingest-URL flow instead of OAuth. */
  apiToken: boolean;
  /** GitHub: keep the personal access token; no sign-in. */
  pat: boolean;
  /** GitHub: sign in again although a working connection is stored. */
  reauthorize: boolean;
  /** Jira: Atlassian site to connect. */
  site?: string;
  /** Linear and Jira: pasted OAuth callback address. */
  complete?: string;
  /** Move registrations owned by another worker of the account to this one. */
  takeover: boolean;
  /** Sentry: use an auth token instead of the integration. */
  token: boolean;
  /** Sentry: the code shown after installing the integration. */
  claim?: string;
  /** Sentry: never prompt. */
  nonInteractive: boolean;
  yes: boolean;
  organization?: string;
  projects: string[];
  sentryUrl?: string;
  query?: string;
  envFile?: string;
  error?: string;
}

type ConnectValueFlag =
  | "--workspace"
  | "--team"
  | "--repo"
  | "--org"
  | "--project"
  | "--sentry-url"
  | "--query"
  | "--env-file"
  | "--complete"
  | "--site"
  | "--claim";

const SECRET_FLAGS = new Set(["--auth-token", "--sentry-token", "--sentry-auth-token"]);

/** Flags that take no value, and the field each sets. */
const BOOLEAN_FLAGS = new Map<
  string,
  | "help"
  | "disconnect"
  | "json"
  | "noWait"
  | "status"
  | "apiKey"
  | "apiToken"
  | "pat"
  | "reauthorize"
  | "takeover"
  | "token"
  | "nonInteractive"
  | "yes"
>([
  ["--help", "help"],
  ["-h", "help"],
  ["--disconnect", "disconnect"],
  ["--json", "json"],
  ["--no-wait", "noWait"],
  ["--status", "status"],
  ["--resume", "status"],
  ["--api-key", "apiKey"],
  ["--api-token", "apiToken"],
  ["--pat", "pat"],
  ["--reauthorize", "reauthorize"],
  ["--takeover", "takeover"],
  ["--token", "token"],
  ["--non-interactive", "nonInteractive"],
  ["--yes", "yes"],
  ["-y", "yes"],
]);

/** Sentry-only options, for the "only valid for sentry" check. */
const SENTRY_ONLY_FLAGS: ReadonlyArray<[string, (parsed: ParsedConnectArgs) => boolean]> = [
  ["--org", (parsed) => parsed.organization !== undefined],
  ["--project", (parsed) => parsed.projects.length > 0],
  ["--sentry-url", (parsed) => parsed.sentryUrl !== undefined],
  ["--query", (parsed) => parsed.query !== undefined],
  ["--env-file", (parsed) => parsed.envFile !== undefined],
  ["--yes", (parsed) => parsed.yes],
  ["--non-interactive", (parsed) => parsed.nonInteractive],
  ["--token", (parsed) => parsed.token],
  ["--claim", (parsed) => parsed.claim !== undefined],
];

const SECRET_FLAG_ERROR =
  "Auth tokens are never accepted as flags. Set SENTRY_AUTH_TOKEN in the environment " +
  "or pass --env-file <path> (mode 0600).";

/** Whether the argument after `--token` is a value rather than a flag or the target. */
function looksLikeTokenValue(next: string | undefined): boolean {
  return next !== undefined && !next.startsWith("-") && !WORKER_CONNECT_TARGETS.has(next);
}

/**
 * Parse `worker connect` arguments. Exported so the CLI entry point can parse
 * once and pass the result to the command via `deps.parsed`, keeping analytics
 * attribution and execution in sync.
 */
export function parseConnectArgs(args: string[]): ParsedConnectArgs {
  const parsed: ParsedConnectArgs = {
    target: "all",
    help: false,
    disconnect: false,
    json: false,
    noWait: false,
    status: false,
    apiKey: false,
    apiToken: false,
    pat: false,
    reauthorize: false,
    takeover: false,
    token: false,
    nonInteractive: false,
    yes: false,
    projects: [],
  };
  let targetSet = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const toggle = BOOLEAN_FLAGS.get(arg);
    if (arg === "--token" && looksLikeTokenValue(args[index + 1])) {
      // `--token` takes no value; never echo one that was pasted after it.
      parsed.error = SECRET_FLAG_ERROR;
      return parsed;
    } else if (toggle) {
      parsed[toggle] = true;
    } else if (arg.startsWith("--api-key=") || arg.startsWith("lin_")) {
      // Never echo a pasted key.
      parsed.error =
        "API keys are never accepted as arguments. Set LINEAR_API_KEY in the workspace .env.";
      return parsed;
    } else if (arg.startsWith("--api-token=")) {
      parsed.error =
        "API tokens are never accepted as arguments. Set JIRA_API_TOKEN in the workspace .env.";
      return parsed;
    } else if (SECRET_FLAGS.has(arg) || arg.startsWith("--token=")) {
      parsed.error = SECRET_FLAG_ERROR;
      return parsed;
    } else if (
      arg === "--workspace" ||
      arg === "--team" ||
      arg === "--repo" ||
      arg === "--org" ||
      arg === "--project" ||
      arg === "--sentry-url" ||
      arg === "--query" ||
      arg === "--env-file" ||
      arg === "--complete" ||
      arg === "--site" ||
      arg === "--claim"
    ) {
      const value = args[index + 1];
      if (!value || (value.startsWith("-") && arg !== "--query" && arg !== "--claim")) {
        parsed.error = `${arg} requires a value.`;
        return parsed;
      }
      assignValueFlag(parsed, arg, value);
      index++;
    } else if (arg.startsWith("-")) {
      parsed.error = `Unknown option: ${arg}`;
      return parsed;
    } else {
      if (targetSet) {
        parsed.error = `Unexpected argument: ${arg}`;
        return parsed;
      }
      parsed.target = arg.toLowerCase();
      targetSet = true;
    }
  }
  return parsed;
}

function assignValueFlag(parsed: ParsedConnectArgs, flag: ConnectValueFlag, value: string): void {
  if (flag === "--workspace") parsed.workspacePath = value;
  else if (flag === "--team") parsed.team = value;
  else if (flag === "--repo") parsed.repo = value;
  else if (flag === "--org") parsed.organization = value;
  else if (flag === "--project") parsed.projects.push(value);
  else if (flag === "--sentry-url") parsed.sentryUrl = value;
  else if (flag === "--query") parsed.query = value;
  else if (flag === "--complete") parsed.complete = value;
  else if (flag === "--site") parsed.site = value;
  else if (flag === "--claim") parsed.claim = value;
  else parsed.envFile = value;
}

/** GitHub slugs represented by the workspace, deduplicated in config order. */
export function workspaceRelayRepos(config: WorkspaceConfig): string[] {
  return [
    ...new Set(
      config.repos
        .map((repo) => repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))
        .filter((repo): repo is string => Boolean(repo)),
    ),
  ];
}

/** GitHub repositories that still need verified App pairing. */
export function unverifiedWorkspaceRelayRepos(
  config: WorkspaceConfig,
  workspaceDir: string,
): string[] {
  const state = loadRelayState(workspaceDir);
  return workspaceRelayRepos(config).filter((repo) => !hasGitHubRelayRegistration(state, repo));
}

export interface WorkspaceGitLabRelayProject {
  repoName: string;
  instanceUrl: string;
  projectPath: string;
  env: Record<string, string | undefined>;
}

/** GitLab projects represented by workspace remotes, deduplicated by instance and path. */
export function workspaceGitLabRelayProjects(
  config: WorkspaceConfig,
  workspaceDir: string,
): WorkspaceGitLabRelayProject[] {
  const projects = new Map<string, WorkspaceGitLabRelayProject>();
  for (const repo of config.repos) {
    const env = buildRepoEnv(repo, workspaceDir);
    const remote = parseGitRemoteUrl(repo.remote, {
      gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
      gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
    });
    if (remote?.provider !== "gitlab") continue;
    const key = `${remote.instanceUrl.toLowerCase()}\n${remote.projectPath.toLowerCase()}`;
    if (!projects.has(key)) {
      projects.set(key, {
        repoName: repo.name,
        instanceUrl: remote.instanceUrl,
        projectPath: remote.projectPath,
        env,
      });
    }
  }
  return [...projects.values()];
}

/** The OAuth flags of a tracker target, which exclude each other. */
function oauthFlagConflict(parsed: ParsedConnectArgs, credentialFlag: string, set: boolean) {
  const oauthFlags = [
    parsed.noWait && "--no-wait",
    parsed.status && "--status",
    parsed.complete !== undefined && "--complete",
  ].filter(Boolean);
  if (set && oauthFlags.length > 0)
    return `${credentialFlag} and ${oauthFlags[0]} cannot be combined.`;
  if (parsed.complete !== undefined && oauthFlags.length > 1) {
    return `--complete and ${oauthFlags[0]} cannot be combined.`;
  }
  return undefined;
}

/** Flags of the Linear and Jira targets, which exclude each other. */
function validateOAuthTrackerArgs(parsed: ParsedConnectArgs): string | undefined {
  const { target } = parsed;
  if (target !== "linear" && parsed.apiKey) {
    return "--api-key is only valid for the Linear connect target.";
  }
  if (target !== "jira" && parsed.apiToken) {
    return "--api-token is only valid for the Jira connect target.";
  }
  if (target !== "jira" && parsed.site !== undefined) {
    return "--site is only valid for the Jira connect target.";
  }
  if (target !== "linear" && target !== "jira" && parsed.complete !== undefined) {
    return "--complete is only valid for the Linear and Jira connect targets.";
  }
  if (target === "linear") return oauthFlagConflict(parsed, "--api-key", parsed.apiKey);
  if (target !== "jira") return undefined;
  if (parsed.disconnect) {
    const other = [
      parsed.noWait && "--no-wait",
      parsed.status && "--status",
      parsed.complete !== undefined && "--complete",
      parsed.apiToken && "--api-token",
    ].find(Boolean);
    return other ? `--disconnect and ${other} cannot be combined.` : undefined;
  }
  return oauthFlagConflict(parsed, "--api-token", parsed.apiToken);
}

/** The integration flags of `connect sentry` exclude the auth-token ones. */
function validateSentryArgs(parsed: ParsedConnectArgs): string | undefined {
  if (parsed.target !== "sentry") return undefined;
  const steps = [
    parsed.claim !== undefined && "--claim",
    parsed.noWait && "--no-wait",
    parsed.status && "--status",
  ].filter(Boolean);
  const flag = steps[0] || (parsed.takeover && "--takeover");
  if (!flag) return undefined;
  if (steps.length > 1) return `${steps[0]} and ${steps[1]} cannot be combined.`;
  const tokenFlag = parsed.token
    ? "--token"
    : parsed.envFile !== undefined
      ? "--env-file"
      : !isSentryCloudUrl(parsed.sentryUrl) && "--sentry-url (self-hosted Sentry uses auth tokens)";
  return tokenFlag ? `${flag} and ${tokenFlag} cannot be combined.` : undefined;
}

/** Flags of the GitHub sign-in. */
function validateGitHubArgs(parsed: ParsedConnectArgs): string | undefined {
  const flag = (parsed.pat && "--pat") || (parsed.reauthorize && "--reauthorize");
  if (!flag) return undefined;
  if (parsed.target !== "github") return `${flag} is only valid for the GitHub connect target.`;
  if (parsed.pat && parsed.reauthorize) return "--pat and --reauthorize cannot be combined.";
  if (parsed.reauthorize && parsed.status) return "--reauthorize and --status cannot be combined.";
  return undefined;
}

/** Validate the parsed flags; returns an error message or undefined when valid. */
function validateConnectArgs(parsed: ParsedConnectArgs): string | undefined {
  if (!WORKER_CONNECT_TARGETS.has(parsed.target)) {
    return (
      `Unsupported connect target '${parsed.target}'. ` +
      "Available: github, gitlab, linear, asana, trello, azure-devops, jira, sentry, status."
    );
  }
  const githubFlagError = validateGitHubArgs(parsed);
  if (githubFlagError) return githubFlagError;
  if (
    parsed.team &&
    (parsed.target === "gitlab" ||
      parsed.target === "all" ||
      parsed.target === "status" ||
      parsed.target === "sentry")
  ) {
    return "--team is only valid for the GitHub and tracker connect targets.";
  }
  if (parsed.repo && parsed.target !== "sentry") {
    return "--repo is only valid for Sentry connect.";
  }
  if (parsed.disconnect && parsed.target !== "gitlab" && parsed.target !== "jira") {
    return "--disconnect is only valid for the GitLab and Jira connect targets.";
  }
  if (parsed.target !== "sentry") {
    const sentryOnly = SENTRY_ONLY_FLAGS.find(([, isSet]) => isSet(parsed));
    if (sentryOnly) return `${sentryOnly[0]} is only valid for the Sentry connect target.`;
  }
  if (parsed.noWait && !["github", "linear", "jira", "sentry", "all"].includes(parsed.target)) {
    return "--no-wait is only valid for the GitHub, Linear, Jira and Sentry connect targets.";
  }
  const sentryError = validateSentryArgs(parsed);
  if (sentryError) return sentryError;
  if (parsed.status && !["github", "linear", "jira", "sentry"].includes(parsed.target)) {
    return "--status is only valid for the GitHub, Linear, Jira and Sentry connect targets.";
  }
  const oauthTrackerError = validateOAuthTrackerArgs(parsed);
  if (oauthTrackerError) return oauthTrackerError;
  if (parsed.takeover && parsed.target === "status") {
    return "--takeover is only valid for relay connect targets (github, gitlab, trackers, sentry).";
  }
  if (parsed.takeover && parsed.disconnect) {
    return "--takeover and --disconnect cannot be combined.";
  }
  if (parsed.noWait && parsed.status) {
    return "--no-wait and --status cannot be combined: --no-wait starts a pairing, --status checks it.";
  }
  return undefined;
}

interface ConnectWorkspace {
  workspaceDir: string;
  configPath: string;
  config: WorkspaceConfig;
}

/**
 * Resolve the workspace/config paths, load `workspace.toml`, and layer the
 * workspace `.env` under any existing shell values.
 *
 * @returns The resolved workspace, or an error message to print.
 */
function resolveConnectWorkspace(
  parsed: ParsedConnectArgs,
  deps: WorkerConnectCommandDeps,
): ConnectWorkspace | { error: string } {
  const selectedWorkspacePath = deps.workspacePath ?? parsed.workspacePath;
  const workspaceDir =
    deps.workspaceDir ??
    (selectedWorkspacePath ? dirname(resolve(selectedWorkspacePath)) : resolveWorkspaceDir());
  const configPath = selectedWorkspacePath
    ? resolve(selectedWorkspacePath)
    : workspaceConfigPath(workspaceDir);

  if (!existsSync(configPath)) {
    return {
      error: `No workspace found at ${configPath}. Run \`devintern worker init\` first.`,
    };
  }

  let config: WorkspaceConfig;
  try {
    config = loadWorkspaceConfig(configPath);
  } catch (error) {
    return { error: (error as Error).message };
  }

  for (const [key, value] of Object.entries(parseEnvFile(workspaceEnvPath(workspaceDir)))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return { workspaceDir, configPath, config };
}

/** Build relay-connect deps, memoizing a single access-token lookup. */
function createWorkspaceConnectDeps(
  deps: WorkerConnectCommandDeps,
  workspaceDir: string,
  parsed: ParsedConnectArgs,
  configPath: string,
): WorkspaceRelayConnectDeps {
  let accessTokenPromise: Promise<string> | undefined;
  return {
    workingDir: workspaceDir,
    relayUrl: deps.relayUrl,
    fetchImpl: deps.fetchImpl,
    getAccessToken: deps.getAccessToken
      ? () => (accessTokenPromise ??= deps.getAccessToken!())
      : undefined,
    noWait: parsed.noWait,
    githubStatus: parsed.target === "github" && parsed.status,
    linearStatus: parsed.target === "linear" && parsed.status,
    linearApiKey: parsed.apiKey,
    linearComplete: parsed.target === "linear" ? parsed.complete : undefined,
    jiraStatus: parsed.target === "jira" && parsed.status,
    jiraApiToken: parsed.apiToken,
    jiraComplete: parsed.target === "jira" ? parsed.complete : undefined,
    jiraSite: parsed.site,
    jiraDisconnect: parsed.target === "jira" && parsed.disconnect,
    jiraInteractive: !parsed.json && Boolean(process.stdin.isTTY),
    workspaceFlag: workspaceSuffix(configPath),
    takeover: parsed.takeover,
  };
}

/** Drive GitHub then GitLab connect for the `all` target, sharing one token lookup. */
async function runAllConnectTargets(
  config: WorkspaceConfig,
  workspaceDir: string,
  configPath: string,
  deps: WorkerConnectCommandDeps,
  noWait: boolean,
  takeover: boolean,
): Promise<number> {
  let accessTokenPromise: Promise<string> | undefined;
  const sharedDeps: WorkerConnectCommandDeps = {
    ...deps,
    parsed: undefined,
    workspaceDir,
    workspacePath: configPath,
    getAccessToken: deps.getAccessToken
      ? () => (accessTokenPromise ??= deps.getAccessToken!())
      : undefined,
  };
  let failures = 0;
  let actionRequired = false;
  const takeoverArgs = takeover ? ["--takeover"] : [];
  if (workspaceRelayRepos(config).length > 0) {
    const githubArgs = noWait ? ["github", "--no-wait"] : ["github"];
    const code = await runWorkerConnectCommand([...githubArgs, ...takeoverArgs], sharedDeps);
    // 2: paired, and a person still has to approve the GitHub sign-in.
    if (code === 2) actionRequired = true;
    else if (code !== 0) failures++;
  } else {
    console.log("   No GitHub repositories found; skipping GitHub relay setup.");
  }
  if (workspaceGitLabRelayProjects(config, workspaceDir).length > 0) {
    if ((await runWorkerConnectCommand(["gitlab", ...takeoverArgs], sharedDeps)) !== 0) failures++;
  } else {
    console.log("   No GitLab repositories found; skipping GitLab relay setup.");
  }
  if (failures > 0) return 1;
  return actionRequired ? 2 : 0;
}

/** Resolve a tracker target's team selection into an env overlay, or an error. */
function resolveTrackerTeamEnv(
  config: WorkspaceConfig,
  workspaceDir: string,
  target: RelayConnectTarget,
  requestedTeam: string | undefined,
): { error: string } | { env?: Record<string, string | undefined>; team?: string } {
  const matchingTeams = config.teams.filter(
    (team) => team.tracker.toLowerCase() === target.toLowerCase(),
  );
  if (matchingTeams.length > 1 && !requestedTeam) {
    return {
      error:
        `${matchingTeams.length} teams use ${target} (${matchingTeams.map((team) => team.name).join(", ")}). ` +
        "Select one with --team <name>.",
    };
  }
  const selectedTeam = requestedTeam
    ? config.teams.find((team) => team.name === requestedTeam)
    : matchingTeams[0];
  if (requestedTeam && !selectedTeam) {
    return { error: `Unknown workspace team '${requestedTeam}'.` };
  }
  if (selectedTeam && selectedTeam.tracker.toLowerCase() !== target.toLowerCase()) {
    return { error: `Team '${selectedTeam.name}' uses ${selectedTeam.tracker}, not ${target}.` };
  }
  if (!selectedTeam) {
    return {};
  }
  console.log(`🔗 Connecting ${target} for team '${selectedTeam.name}'.`);
  return {
    env: { ...process.env, ...buildTeamEnv(selectedTeam, workspaceDir) },
    team: selectedTeam.name,
  };
}

/** Print relay status plus any workspace repos/projects still missing registrations. */
async function runStatusConnectTarget(
  config: WorkspaceConfig,
  workspaceDir: string,
  runConnect: typeof connectRelayTarget,
  connectDeps: WorkspaceRelayConnectDeps,
): Promise<number> {
  const result = await runConnect("status", connectDeps);
  if (result !== 0) return result;

  const missing = unverifiedWorkspaceRelayRepos(config, workspaceDir);
  if (missing.length === 0) {
    console.log("   All workspace GitHub repositories are verified.");
  } else {
    console.log(`   Unverified workspace repositories: ${missing.join(", ")}`);
    console.log(
      '   Repositories under an already-paired installation with "All repositories" access ' +
        "verify automatically when the worker starts or reloads its config.",
    );
    console.log("   Otherwise run: devintern worker connect github");
  }
  const relayState = loadRelayState(workspaceDir);
  const gitlabProjects = workspaceGitLabRelayProjects(config, workspaceDir);
  const missingGitLab = gitlabProjects.filter(
    (project) => !hasGitLabRelayRegistration(relayState, project.instanceUrl, project.projectPath),
  );
  if (gitlabProjects.length > 0 && missingGitLab.length === 0) {
    console.log("   All workspace GitLab projects have local relay registrations.");
  } else if (missingGitLab.length > 0) {
    console.log(
      `   GitLab projects without local relay registration: ${missingGitLab.map((project) => project.projectPath).join(", ")}`,
    );
    console.log("   Run: devintern worker connect gitlab");
  }
  return 0;
}

/** Install (or, with `--disconnect`, remove) relay hooks for every GitLab project. */
async function runGitLabConnectTargets(
  config: WorkspaceConfig,
  workspaceDir: string,
  disconnect: boolean,
  runConnect: typeof connectRelayTarget,
  connectDeps: WorkspaceRelayConnectDeps,
): Promise<number> {
  const projects = workspaceGitLabRelayProjects(config, workspaceDir);
  if (projects.length === 0) {
    console.error("❌ No GitLab repositories found in workspace.toml.");
    return 1;
  }
  let failures = 0;
  const leftOut: string[] = [];
  for (const project of projects) {
    console.log(`🔗 Connecting GitLab project ${project.projectPath} (${project.repoName}).`);
    const result = await runConnect("gitlab", {
      ...connectDeps,
      env: project.env,
      gitlabProject: {
        instanceUrl: project.instanceUrl,
        projectPath: project.projectPath,
      },
      disconnectGitLab: disconnect,
      onLeftOut: () => leftOut.push(project.projectPath),
    });
    if (result !== 0) failures++;
  }
  if (leftOut.length > 0) {
    connectDeps.onOutcome?.({
      kind: "polling_only",
      target: "gitlab",
      projects: leftOut,
      othersConnected: leftOut.length + failures < projects.length,
    });
  }
  if (failures > 0) {
    console.error(`❌ ${failures} GitLab project hook setup(s) failed; polling remains enabled.`);
    return 1;
  }
  if (leftOut.length === 0) {
    console.log("✅ All workspace GitLab projects are connected for relay delivery.");
  }
  return 0;
}

/**
 * Group repositories by owning account.
 *
 * A GitHub App installation lives on one account, so repositories from the same
 * owner can share one install selection; repositories from different owners
 * each need their own authorization step.
 */
function groupReposByOwner(repos: string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const repo of repos) {
    const owner = repo.split("/")[0]?.toLowerCase() ?? repo.toLowerCase();
    const group = groups.get(owner);
    if (group) group.push(repo);
    else groups.set(owner, [repo]);
  }
  return [...groups.values()];
}

/** Verify every workspace GitHub repository, skipping ones already paired. */
async function runGitHubConnectTargets(
  config: WorkspaceConfig,
  workspaceDir: string,
  runConnect: typeof connectRelayTarget,
  connectDeps: WorkspaceRelayConnectDeps,
): Promise<number> {
  const repos = workspaceRelayRepos(config);
  if (connectDeps.githubStatus) {
    // Resumes the pairing recorded by an earlier run; the repositories come from it.
    return runConnect("github", connectDeps);
  }
  if (repos.length === 0) {
    console.error("❌ No GitHub repositories found in workspace.toml.");
    return 1;
  }
  let failures = 0;
  let pairingStarted = false;
  let connectRan = false;
  let signedOut = false;
  let leftOut = false;
  const tracked: WorkspaceRelayConnectDeps = {
    ...connectDeps,
    onLeftOut: () => (leftOut = true),
    // Whether private repositories fail the run depends on every owner group.
    deferPublicOnlyFailure: true,
    onOutcome(outcome) {
      if (outcome.kind === "pending") pairingStarted = true;
      if (outcome.kind === "not_signed_in") signedOut = true;
      connectDeps.onOutcome?.(outcome);
    },
  };
  for (const group of groupReposByOwner(repos)) {
    // Re-read after every pairing: the previous group's callback updated the
    // verified repositories in the relay state.
    const state = loadRelayState(workspaceDir);
    const unverified = group.filter((repo) => !hasGitHubRelayRegistration(state, repo));
    for (const repo of group.filter((repo) => hasGitHubRelayRegistration(state, repo))) {
      console.log(`✅ ${repo} is already verified; skipping.`);
    }
    if (unverified.length === 0) continue;
    connectRan = true;
    const result = await runConnect("github", { ...tracked, repos: unverified });
    if (result !== 0) failures++;
    // One recorded pairing at a time: finish this one with --status, then run again.
    if (pairingStarted) break;
  }
  if (!connectRan) {
    // Nothing to pair, but the relay worker identity still registers so this
    // worker claims (or, with --takeover, moves) the verified repositories.
    if ((await runConnect("github", { ...tracked, repos, identityOnly: true })) !== 0) failures++;
  }
  if (failures > 0) {
    console.error(
      signedOut
        ? "❌ Not signed in: sign in to the workspace first, then run connect again."
        : `❌ ${failures} workspace repository pairing(s) failed.`,
    );
    return 1;
  }
  if (pairingStarted) {
    // The per-account step already printed the URL and the `--status` command.
    console.log("⏳ GitHub pairing started.");
    return 0;
  }
  if (leftOut && !hasGitHubRelayRegistration(loadRelayState(workspaceDir))) {
    const error = publicReposOnlyDenial(repos);
    console.error(`❌ ${error}`);
    connectDeps.onOutcome?.({ kind: "failed", target: "github", code: "public_repos_only", error });
    return 1;
  }
  if (!leftOut) {
    console.log("✅ All workspace GitHub repositories are verified for relay delivery.");
  }
  return 0;
}

/** Route console output to stderr while a `--json` run owns stdout; lines on `console.error` are kept. */
async function withLogsOnStderr<T>(
  sink: JsonSink,
  writeStderr: (text: string) => void,
  run: () => Promise<T>,
): Promise<T> {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const line = (values: unknown[]) => `${values.join(" ")}\n`;
  console.log = (...values: unknown[]) => writeStderr(line(values));
  console.info = console.log;
  console.warn = console.log;
  console.error = (...values: unknown[]) => {
    sink.errors.push(values.join(" "));
    writeStderr(line(values));
  };
  try {
    return await run();
  } finally {
    Object.assign(console, saved);
  }
}

/** ` --workspace <path>` for next-step commands when the workspace is not the default. */
function workspaceSuffix(configPath: string): string {
  return workerLoginCommandFor(configPath).slice("devintern worker login".length);
}

/**
 * Run the public, workspace-only `devintern worker connect` command.
 *
 * With `--json` the one JSON document goes to stdout and every human line to
 * stderr; the exit code is 0 (connected or pending), 2 (sign-in needed), or 1.
 */
export async function runWorkerConnectCommand(
  args: string[],
  deps: WorkerConnectCommandDeps = {},
): Promise<number> {
  const parsed = deps.parsed ?? parseConnectArgs(args);
  if (!parsed.json || deps.sink) return runParsedConnect(parsed, deps);

  const sink: JsonSink = { docs: [], errors: [] };
  const stdout = deps.writeStdout ?? writeStdout;
  const stderr = deps.writeStderr ?? writeStderr;
  await withLogsOnStderr(sink, stderr, () => runParsedConnect(parsed, { ...deps, sink }));
  const doc: ConnectJsonDocument = buildConnectDocument(parsed.target, sink.docs);
  stdout(`${JSON.stringify(doc, null, 2)}\n`);
  return exitCodeForResult(doc.result);
}

/** Record a failure that happened before any target ran. */
function failEarly(message: string, target: string, deps: WorkerConnectCommandDeps): number {
  console.error(`❌ ${message}`);
  deps.sink?.docs.push({ target, result: "failure", error: message });
  return 1;
}

async function runParsedConnect(
  parsed: ParsedConnectArgs,
  deps: WorkerConnectCommandDeps,
): Promise<number> {
  if (parsed.help) {
    console.log(WORKER_CONNECT_HELP);
    return 0;
  }
  if (parsed.error) return failEarly(parsed.error, parsed.target, deps);
  const validationError = validateConnectArgs(parsed);
  if (validationError) return failEarly(validationError, parsed.target, deps);

  const workspace = resolveConnectWorkspace(parsed, deps);
  if ("error" in workspace) return failEarly(workspace.error, parsed.target, deps);
  const { workspaceDir, configPath, config } = workspace;
  ensureWorkspaceCodeState(workspaceDir);
  const runConnect = deps.runConnect ?? connectRelayTarget;

  if (parsed.target === "all") {
    return runAllConnectTargets(
      config,
      workspaceDir,
      configPath,
      deps,
      parsed.noWait,
      parsed.takeover,
    );
  }
  if (parsed.target === "sentry") {
    return runSentryConnectTarget({
      config,
      workspaceDir,
      parsed,
      deps,
      workspaceSuffix: workspaceSuffix(configPath),
    });
  }

  const target = parsed.target as RelayConnectTarget;
  const connectDeps = createWorkspaceConnectDeps(deps, workspaceDir, parsed, configPath);
  const outcomes: ConnectOutcome[] = [];
  connectDeps.onOutcome = (outcome) => outcomes.push(outcome);
  const errorsBefore = deps.sink?.errors.length ?? 0;

  const code =
    target === "github"
      ? await runGitHubConnectWithSignIn({
          flags: parsed,
          config,
          workspaceDir,
          connectDeps,
          deps: { openUrl: deps.openUrl, sleep: deps.sleep },
          pair: (pairDeps) => runGitHubConnectTargets(config, workspaceDir, runConnect, pairDeps),
        })
      : await runRelayTarget(target, parsed, config, workspaceDir, runConnect, connectDeps);
  if (deps.sink) {
    deps.sink.docs.push(
      buildTargetDocument({
        target,
        exitCode: code,
        outcomes,
        errorLines: deps.sink.errors.slice(errorsBefore),
        workspaceSuffix: workspaceSuffix(configPath),
        workerId: loadRelayState(workspaceDir)?.worker?.workerId,
        linearMode: (team) =>
          linearConnectMode(workspaceDir, team, {
            ...parsed,
            apiKey:
              parsed.apiKey ||
              outcomes.some((outcome) => outcome.kind === "linear_api_key_fallback"),
          }),
        jiraMode: (team) =>
          jiraConnectMode(workspaceDir, team, {
            ...parsed,
            apiToken:
              parsed.apiToken ||
              outcomes.some((outcome) => outcome.kind === "jira_api_token_fallback"),
          }),
      }),
    );
  }
  return code;
}

async function runRelayTarget(
  target: RelayConnectTarget,
  parsed: ParsedConnectArgs,
  config: WorkspaceConfig,
  workspaceDir: string,
  runConnect: typeof connectRelayTarget,
  connectDeps: WorkspaceRelayConnectDeps,
): Promise<number> {
  if (TRACKER_TARGETS.has(target)) {
    const teamEnv = resolveTrackerTeamEnv(config, workspaceDir, target, parsed.team);
    if ("error" in teamEnv) {
      console.error(`❌ ${teamEnv.error}`);
      return 1;
    }
    if (teamEnv.env) connectDeps.env = teamEnv.env;
    if (teamEnv.team) connectDeps.team = teamEnv.team;
  }

  if (target === "status") {
    return runStatusConnectTarget(config, workspaceDir, runConnect, connectDeps);
  }
  if (target === "gitlab") {
    return runGitLabConnectTargets(
      config,
      workspaceDir,
      parsed.disconnect,
      runConnect,
      connectDeps,
    );
  }
  return runConnect(target, connectDeps);
}
