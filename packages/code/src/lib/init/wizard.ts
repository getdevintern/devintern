/**
 * Interactive `devintern init` wizard: pick a tracker, paste tokens with a
 * deep link to each provider's token-creation page, validate the connection,
 * then register the checkout in `~/.devintern` with its own env file.
 *
 * Prompt-loop mechanics and credential probes live in
 * `@devintern/task-trackers` (shared with `devpm init`); this module wires
 * them to the code package's step tables and scaffold.
 *
 * Runs only in interactive terminals; `devintern init --yes` (or piped stdin)
 * falls back to the non-interactive template scaffold.
 */

import { existsSync, readFileSync } from "fs";
import { isAbsolute, join, resolve } from "path";
import { listInstalledHarnesses, resolveHarness } from "@devintern/agent-harness";
import {
  createDefaultSupabaseAuthConfig,
  getAuthenticatedUser,
  isLoginSkipped,
  login,
  resolveLogin,
} from "@devintern/auth";
import type { SupabaseAuthConfig } from "@devintern/auth";
import {
  MAX_PROMPT_ATTEMPTS,
  PROBE_TIMEOUT_MS,
  condenseMessage,
  createPromptAttempts,
  defaultProbe,
  describeGitHubTokenProblem,
  extractExistingTrackerConfig,
  isInteractive,
  parseEnvContent,
  promptForTracker,
  promptReuseExistingConfig,
  promptSteps,
  validateConnection,
  withTimeout,
} from "@devintern/task-trackers";
import { findProjectRoot, upsertEnvVars } from "@devintern/utils";
import { signInCommand, workerLoginCommandFor } from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import { resolveWizardPrompts } from "../cli/prompt-session";
import type { PromptSession } from "../cli/prompt-session";
import { resolveProjectConfigDir } from "../config/config-dir";
import type { SetupSignInStatus, SetupSource } from "../observability/analytics";
import {
  trackFunnelStep,
  trackSetupCompleted,
  trackSetupFailed,
  trackSetupStarted,
} from "../observability/analytics";
import {
  GITHUB_PR_DOCS,
  GITHUB_PR_TOKEN_STEP,
  TRACKER_DOCS,
  TRACKER_SETUP,
  renderEnvFile,
} from "./scaffold";
import type { EnvPromptStep } from "./scaffold";
import { collectReadinessChecks, renderReadinessReport } from "../observability/readiness";
import type { ReadinessCheck } from "../observability/readiness";
import { describeGitHubCliToken, readGitHubCliToken } from "./github-cli-token";
import { defaultTrackerChoice } from "./default-tracker";
import { reuseExportedGitHubToken, withExportedGitLabToken } from "./exported-token";
import { TRY_TRACKER_ID, TRY_TRACKER_LABEL } from "./try-mode";
import { DEFAULT_MARKDOWN_TASKS_DIR, createMarkdownTasksDir } from "./markdown-tasks-dir";
import type { GitHubCliToken } from "./github-cli-token";
import { askLinearTeamKey, chooseLinearCredential } from "./linear-credential-prompt";
import type { LinearWizardConnect } from "./linear-credential-prompt";
import { askGitHubCredential } from "./github-credential-prompt";
import type { GitHubWizardConnect } from "./github-credential-prompt";
import { askJiraCredential } from "./jira-credential-prompt";
import type { JiraWizardConnect } from "./jira-credential-prompt";
import { TRACKER_CAPABILITIES } from "../trackers/capabilities";
import { gitHubSlugFromRemote } from "../workspace/env";
import { workspaceCodeStateDir, workspaceConfigPath } from "../workspace/paths";
import { findWorkspaceRepoForCheckout } from "../workspace/manual-run";
import { readOriginRemote, registerManualCheckout } from "../workspace/register-checkout";
import { writeSecretFile } from "../utils/secret-file";
import { saveTrackerUpdates } from "./tracker-env-update";

export { isInteractive };

type PromptFn = (question: string) => Promise<string>;
type LogFn = (message: string) => void;
type ProbeFn = (trackerId: string, env: Record<string, string>) => Promise<void>;

export interface InitWizardUserLike {
  id: string;
  email: string | null;
}

export interface InitWizardDeps {
  /** Reads one line of user input; defaults to node:readline over stdin. */
  prompt?: PromptFn;
  /** Reads a token without echoing it; defaults to `prompt` when `prompt` is injected. */
  promptSecret?: PromptFn;
  /** Credential probe; defaults to a cheap authenticated API call per tracker. */
  probe?: ProbeFn;
  /** Working directory; defaults to `process.cwd()`. */
  cwd?: string;
  log?: (message: string) => void;
  /** Session lookup override; defaults to a real local Supabase session read. */
  getUser?: () => Promise<InitWizardUserLike | null>;
  /**
   * Interactive sign-in override; defaults to the full `devintern login`
   * flow (provider picker + browser callback, Enter skips the wait).
   */
  signIn?: () => Promise<InitWizardUserLike | null>;
  /** Installed agent CLIs; defaults to PATH probing of every harness. */
  listInstalledAgents?: () => Array<{ name: string; displayName: string }>;
  /** Reads a signed-in GitHub CLI token; defaults to `gh auth token` (tests inject null). */
  githubCliToken?: () => GitHubCliToken | null;
  /**
   * Which entry point opened the wizard — `init` command or the first-run
   * rescue offer — recorded on setup analytics events.
   */
  source?: SetupSource;
}

/** Where init wrote this checkout's configuration. */
export interface InitTarget {
  /** Env file holding the tracker credentials and agent settings. */
  envPath: string;
  /** Workspace home when the checkout was registered in the workspace. */
  workspaceDir?: string;
}

/** Supabase auth config matching what the CLI uses at runtime. */
function wizardSupabaseConfig(cwd: string, target?: InitTarget): SupabaseAuthConfig {
  const stateDir = target?.workspaceDir
    ? workspaceCodeStateDir(target.workspaceDir)
    : resolveProjectConfigDir(cwd);
  return createDefaultSupabaseAuthConfig(join(stateDir, ".auth-session.json"));
}

/**
 * Post-scaffold onboarding: detect the agent CLI, offer inline sign-in, and
 * finish with a readiness checklist so the first `devintern TASK-KEY` cannot
 * fail on something init could have caught.
 *
 * @returns The sign-in outcome and readiness checks (when collectible) for
 *   the setup analytics event
 */
async function runPostSetup(
  cwd: string,
  session: Pick<PromptSession, "prompt" | "guard">,
  log: (message: string) => void,
  deps: InitWizardDeps,
  target: InitTarget,
): Promise<{ signedIn: SetupSignInStatus; checks?: ReadinessCheck[] }> {
  const { prompt } = session;
  // Agent CLI availability
  const agents =
    deps.listInstalledAgents?.() ??
    listInstalledHarnesses().map((h) => ({ name: h.name, displayName: h.displayName }));
  if (agents.length === 0) {
    log("\n🤖 No AI agent CLI found on your PATH.");
    log(`   Install one (e.g. Claude Code), or set AGENT_CLI_PATH in ${target.envPath}.`);
  } else {
    const defaultAgent = resolveHarness({ warnDeprecated: false }).harness;
    const names = agents.map((a) => a.displayName).join(", ");
    log(
      `\n🤖 Agent CLIs detected: ${names}. Default: ${defaultAgent.displayName} ` +
        `(change with AGENT_HARNESS in ${target.envPath}).`,
    );
  }

  // Inline sign-in offer
  const supabaseConfig = wizardSupabaseConfig(cwd, target);
  const getUser = deps.getUser ?? (() => getAuthenticatedUser(supabaseConfig));
  let user: InitWizardUserLike | null = null;
  try {
    user = await getUser();
  } catch {
    user = null;
  }
  let signedIn: SetupSignInStatus = "skipped";
  if (user) void trackFunnelStep("sign_in", { result: "passed", signedIn: "success" });
  const later = signInCommand(
    target.workspaceDir
      ? workerLoginCommandFor(workspaceConfigPath(target.workspaceDir))
      : undefined,
  );
  if (!user) {
    const answer = await prompt(
      "\nSign in to DevIntern now? Enables worker connect and license entitlements. [Y/n] ",
    );
    if (answer.trim().toLowerCase() === "n") {
      void trackFunnelStep("sign_in", { result: "skipped", signedIn: "skipped" });
    } else {
      void trackFunnelStep("sign_in", { result: "started" });
      const signIn =
        deps.signIn ??
        (async () => {
          const resolved = await resolveLogin(process.argv);
          return login(supabaseConfig, resolved, { skipCommand: later });
        });
      try {
        const signedUp = await session.guard(signIn());
        if (signedUp) {
          log(`✅ Signed in as ${signedUp.email || signedUp.id}`);
          signedIn = "success";
          void trackFunnelStep("sign_in", { result: "passed", signedIn });
        } else {
          signedIn = "failed";
          void trackFunnelStep("sign_in", { result: "failed", signedIn });
          log(`⚠️  Sign-in did not complete — run \`${later}\` before using those features.`);
        }
      } catch (error) {
        // Closed input stops the whole wizard, not just the sign-in step.
        if (isPromptAbort(error)) {
          log(
            `\n⏸️  Setup stopped at sign-in. Your tracker settings are saved in ${target.envPath}.`,
          );
          log(`   Sign in later with \`${later}\`; \`devintern doctor\` checks the rest.`);
          throw error;
        }
        if (isLoginSkipped(error)) {
          log(`⏭️  Sign-in skipped. Sign in later with \`${later}\`.`);
          void trackFunnelStep("sign_in", { result: "skipped", signedIn });
        } else {
          signedIn = "failed";
          void trackFunnelStep("sign_in", { result: "failed", signedIn });
          log(
            `⚠️  Sign-in failed: ${error instanceof Error ? error.message : error}\n` +
              `   Run \`${later}\` before using worker connect or licensed features.`,
          );
        }
      }
    }
  } else {
    log(`✅ Signed in as ${user.email || user.id}`);
    signedIn = "success";
  }

  // Readiness checklist over the freshly written configuration
  let checks: ReadinessCheck[] | undefined;
  try {
    const envPath = target.envPath;
    const envRecord = parseEnvContent(readFileSync(envPath, "utf8"));
    checks = await collectReadinessChecks({
      env: { ...process.env, ...envRecord },
      envPath,
    });
    const report = renderReadinessReport(checks);
    log("\n📋 Readiness:");
    for (const line of report.lines) {
      log(`   ${line}`);
    }
  } catch {
    // Summary is best-effort; never fail init over it.
  }
  return { signedIn, checks };
}

/** Run the interactive init wizard end to end. */
export async function runInitWizard(deps: InitWizardDeps = {}): Promise<void> {
  const cwd = deps.cwd ?? process.cwd();
  const log = deps.log ?? console.log;
  const probe = deps.probe ?? defaultProbe;

  log("🚀 Initializing @getdevintern/code for this project...");

  // Re-running init on a registered checkout edits its env file instead
  // (`devintern init` routes there); never prompt for a second registration.
  const registered = await findWorkspaceRepoForCheckout({ cwd });
  if (registered) {
    log(`ℹ️  This checkout is already registered as "${registered.repo.name}".`);
    log("   Run `devintern init` in a terminal to update its settings.");
    return;
  }

  const session = await resolveWizardPrompts(deps);
  const { prompt, promptSecret } = session;

  // The checkout is registered in the workspace as a manual-only repo (by its
  // origin, or by its directory when it has no recognised remote).
  let workspaceDir = "";
  const writeEnv = async (envContent: string): Promise<string | null> => {
    const registered = await registerManualCheckout(cwd, envContent, log);
    if (!registered.ok) {
      log(`❌ ${registered.error}`);
      return null;
    }
    workspaceDir = registered.workspaceDir;
    return registered.envPath;
  };

  try {
    trackSetupStarted(deps.source ?? "init");
    const origin = await readOriginRemote(cwd);
    const originSlug = origin ? gitHubSlugFromRemote(origin) : null;
    const result = await runTrackerSetup(prompt, log, probe, cwd, {
      writeEnv,
      promptSecret,
      stepDefaults: originSlug ? { GITHUB_REPO: originSlug } : undefined,
      ...(deps.githubCliToken ? { githubCliToken: deps.githubCliToken } : {}),
    });
    if (!result) {
      trackSetupFailed("scaffold_refused");
      return;
    }
    const target: InitTarget = { envPath: result.envPath, workspaceDir };

    const postSetup = await runPostSetup(cwd, session, log, deps, target);
    trackSetupCompleted({
      tracker: result.trackerId,
      signedIn: postSetup.signedIn,
      checks: postSetup.checks,
    });

    log("\n🎉 Project initialized successfully!");
    log("\n📝 Next steps:");
    if (result.trackerId === "markdown") {
      const tasksDir = result.values.MARKDOWN_TASKS_DIR ?? DEFAULT_MARKDOWN_TASKS_DIR;
      log(`   1. Add a task file to ${tasksDir}, e.g. TASK-1.md`);
      log("   2. Run 'devintern TASK-1' to start working on it");
    } else {
      log(`   1. Review ${target.envPath} (credentials were written there)`);
      log(
        `   2. Optionally add [trackers] status names to ${join(workspaceDir, "workspace.toml")}`,
      );
      log("   3. Run 'devintern <TASK-KEY>' to start working on tasks");
    }
  } finally {
    session.close();
  }
}

/**
 * Save `MARKDOWN_TASKS_DIR` as an absolute path. The worker service runs from
 * the workspace directory and each task from its checkout, so a relative
 * folder would point somewhere different for each of them; resolve it from
 * where the user ran setup, which is what they meant. A folder that does not
 * exist yet is created, so the worker's query check finds it.
 */
export function absolutizeMarkdownTasksDir(
  values: Record<string, string>,
  cwd: string,
  log: LogFn,
): void {
  const dir = values.MARKDOWN_TASKS_DIR;
  if (!dir) return;
  const absolute = isAbsolute(dir) ? dir : resolve(cwd, dir);
  values.MARKDOWN_TASKS_DIR = absolute;
  if (absolute !== dir) log(`   Saved as the absolute path ${absolute}`);
  const created = createMarkdownTasksDir(absolute);
  if (created.status === "created") {
    log(`   📁 Created ${absolute} for your task files.`);
  } else if (created.status === "failed") {
    log(`   ℹ️  ${absolute} does not exist yet: create it and add your task files there.`);
  }
}

/** Outcome of offering a signed-in `gh` token: absent, declined, rejected, or accepted. */
export type GitHubCliTokenOffer =
  | { status: "accepted"; token: string; session: GitHubCliToken }
  | { status: "declined" }
  | { status: "rejected"; reason: string }
  | { status: "unavailable" };

/**
 * Offer a signed-in GitHub CLI token in place of pasting one.
 *
 * The token is probed with the same tracker probe as a pasted token (repo
 * access when a repository is known) before the offer, so a token the API
 * rejects is never written to any env file. The result separates a declined
 * offer from a rejected token so callers can fall back to the normal prompt
 * only when the user did not want the token.
 */
export async function offerGitHubCliToken(options: {
  token: GitHubCliToken | null;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
  repoSlug?: string;
}): Promise<GitHubCliTokenOffer> {
  const { token, prompt, log, probe, repoSlug } = options;
  if (!token) return { status: "unavailable" };
  const env: Record<string, string> = { GITHUB_TOKEN: token.token };
  if (repoSlug) env.GITHUB_REPO = repoSlug;
  try {
    await withTimeout(probe("github", env), PROBE_TIMEOUT_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const problem = describeGitHubTokenProblem(message, repoSlug);
    const reason = problem?.text ?? condenseMessage(message);
    log(`⚠️  Not using the GitHub CLI token: ${reason}`);
    return { status: "rejected", reason };
  }
  const answer = (
    await prompt(`Use your GitHub CLI token (${describeGitHubCliToken(token)})? [Y/n]: `)
  )
    .trim()
    .toLowerCase();
  if (answer === "n" || answer === "no") return { status: "declined" };
  return { status: "accepted", token: token.token, session: token };
}

/**
 * Offer a signed-in `gh` token in place of the `GITHUB_TOKEN` prompt.
 *
 * @returns true when the token was accepted and written into `values`
 */
async function reuseGitHubCliToken(options: {
  values: Record<string, string>;
  stepDefaults?: Record<string, string>;
  readGh: () => GitHubCliToken | null;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
}): Promise<boolean> {
  if (options.values.GITHUB_TOKEN || process.env.GITHUB_TOKEN) return false;
  const token = options.readGh();
  const offer = await offerGitHubCliToken({
    token,
    prompt: options.prompt,
    log: options.log,
    probe: options.probe,
    repoSlug:
      options.values.GITHUB_REPO || options.stepDefaults?.GITHUB_REPO || process.env.GITHUB_REPO,
  });
  if (offer.status !== "accepted") return false;
  options.values.GITHUB_TOKEN = offer.token;
  options.log(`🔑 Using your GitHub CLI token (${describeGitHubCliToken(offer.session)}).`);
  return true;
}

/** Turn stored values into Enter-to-keep prompt step defaults. */
function prefillSteps(steps: EnvPromptStep[], existing: Record<string, string>): EnvPromptStep[] {
  return steps.map((step) => {
    const current = existing[step.key];
    if (!current) return step;
    return {
      ...step,
      defaultValue: current,
      label: `${step.label} (Enter to keep current)`,
    };
  });
}

/**
 * Offer the CLI token for a tracker that needs one, then return its prompt
 * steps without the token step when the offer was accepted.
 */
async function trackerTokenSteps(options: {
  trackerId: string;
  steps: EnvPromptStep[];
  existing: Record<string, string>;
  values: Record<string, string>;
  readGh: () => GitHubCliToken | null;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
}): Promise<EnvPromptStep[]> {
  const { existing, values } = options;
  if (options.trackerId === "github" && !existing.GITHUB_TOKEN) {
    if (!(await reuseExportedGitHubToken(options))) await reuseGitHubCliToken(options);
  }
  const steps = withExportedGitLabToken(prefillSteps(options.steps, existing));
  return values.GITHUB_TOKEN ? steps.filter((step) => step.key !== "GITHUB_TOKEN") : steps;
}

/** Intro shown before offering or prompting for the optional pull-request token. */
export function logGitHubPrTokenIntro(log: LogFn, options: { githubOrigin?: boolean } = {}): void {
  log(
    options.githubOrigin
      ? "\n📦 DevIntern needs GitHub access to open pull requests. You can set it up later."
      : "\n📦 DevIntern opens pull requests on GitHub. A token enables that (skip if you use Bitbucket or want to set it up later).",
  );
  log(`   Token permissions and GitHub App setup: ${GITHUB_PR_DOCS}`);
}

/** Offer the optional PR token, falling back to the pasted-token prompt. */
async function promptGitHubPrToken(options: {
  values: Record<string, string>;
  existing: Record<string, string>;
  readGh: () => GitHubCliToken | null;
  prompt: PromptFn;
  promptSecret: PromptFn;
  log: LogFn;
  probe: ProbeFn;
}): Promise<void> {
  logGitHubPrTokenIntro(options.log);
  const reused = await reuseGitHubCliToken({ ...options, stepDefaults: options.existing });
  if (!reused) {
    await promptSteps(
      [GITHUB_PR_TOKEN_STEP],
      options.prompt,
      options.log,
      options.values,
      options.promptSecret,
    );
  }
}

/**
 * Ask the chosen tracker's settings and check the connection. For Linear with
 * `linear`, an OAuth connection replaces the API key prompt and its check.
 */
async function collectTrackerCredentials(options: {
  trackerId: string;
  steps: EnvPromptStep[];
  values: Record<string, string>;
  /** The values already came from a sibling product's config. */
  reusedExisting: boolean;
  cwd: string;
  io: {
    prompt: PromptFn;
    promptSecret: PromptFn;
    log: LogFn;
    probe: ProbeFn;
    readGh: () => GitHubCliToken | null;
  };
  stepDefaults?: Record<string, string>;
  envLabel?: string;
  linear?: LinearWizardConnect;
  jira?: JiraWizardConnect;
  github?: GitHubWizardConnect;
}): Promise<void> {
  const { trackerId, values, reusedExisting, linear, jira } = options;
  const { prompt, promptSecret, log, probe, readGh } = options.io;
  if (
    trackerId === "linear" &&
    !reusedExisting &&
    linear &&
    (await chooseLinearCredential(linear, prompt, log)) === "oauth"
  ) {
    await askLinearTeamKey(linear, { prompt, log }, values);
    return;
  }
  if (
    trackerId === "jira" &&
    !reusedExisting &&
    jira &&
    (await askJiraCredential(jira, { prompt, promptSecret, log }, options.steps, values))
  ) {
    return;
  }

  const { github } = options;
  const githubChoice =
    trackerId === "github" && !reusedExisting && github
      ? await askGitHubCredential(github, options.io, options.steps, values, options.stepDefaults)
      : "token";
  if (githubChoice === "oauth") return;

  // Origin defaults apply to the first pass and to "edit values" after a
  // failed connection check alike.
  const prompted = withExportedGitLabToken(options.steps).map((step) => {
    const fallback = options.stepDefaults?.[step.key];
    return fallback ? { ...step, defaultValue: fallback } : step;
  });
  if (!reusedExisting) {
    // The GitHub tracker needs a token; offer a signed-in `gh` session before
    // asking them to create one. A rejected token falls back to the prompt.
    if (trackerId === "github" && githubChoice !== "paste") {
      const stepDefaults = options.stepDefaults;
      const reuse = { values, stepDefaults, prompt, log, probe };
      if (!(await reuseExportedGitHubToken(reuse))) await reuseGitHubCliToken({ ...reuse, readGh });
    }
    // Already asked: the GitHub token from `gh`, the Jira site URL that decides OAuth.
    const stepsToPrompt = prompted.filter(
      (step) =>
        !(step.key === "GITHUB_TOKEN" && values.GITHUB_TOKEN) &&
        !(trackerId === "jira" && jira && step.key === "JIRA_BASE_URL" && values.JIRA_BASE_URL),
    );
    await promptSteps(stepsToPrompt, prompt, log, values, promptSecret);
  }

  if (trackerId === "markdown") {
    absolutizeMarkdownTasksDir(values, options.cwd, log);
    log("\nℹ️  No credentials needed for the markdown tracker.");
  } else {
    await validateConnection(
      trackerId,
      values,
      prompted,
      { prompt, probe, log, promptSecret },
      options.envLabel ?? "this repo's env file in ~/.devintern/env/",
    );
  }
}

/**
 * Tracker-only subset of `devintern init`: pick a tracker, collect credentials,
 * validate, and scaffold `.devintern-code/`. Used by `devintern init` and by
 * `devintern worker init` when the repo has no tracker config yet.
 *
 * @returns Tracker id and collected values, or null when scaffolding refused
 */
export async function runTrackerSetup(
  prompt: PromptFn,
  log: LogFn,
  rawProbe: ProbeFn,
  cwd: string,
  options: {
    /** Write the collected env content; returns the written path, or null to refuse. */
    writeEnv: (envContent: string) => Promise<string | null>;
    /** Hidden-input prompt for tokens; defaults to `prompt`. */
    promptSecret?: PromptFn;
    /** Enter-for-default answers by env key (e.g. `GITHUB_REPO` from origin). */
    stepDefaults?: Record<string, string>;
    /** Where the values are saved, named when validation is skipped. */
    envLabel?: string;
    /** Reads a signed-in GitHub CLI token; defaults to `gh auth token`. */
    githubCliToken?: () => GitHubCliToken | null;
    /**
     * Offer the optional PR token when the tracker is not GitHub (default
     * true). `worker init` sets this false and offers it in its own later step,
     * so a declined offer is not repeated.
     */
    offerPrToken?: boolean;
    /**
     * Offer "Try it on this repo first" in the picker: a Markdown tracker whose
     * tasks folder is `folder`, with nothing to ask. The result then has `trial`.
     */
    tryMode?: { folder: string };
    /** Offer "Connect with Linear" before the API key prompt (`worker init`). */
    linear?: LinearWizardConnect;
    /** Offer "Connect with Atlassian" for Jira Cloud before the API token prompts (`worker init`). */
    jira?: JiraWizardConnect;
    /** Offer "Sign in with GitHub" before the GitHub tracker's token prompt (`worker init`). */
    github?: GitHubWizardConnect;
  },
): Promise<{
  trackerId: string;
  values: Record<string, string>;
  envPath: string;
  /** The user chose "Try it on this repo first". */
  trial?: boolean;
} | null> {
  const projectRoot = findProjectRoot({ startDir: cwd });
  const promptSecret = options.promptSecret ?? prompt;
  const readGh = options.githubCliToken ?? readGitHubCliToken;
  const values: Record<string, string> = {};
  let trackerId: string | undefined;
  // Every credential check below reports pass/fail to the setup funnel (no values).
  const probe: ProbeFn = async (id, env) => {
    try {
      await rawProbe(id, env);
    } catch (error) {
      void trackFunnelStep("credentials_checked", { result: "failed", tracker: id });
      throw error;
    }
    void trackFunnelStep("credentials_checked", { result: "passed", tracker: id });
  };

  // Fast track: reuse tracker credentials from an existing @devintern/pm
  // config in the same project (env var names are shared).
  const pmEnvPath = resolve(projectRoot, ".devintern-pm", ".env");
  if (existsSync(pmEnvPath)) {
    const existing = extractExistingTrackerConfig(readFileSync(pmEnvPath, "utf8"), TRACKER_SETUP);
    if (existing) {
      const reused = await promptReuseExistingConfig(existing, {
        sourceLabel: "@devintern/pm configuration (.devintern-pm/.env)",
        trackerName: TRACKER_CAPABILITIES[existing.trackerId]?.displayName ?? existing.trackerId,
        steps: TRACKER_SETUP[existing.trackerId] ?? [],
        prompt,
        log,
        values,
        promptSecret,
      });
      if (reused) trackerId = existing.trackerId;
    }
  }

  const reusedExisting = trackerId !== undefined;
  let defaultTracker: string | undefined;
  if (trackerId === undefined) {
    // Zero-account path first: markdown needs no credentials, so evaluators
    // can reach a first successful run in minutes.
    const otherIds = Object.keys(TRACKER_SETUP).filter((id) => id !== "markdown");
    const originRemote = await readOriginRemote(cwd);
    defaultTracker = defaultTrackerChoice({
      originRemote,
      hasGitHubToken: Boolean(process.env.GITHUB_TOKEN || readGh()),
      hasGitLabToken: Boolean(process.env.GITLAB_TOKEN),
      gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL || process.env.GITLAB_BASE_URL,
      tryAvailable: Boolean(options.tryMode),
    });
    trackerId = await promptForTracker(
      prompt,
      log,
      [
        ...(options.tryMode
          ? [
              {
                id: TRY_TRACKER_ID,
                displayName: TRY_TRACKER_LABEL,
                hint: "the agent suggests small tasks for this repo; you watch the first one run",
              },
            ]
          : []),
        {
          id: "markdown",
          displayName: "Markdown files",
          hint: "local .md task files, no account needed — quickest way to try DevIntern",
        },
        ...otherIds.map((id) => ({
          id,
          displayName: TRACKER_CAPABILITIES[id]?.displayName ?? id,
        })),
      ],
      defaultTracker,
    );
  }
  const trial = trackerId === TRY_TRACKER_ID && options.tryMode !== undefined;
  void trackFunnelStep("tracker_chosen", {
    result: "passed",
    tracker: trial ? "markdown" : trackerId,
    tryMode: trial,
    ...(reusedExisting ? { reusedConfig: true } : { defaultChoice: trackerId === defaultTracker }),
  });
  if (trial) {
    // A Markdown tracker with a workspace folder: nothing to ask or validate.
    trackerId = "markdown";
    values.MARKDOWN_TASKS_DIR = options.tryMode!.folder;
    log("\nℹ️  No account needed: tasks live in " + options.tryMode!.folder);
    const envPath = await options.writeEnv(renderEnvFile(trackerId, values));
    return envPath ? { trackerId, values, envPath, trial: true } : null;
  }
  const steps = TRACKER_SETUP[trackerId] ?? [];

  const docs = TRACKER_DOCS[trackerId];
  if (docs) {
    log(`\n📖 Setup guide (tokens, permissions, examples): ${docs}`);
  }

  await collectTrackerCredentials({
    trackerId,
    steps,
    values,
    reusedExisting,
    cwd,
    io: { prompt, promptSecret, log, probe, readGh },
    stepDefaults: options.stepDefaults,
    envLabel: options.envLabel,
    linear: options.linear,
    jira: options.jira,
    github: options.github,
  });

  // Optional PR-integration token when the tracker itself is not GitHub.
  if (trackerId !== "github" && (options.offerPrToken ?? true)) {
    log(
      "\n📦 DevIntern opens pull requests on GitHub. A token enables that (skip if you use Bitbucket or want to set it up later).",
    );
    log(`   Token permissions and GitHub App setup: ${GITHUB_PR_DOCS}`);
    const reused = await reuseGitHubCliToken({
      values,
      stepDefaults: options.stepDefaults,
      readGh,
      prompt,
      log,
      probe,
    });
    if (!reused) {
      await promptSteps([GITHUB_PR_TOKEN_STEP], prompt, log, values, promptSecret);
    }
  }

  const envContent = renderEnvFile(trackerId, values);
  const envPath = await options.writeEnv(envContent);
  return envPath ? { trackerId, values, envPath } : null;
}

/**
 * Ask the current tracker's settings again, each with its saved value as the
 * Enter default, validate the connection, and update them in `envPath` (other
 * lines are kept). `devintern init`'s "Update credentials" and the worker
 * wizard's way back from a failed query both use it.
 *
 * @returns The values entered (keys of the tracker's setup steps)
 */
export async function updateTrackerCredentials(options: {
  trackerId: string;
  envPath: string;
  cwd: string;
  prompt: PromptFn;
  promptSecret?: PromptFn;
  log: LogFn;
  probe: ProbeFn;
  githubCliToken?: () => GitHubCliToken | null;
  /** Offer "Sign in with GitHub" when the tracker is GitHub Issues and no token is saved. */
  github?: GitHubWizardConnect;
  /** Offer the optional PR token when the env file has none (default true). */
  offerPrToken?: boolean;
  /**
   * Asked before writing when the update replaces existing values (the
   * changed keys); false leaves the env file as it was and returns `{}`.
   */
  confirmOverwrite?: (changedKeys: string[]) => Promise<boolean>;
}): Promise<Record<string, string>> {
  const { trackerId, envPath, cwd, prompt, log, probe } = options;
  const promptSecret = options.promptSecret ?? prompt;
  const readGh = options.githubCliToken ?? readGitHubCliToken;
  const originalContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const existing = parseEnvContent(originalContent);
  const steps = TRACKER_SETUP[trackerId] ?? [];
  const docs = TRACKER_DOCS[trackerId];
  if (docs) log(`\n📖 Setup guide: ${docs}`);
  const values: Record<string, string> = {};
  const githubChoice =
    trackerId === "github" && options.github && !existing.GITHUB_TOKEN
      ? await askGitHubCredential(
          options.github,
          { prompt, promptSecret, log },
          steps,
          values,
          existing,
        )
      : "token";
  if (githubChoice === "oauth") {
    // The sign-in is the credential: there is no token to ask for or probe.
    return saveTrackerUpdates(options, originalContent, values, { ...existing, ...values });
  }
  const stepsToPrompt = await trackerTokenSteps({
    trackerId,
    steps,
    existing,
    values,
    readGh: githubChoice === "paste" ? () => null : readGh,
    prompt,
    log,
    probe,
  });
  await promptSteps(stepsToPrompt, prompt, log, values, promptSecret);
  absolutizeMarkdownTasksDir(values, cwd, log);

  // Optional PR-integration token, kept from config when present.
  if (trackerId !== "github" && !existing.GITHUB_TOKEN && (options.offerPrToken ?? true)) {
    await promptGitHubPrToken({ values, existing, readGh, prompt, promptSecret, log, probe });
  }

  // "Edit values" after a failed check changes the object it is given.
  const merged = { ...existing, ...values };
  if (trackerId !== "markdown") {
    await validateConnection(
      trackerId,
      merged,
      steps,
      { prompt, probe, log, promptSecret },
      envPath,
    );
  }
  return saveTrackerUpdates(options, originalContent, values, merged);
}

/**
 * Re-run `devintern init` over an existing configuration: update the current
 * tracker's credentials (existing values become Enter-to-keep defaults) or
 * switch trackers, preserving unrelated lines in `.env`.
 *
 * Values are merged with {@link upsertEnvVars} instead of rewriting the file,
 * so comments, custom vars, and previously-skipped optionals survive.
 */
export async function runInitUpgrade(
  deps: InitWizardDeps & {
    /** Env file to update (the repo's `env_file` in the workspace). */
    envPath: string;
  },
): Promise<void> {
  const log = deps.log ?? console.log;
  const probe = deps.probe ?? defaultProbe;
  const cwd = deps.cwd ?? process.cwd();
  const envPath = deps.envPath;
  const envLabel = envPath;
  const readGh = deps.githubCliToken ?? readGitHubCliToken;

  if (!existsSync(envPath)) {
    log(`⚠️  ${envPath} not found — nothing to upgrade.`);
    return;
  }

  const originalContent = readFileSync(envPath, "utf8");
  const existing = parseEnvContent(originalContent);
  const currentTracker = (existing.TASK_TRACKER || "jira").toLowerCase();
  const currentName = TRACKER_CAPABILITIES[currentTracker]?.displayName ?? currentTracker;

  const session = await resolveWizardPrompts(deps);
  const { prompt, promptSecret } = session;

  try {
    log("🔧 Existing devintern configuration found.");
    log("\nWhat would you like to do?");
    log(`   1. Update ${currentName} credentials`);
    log("   2. Switch to a different task tracker");
    log("   3. Exit without changes");

    let choice: string | undefined;
    const reject = createPromptAttempts("init action");
    for (;;) {
      const answer = (await prompt("Enter a number (1-3): ")).trim();
      if (answer === "1" || answer === "2" || answer === "3") {
        choice = answer;
        break;
      }
      log(`❌ Invalid choice: '${answer}'. Pick 1-3.`);
      reject(`No valid choice after ${MAX_PROMPT_ATTEMPTS} attempts; pick 1, 2, or 3`);
    }
    if (choice === "3") {
      log("No changes made.");
      return;
    }

    if (choice === "1") {
      await updateTrackerCredentials({
        trackerId: currentTracker,
        envPath,
        cwd,
        prompt,
        promptSecret,
        log,
        probe,
        githubCliToken: readGh,
      });
      return;
    }

    // Switch tracker
    const trackerId = await promptForTracker(
      prompt,
      log,
      Object.keys(TRACKER_SETUP)
        .filter((id) => id !== currentTracker)
        .map((id) => ({
          id,
          displayName: TRACKER_CAPABILITIES[id]?.displayName ?? id,
        })),
    );
    const steps = TRACKER_SETUP[trackerId] ?? [];
    const docs = TRACKER_DOCS[trackerId];
    if (docs) log(`\n📖 Setup guide (tokens, permissions, examples): ${docs}`);

    const values: Record<string, string> = {};
    const stepsToPrompt = await trackerTokenSteps({
      trackerId,
      steps,
      existing,
      values,
      readGh,
      prompt,
      log,
      probe,
    });
    await promptSteps(stepsToPrompt, prompt, log, values, promptSecret);
    absolutizeMarkdownTasksDir(values, cwd, log);
    if (trackerId !== "github" && existing.GITHUB_TOKEN) {
      // Carry the PR token over so GitHub integration keeps working.
      values.GITHUB_TOKEN = existing.GITHUB_TOKEN;
    } else if (trackerId !== "github") {
      await promptGitHubPrToken({
        values,
        existing,
        readGh,
        prompt,
        promptSecret,
        log,
        probe,
      });
    }

    if (trackerId !== "markdown") {
      await validateConnection(
        trackerId,
        values,
        steps,
        { prompt, probe, log, promptSecret },
        envLabel,
      );
    }

    writeSecretFile(
      envPath,
      upsertEnvVars(originalContent, { TASK_TRACKER: trackerId, ...values }),
    );
    log(
      `\n✅ Switched to ${
        TRACKER_CAPABILITIES[trackerId]?.displayName ?? trackerId
      } in ${envLabel}`,
    );
  } finally {
    session.close();
  }
}
