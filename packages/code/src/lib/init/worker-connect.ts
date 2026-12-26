/** Workspace-only `devintern worker connect` orchestration. */

import { existsSync } from "fs";
import { dirname, resolve } from "path";
import { writeStderr, writeStdout } from "../cli/stdio";

import { workerLoginCommandFor } from "../account/worker-pilot";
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
import { jiraConnectMode } from "../relay/jira-oauth";
import { linearConnectMode } from "../relay/linear-oauth";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { buildTeamEnv, parseEnvFile } from "../workspace/env";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import { TRACKER_TARGETS, parseConnectArgs } from "./worker-connect-args";
import type { ParsedConnectArgs } from "./worker-connect-args";
import {
  buildConnectDocument,
  buildTargetDocument,
  exitCodeForResult,
} from "./worker-connect-json";
import type { ConnectJsonDocument, ConnectTargetJson } from "./worker-connect-json";
import { WORKER_CONNECT_HELP } from "./worker-connect-help";
import { runDatadogConnectTarget } from "./worker-connect-datadog";
import { runGitHubConnectWithSignIn } from "./worker-connect-github";
import {
  unverifiedWorkspaceRelayRepos,
  workspaceGitLabRelayProjects,
  workspaceRelayRepos,
} from "./worker-connect-repos";
import { runSentryConnectTarget } from "./worker-connect-sentry";
import { validateConnectArgs } from "./worker-connect-validation";
import type { DatadogValidationOptions } from "./worker-datadog-setup";
import type { SentrySetupPromptFn, SentryValidationOptions } from "./worker-sentry-setup";

export { WORKER_CONNECT_TARGETS, parseConnectArgs } from "./worker-connect-args";
export type { ParsedConnectArgs } from "./worker-connect-args";
export {
  unverifiedWorkspaceRelayRepos,
  workspaceGitLabRelayProjects,
  workspaceRelayRepos,
} from "./worker-connect-repos";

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
  validateDatadog?: (options: DatadogValidationOptions) => Promise<number>;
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
  /** Credential environment for the Sentry and Datadog token flows (tests); defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

/** Documents and error lines gathered during a `--json` run. */
export interface JsonSink {
  docs: ConnectTargetJson[];
  errors: string[];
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
  { workspaceDir, configPath, config }: ConnectWorkspace,
  parsed: ParsedConnectArgs,
  deps: WorkerConnectCommandDeps,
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
  const takeoverArgs = parsed.takeover ? ["--takeover"] : [];
  if (workspaceRelayRepos(config).length > 0) {
    const githubArgs = parsed.noWait ? ["github", "--no-wait"] : ["github"];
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
    return runAllConnectTargets(workspace, parsed, deps);
  }
  if (parsed.target === "sentry" || parsed.target === "datadog") {
    const run = parsed.target === "sentry" ? runSentryConnectTarget : runDatadogConnectTarget;
    return run({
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
      : await runRelayTarget(target, parsed, workspace, runConnect, connectDeps);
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
  { workspaceDir, config }: ConnectWorkspace,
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
