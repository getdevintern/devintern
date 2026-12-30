/**
 * The worker wizard's tracker configuration: reuse the settings `devintern
 * init` or an earlier `worker init` saved, run that subset of `devintern
 * init` when there are none, ask them again when the query step goes back
 * here, and say when GitHub Issues live in another repository than the code.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, resolve } from "path";

import {
  createPromptAttempts,
  defaultProbe,
  parseEnvContent,
  resolveJiraAuth,
  resolveLinearAuth,
  withoutOAuthSatisfiedKeys,
} from "@devintern/task-trackers";
import { findProjectRoot } from "@devintern/utils";

import { TRACKER_CAPABILITIES } from "../trackers/capabilities";
import { trackerRepoNotice } from "../trackers/github/tracker-repo-notice";
import { trackerRequiredEnv } from "../trackers/manager";
import { writeSecretFile } from "../utils/secret-file";
import { loadWorkspaceConfig } from "../workspace/config";
import { gitHubSlugFromRemote } from "../workspace/env";
import { findWorkspaceRepoForCheckout } from "../workspace/manual-run";
import { resolveWorkspaceDir, workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import type { GitHubCliToken } from "./github-cli-token";
import { originGitHubSlug } from "./worker-init-github-token";
import { chooseLinearCredential, reauthorizeLinear } from "./linear-credential-prompt";
import type { LinearWizardConnect } from "./linear-credential-prompt";
import { askJiraCredential, reauthorizeJira } from "./jira-credential-prompt";
import type { JiraWizardConnect } from "./jira-credential-prompt";
import { saveTrackerUpdates } from "./tracker-env-update";
import { TRACKER_SETUP } from "./scaffold";
import { jiraWizardConnect } from "./worker-init-jira";
import { githubWizardConnect } from "./worker-init-github-signin";
import { linearWizardConnect } from "./worker-init-linear";
import type { LogFn, PromptFn } from "./worker-init-policy";
import type { PromptRun } from "./worker-init-run";
import { runTrackerSetup, updateTrackerCredentials } from "./wizard";
import type { GitHubWizardConnect } from "./github-credential-prompt";
import { checkGitHubIssues } from "./github-repository-prompt";

/** How often one wizard run may go back from the query step to the tracker step. */
export const MAX_TRACKER_REVISITS = 3;

export function trackerDisplayName(tracker: string): string {
  return TRACKER_CAPABILITIES[tracker]?.displayName ?? tracker;
}

/**
 * The query step could not run the query because of the credentials or
 * repository access: go back to the tracker step, or keep the query and fix
 * the settings by hand. Not offered again after {@link MAX_TRACKER_REVISITS}.
 *
 * @returns true to go back
 */
export async function askBackToTracker(run: PromptRun): Promise<boolean> {
  if ((run.trackerRevisits ?? 0) >= MAX_TRACKER_REVISITS) return false;
  const reject = createPromptAttempts("query step choice");
  for (;;) {
    const answer = (await run.prompt("[b]ack to the tracker step / [k]eep and fix later [b]: "))
      .trim()
      .toLowerCase();
    if (answer === "" || answer === "b" || answer === "back") {
      run.trackerRevisits = (run.trackerRevisits ?? 0) + 1;
      return true;
    }
    if (answer === "k" || answer === "keep") return false;
    run.log(`❌ Invalid choice: '${answer}'. Enter b or k.`);
    reject("No valid choice; enter b (back to the tracker step) or k (keep and fix later)");
  }
}

/**
 * The tracker step again, after the query step went back: ask the current
 * tracker's settings with the saved values as Enter defaults, validate them,
 * update the workspace `.env`, and apply them to this process so the next
 * dry run uses them. When other repositories or teams read that `.env`, say
 * so first and ask before replacing a value they rely on.
 */
export async function reconfigureTracker(run: PromptRun): Promise<boolean> {
  run.log(`   Update the ${run.trackerName} settings; press Enter to keep a value.`);
  if (run.deps.reconfigureTracker) {
    return run.deps.reconfigureTracker({
      cwd: run.cwd,
      trackerType: run.trackerType,
      workspaceDir: run.workspaceDir,
      prompt: run.prompt,
      promptSecret: run.promptSecret,
      log: run.log,
    });
  }
  const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
  const envPath = workspaceEnvPath(workspaceDir);
  if (run.trackerType === "linear" && (await reconnectLinear(run, envPath))) return true;
  if (run.trackerType === "jira" && (await reconnectJira(run, envPath))) return true;
  const sharedBy = sharedEnvUsers(workspaceDir);
  if (sharedBy) {
    run.log(`   ⚠️  ${envPath} is shared by ${sharedBy}: a change here applies to all of them.`);
  }
  const values = await updateTrackerCredentials({
    trackerId: run.trackerType,
    envPath,
    cwd: run.cwd,
    prompt: run.prompt,
    promptSecret: run.promptSecret,
    log: run.log,
    probe: run.deps.trackerProbe ?? defaultProbe,
    ...(run.deps.githubCliToken ? { githubCliToken: run.deps.githubCliToken } : {}),
    github: githubWizardConnect(run),
    // The worker's own GitHub-token step offers the PR token.
    offerPrToken: false,
    customize: run.deps.customize,
    ...(sharedBy
      ? { confirmOverwrite: (keys: string[]) => confirmSharedOverwrite(run, keys, sharedBy) }
      : {}),
  });
  // The new values must win over the ones applied earlier in this run.
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  return true;
}

/**
 * Going back with Linear on OAuth, or with no credential at all: authorize
 * again, or offer the two ways to connect.
 *
 * @returns false when Linear uses an API key, which the normal prompts update
 */
async function reconnectLinear(run: PromptRun, envPath: string): Promise<boolean> {
  const linear = linearWizardConnect(run);
  // Any OAuth connection, revoked ones included: it wins over a pasted key.
  const connection = linear.connection();
  if (connection) {
    await reauthorizeLinear(linear, connection, run);
    return true;
  }
  const saved = existsSync(envPath) ? parseEnvContent(readFileSync(envPath, "utf8")) : {};
  if (saved.LINEAR_API_KEY || process.env.LINEAR_API_KEY) return false;
  await ensureLinearCredential(linear, envPath, run);
  return true;
}

/**
 * Going back with Jira on OAuth, or with no credential at all: authorize
 * again, or offer the two ways to connect.
 *
 * @returns false when Jira uses an API token, which the normal prompts update
 */
async function reconnectJira(run: PromptRun, envPath: string): Promise<boolean> {
  const jira = jiraWizardConnect(run);
  // Any OAuth connection, revoked ones included: it wins over a pasted token.
  const connection = jira.connection();
  if (connection) {
    await reauthorizeJira(jira, connection, run);
    return true;
  }
  const saved = existsSync(envPath) ? parseEnvContent(readFileSync(envPath, "utf8")) : {};
  if (saved.JIRA_API_TOKEN || process.env.JIRA_API_TOKEN) return false;
  await ensureJiraCredential(jira, envPath, run);
  return true;
}

/**
 * A saved Jira setup without a credential (an unfinished connect, or
 * `--non-interactive` waiting for one): connect it now, or save a token.
 * Jira `[[teams]]` each have their own credential, and a workspace-wide one
 * added here would change which they use: the readiness checks cover them.
 */
async function ensureJiraCredential(
  jira: JiraWizardConnect | undefined,
  envPath: string,
  io: { cwd: string; prompt: PromptFn; promptSecret: PromptFn; log: LogFn },
): Promise<void> {
  if (!jira) return;
  const workspaceDir = dirname(envPath);
  if (hasTeams(workspaceDir, "jira")) {
    io.log("   Jira connects per [[teams]] entry; `devintern worker doctor` checks each one.");
    return;
  }
  const auth = resolveJiraAuth(authEnv(workspaceDir));
  if (auth && !(auth.kind === "oauth" && auth.credential.needsReauth)) return;
  const saved = existsSync(envPath) ? parseEnvContent(readFileSync(envPath, "utf8")) : {};
  const values: Record<string, string> = {};
  if (saved.JIRA_BASE_URL) values.JIRA_BASE_URL = saved.JIRA_BASE_URL;
  if (await askJiraCredential(jira, io, TRACKER_SETUP.jira!, values)) {
    if (Object.keys(values).length === 0) return;
    const original = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    const settings = { envPath, log: io.log };
    Object.assign(
      process.env,
      await saveTrackerUpdates(settings, original, values, { ...saved, ...values }),
    );
    return;
  }
  const updated = await updateTrackerCredentials({
    trackerId: "jira",
    envPath,
    cwd: io.cwd,
    prompt: io.prompt,
    promptSecret: io.promptSecret,
    log: io.log,
    probe: defaultProbe,
    offerPrToken: false,
  });
  Object.assign(process.env, updated);
}

/**
 * A saved Linear setup without a credential (an unfinished connect, or
 * `--non-interactive` waiting for one): connect it now, or save a pasted key.
 * Linear `[[teams]]` each have their own credential, and a workspace-wide one
 * added here would change which they use: the readiness checks cover them.
 */
async function ensureLinearCredential(
  linear: LinearWizardConnect | undefined,
  envPath: string,
  io: { cwd: string; prompt: PromptFn; promptSecret: PromptFn; log: LogFn },
): Promise<void> {
  if (!linear) return;
  if (hasLinearTeams(dirname(envPath))) {
    io.log("   Linear connects per [[teams]] entry; `devintern worker doctor` checks each one.");
    return;
  }
  const auth = resolveLinearAuth(authEnv(dirname(envPath)));
  if (auth && !(auth.kind === "oauth" && auth.credential.needsReauth)) return;
  if ((await chooseLinearCredential(linear, io.prompt, io.log)) !== "api-key") return;
  const values = await updateTrackerCredentials({
    trackerId: "linear",
    envPath,
    cwd: io.cwd,
    prompt: io.prompt,
    promptSecret: io.promptSecret,
    log: io.log,
    probe: defaultProbe,
    offerPrToken: false,
  });
  Object.assign(process.env, values);
}

function authEnv(workspaceDir: string): Record<string, string | undefined> {
  return { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir };
}

function hasLinearTeams(workspaceDir: string): boolean {
  return hasTeams(workspaceDir, "linear");
}

function hasTeams(workspaceDir: string, tracker: string): boolean {
  const configPath = workspaceConfigPath(workspaceDir);
  try {
    if (!existsSync(configPath)) return false;
    return loadWorkspaceConfig(configPath).teams.some((team) => team.tracker === tracker);
  } catch {
    // An unreadable workspace is reported by the workspace step.
    return false;
  }
}

/**
 * Who else reads the workspace `.env` besides this checkout: "3 repositories
 * and 1 team", or null when this is the only repository and there are no teams.
 */
function sharedEnvUsers(workspaceDir: string): string | null {
  const configPath = workspaceConfigPath(workspaceDir);
  let repos = 0;
  let teams = 0;
  try {
    if (!existsSync(configPath)) return null;
    const config = loadWorkspaceConfig(configPath);
    repos = config.repos.length;
    teams = config.teams.length;
  } catch {
    // An unreadable workspace is reported by the workspace step.
    return null;
  }
  if (repos <= 1 && teams === 0) return null;
  const parts = [`${repos} ${repos === 1 ? "repository" : "repositories"}`];
  if (teams > 0) parts.push(`${teams} ${teams === 1 ? "team" : "teams"}`);
  return parts.join(" and ");
}

async function confirmSharedOverwrite(
  run: PromptRun,
  keys: string[],
  sharedBy: string,
): Promise<boolean> {
  const answer = (await run.prompt(`Replace ${keys.join(", ")} for all ${sharedBy}? [Y/n]: `))
    .trim()
    .toLowerCase();
  if (answer === "" || answer === "y" || answer === "yes") return true;
  run.log("   Kept the saved values.");
  return false;
}

/**
 * GitHub Issues in a repository other than this checkout and the
 * workspace's repositories: a legitimate split, or a typo in GITHUB_REPO.
 * Say which repository tickets come from and which gets the PRs.
 */
export async function noteTrackerRepo(run: PromptRun): Promise<void> {
  if (run.trackerType !== "github") return;
  const prRepos: (string | null)[] = [];
  try {
    prRepos.push(await originGitHubSlug(run.cwd));
  } catch {
    // No origin: the workspace's repositories still count.
  }
  try {
    const configPath = workspaceConfigPath(run.workspaceDir || resolveWorkspaceDir());
    if (existsSync(configPath)) {
      for (const repo of loadWorkspaceConfig(configPath).repos) {
        prRepos.push(gitHubSlugFromRemote(repo.remote));
      }
    }
  } catch {
    // An unreadable workspace is reported by the workspace step.
  }
  const notice = trackerRepoNotice(process.env.GITHUB_REPO, prRepos);
  if (notice) {
    run.log(`ℹ️  ${notice}. That is fine if intended; otherwise fix GITHUB_REPO.`);
  }
}

function applyEnvFile(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) {
    return {};
  }
  const env = parseEnvContent(readFileSync(envPath, "utf8"));
  for (const [key, value] of Object.entries(env)) {
    // Match dotenv's normal precedence: an explicit shell value wins.
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return env;
}

/**
 * Whether a tracker named in `[defaults].tracker` has what it needs in the
 * workspace `.env` or the environment. Linear can be connected with OAuth
 * next, and so can Jira Cloud when no API token is given.
 */
function hasWorkspaceCredentials(tracker: string, shared: Record<string, string>): boolean {
  const has = (key: string) => Boolean(shared[key] || process.env[key]);
  if (tracker === "linear") return true;
  if (tracker === "jira" && !has("JIRA_API_TOKEN") && !has("JIRA_EMAIL")) return true;
  const missing = withoutOAuthSatisfiedKeys(
    tracker,
    trackerRequiredEnv(tracker).filter((key) => !has(key)),
    { DEVINTERN_WORKSPACE_DIR: resolveWorkspaceDir() },
  );
  return missing.length === 0;
}

/**
 * A tracker the workspace already names: Linear and Jira may still lack a
 * credential. `devintern init` may have saved a key or token for this checkout
 * only; a stored OAuth connection wins, and `[[teams]]` keep their own.
 */
async function ensureSavedCredential(
  tracker: string,
  io: { cwd: string; prompt: PromptFn; promptSecret: PromptFn; log: LogFn },
  connect: { linear?: LinearWizardConnect; jira?: JiraWizardConnect },
): Promise<void> {
  if (tracker !== "linear" && tracker !== "jira") return;
  const workspaceDir = resolveWorkspaceDir();
  const envPath = workspaceEnvPath(workspaceDir);
  const resolveAuth = tracker === "linear" ? resolveLinearAuth : resolveJiraAuth;
  if (!hasTeams(workspaceDir, tracker) && !resolveAuth(authEnv(workspaceDir))) {
    await reuseCheckoutTrackerEnv(io.cwd, workspaceDir, envPath, io.log, tracker);
  }
  if (tracker === "linear") await ensureLinearCredential(connect.linear, envPath, io);
  else await ensureJiraCredential(connect.jira, envPath, io);
}

export async function defaultEnsureTracker(
  cwd: string,
  prompt: PromptFn,
  promptSecret: PromptFn,
  log: LogFn,
  options: {
    githubCliToken?: () => GitHubCliToken | null;
    /** Offer "Try it on this repo first" with this tasks folder; `onChosen` runs when picked. */
    tryMode?: { folder: string; onChosen: () => void };
    /** Offer "Connect with Linear" when the tracker is Linear. */
    linear?: LinearWizardConnect;
    /** Offer "Connect with Atlassian" when the tracker is Jira Cloud. */
    jira?: JiraWizardConnect;
    /** Offer "Sign in with GitHub" when the tracker is GitHub Issues. */
    github?: GitHubWizardConnect;
    /** Ask the optional GitHub questions too (`--customize`). */
    customize?: boolean;
  } = {},
): Promise<string | null> {
  const { githubCliToken, tryMode, linear, jira, github } = options;
  const saved = async (tracker: string): Promise<string> => {
    await ensureSavedCredential(tracker, { cwd, prompt, promptSecret, log }, { linear, jira });
    return tracker;
  };
  // A legacy checkout `.env` is reused once; `add-repo` merges it into the
  // workspace env in the next step.
  const projectRoot = findProjectRoot({ startDir: cwd });
  const legacyEnvPath = resolve(projectRoot, ".devintern-code", ".env");
  if (existsSync(legacyEnvPath)) {
    const env = applyEnvFile(legacyEnvPath);
    return (env.TASK_TRACKER || process.env.TASK_TRACKER || "jira").toLowerCase();
  }

  // An existing workspace that already names a tracker needs no setup.
  const sharedEnvPath = workspaceEnvPath(resolveWorkspaceDir());
  const shared = applyEnvFile(sharedEnvPath);
  if (shared.TASK_TRACKER) return saved(shared.TASK_TRACKER.toLowerCase());

  // `worker init --non-interactive` records the tracker in `[defaults].tracker`
  // (workspace.toml is the source of truth) and its credentials in the workspace
  // `.env`, without TASK_TRACKER. Treat that pair as configured.
  const workspaceDir = resolveWorkspaceDir();
  const configPath = workspaceConfigPath(workspaceDir);
  const configured = existsSync(configPath) ? loadWorkspaceConfig(configPath).defaults.tracker : "";
  if (configured && hasWorkspaceCredentials(configured, shared)) {
    log(`   Using ${configured} from ${configPath}`);
    // The later steps (query dry run, readiness) build their client from this.
    process.env.TASK_TRACKER ??= configured.toLowerCase();
    return saved(configured.toLowerCase());
  }

  // `devintern init` saved this checkout's tracker in its own env file
  // (`~/.devintern/env/<repo>.env`). The worker polls with the workspace
  // `.env`, so copy those settings there instead of asking for them again.
  const reused = await reuseCheckoutTrackerEnv(cwd, workspaceDir, sharedEnvPath, log);
  if (reused) return saved(reused);

  log("   No tracker config yet — running that subset of `devintern init`.");
  const originSlug = await originGitHubSlug(cwd);
  const result = await runTrackerSetup(prompt, log, defaultProbe, cwd, {
    promptSecret,
    envLabel: sharedEnvPath,
    stepDefaults: originSlug ? { GITHUB_REPO: originSlug } : undefined,
    checkGitHubIssues,
    customize: options.customize,
    // The worker's own GitHub-token step offers this after the workspace is
    // known, so a declined offer is not repeated here.
    offerPrToken: false,
    ...(githubCliToken ? { githubCliToken } : {}),
    ...(tryMode ? { tryMode: { folder: tryMode.folder } } : {}),
    ...(linear ? { linear } : {}),
    ...(jira ? { jira } : {}),
    ...(github ? { github } : {}),
    writeEnv: async (envContent) => {
      mergeIntoSharedEnv(sharedEnvPath, envContent, log);
      return sharedEnvPath;
    },
  });
  if (!result) {
    return null;
  }
  applyEnvFile(sharedEnvPath);
  if (result.trial) tryMode?.onChosen();
  return result.trackerId;
}

/**
 * Reuse the tracker settings `devintern init` saved for the checkout at `cwd`
 * (its `[[repos]]` entry's `env_file`): when they name a tracker and hold its
 * required keys, merge them into the workspace `.env` and apply them.
 * `only` limits the reuse to that tracker.
 *
 * @returns The tracker id, or null when the checkout has no usable settings
 */
async function reuseCheckoutTrackerEnv(
  cwd: string,
  workspaceDir: string,
  sharedEnvPath: string,
  log: LogFn,
  only?: string,
): Promise<string | null> {
  let envFile: string | undefined;
  try {
    envFile = (await findWorkspaceRepoForCheckout({ cwd, workspaceDir }))?.repo.envFile;
  } catch {
    return null;
  }
  if (!envFile) return null;
  const envPath = resolve(workspaceDir, envFile);
  if (!existsSync(envPath)) return null;
  const content = readFileSync(envPath, "utf8");
  const env = parseEnvContent(content);
  const tracker = env.TASK_TRACKER?.toLowerCase();
  if (!tracker || (only && tracker !== only)) return null;
  const missing = withoutOAuthSatisfiedKeys(
    tracker,
    trackerRequiredEnv(tracker).filter((key) => !env[key]),
    { ...env, DEVINTERN_WORKSPACE_DIR: workspaceDir },
  );
  if (missing.length > 0) return null;
  log(`   Using ${trackerDisplayName(tracker)} from ${envPath} (saved by \`devintern init\`).`);
  mergeIntoSharedEnv(sharedEnvPath, content, log);
  applyEnvFile(sharedEnvPath);
  return tracker;
}

/**
 * Merge wizard output into the workspace's shared `.env`: keys it lacks are
 * appended; keys it already has are kept (other repos rely on them) and a
 * differing value is reported instead of overwritten.
 */
function mergeIntoSharedEnv(envPath: string, envContent: string, log: LogFn): void {
  const incoming = parseEnvContent(envContent);
  const existingText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const existing = parseEnvContent(existingText);
  const additions: string[] = [];
  const differing: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (!(key in existing)) additions.push(`${key}=${value}`);
    else if (existing[key] !== value) differing.push(key);
  }
  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
  const separator = existingText === "" || existingText.endsWith("\n") ? "" : "\n";
  writeSecretFile(
    envPath,
    existingText + separator + additions.map((line) => `${line}\n`).join(""),
  );
  log(`   Saved tracker settings to ${envPath}`);
  if (differing.length > 0) {
    log(
      `   ⚠️  Kept the existing values for: ${differing.join(", ")} (edit ${envPath} to change them).`,
    );
  }
}
