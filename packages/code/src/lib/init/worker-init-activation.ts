/**
 * Activation steps of `devintern worker init`, after the workspace is saved:
 * license and sign-in, relay pairing (one wizard step with no yes/no question,
 * together with `worker-init-github-app.ts`: Enter skips a wait), and the
 * background service (systemd on Linux, launchd on macOS). The wizard asks and
 * acts; `--non-interactive` starts a `--sign-in` only when it is the missing
 * step, installs the service with `--start`, and reports the rest as next steps.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";

import {
  createDefaultSupabaseAuthConfig,
  getAuthenticatedUser,
  isLoginSkipped,
  login,
  requireAuthenticatedUser,
  extractLoginFromArgv,
} from "@devintern/auth";
import { resolveJiraAuth, resolveLinearAuth } from "@devintern/task-trackers";

import {
  WORKER_PILOT_OFFER,
  WORKER_SIGN_IN_STEP,
  signInCommand,
  workerLoginCommandFor,
} from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import type { WorkerEntitlementLike } from "../observability/worker-readiness";
import { connectRelayTarget, hasGitHubRelayRegistration, loadRelayState } from "../relay/connect";
import { pairingNextUrl } from "../relay/github-pairing";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { DEFAULT_MEMORY_BUDGET } from "../worker/memory-budget";
import type { MemoryBudgetPercentages } from "../worker/memory-budget";
import { gitHubSlugFromRemote } from "../workspace/env";
import {
  checkServiceManager,
  detectWorkerService,
  LAUNCHD_PLIST_NAME,
  manualServiceInstructions,
  renderLaunchdPlist,
  renderSystemdUnit,
  SYSTEMD_UNIT_NAME,
} from "../worker/service";
import type { ServiceState, WorkerServiceDeps } from "../worker/service";
import { DEFAULT_START_TIMEOUT_MS, installAndStartWorkerService } from "../worker/service-control";
import type { ServiceCommandReport } from "../worker/service-command";
import { clearWorkerStartIntent, saveWorkerStartIntent } from "../worker/start-intent";
import { trackFunnelStep } from "../observability/analytics";
import { serviceInstallCommand } from "../observability/readiness-json";
import { renderStartCheck } from "../worker/service-report";
import { workspaceCodeStateDir, workspaceConfigPath } from "../workspace/paths";
import { workspaceGitLabRelayProjects } from "./worker-connect";
import { errorMessage } from "./worker-init-fs";
import { waitForGitHubAppInstall } from "./worker-init-github-app-wait";
import { pairGitHubRepos } from "./worker-init-github-pairing";
import type { GitHubPairingHooks } from "./worker-init-github-pairing";
import type {
  Env,
  NonInteractiveInitDeps,
  NonInteractiveInitReport,
} from "./worker-init-noninteractive-types";
import { askYesNo } from "./worker-init-policy";
import type { LogFn } from "./worker-init-policy";
import { onlyPersonSteps } from "./worker-init-readiness-blockers";
import { DEFAULT_PROBE_TIMEOUT_MS, withTimeout } from "./worker-init-run";
import type {
  FlagsRun,
  InitUserLike,
  PromptRun,
  ServiceStepResult,
  SetupRun,
} from "./worker-init-run";

type RelayConnectDeps = Parameters<typeof connectRelayTarget>[1];

// The tier only, not a verdict on the selected repositories: the readiness list gives that.
const FREE_TIER_SETUP_NOTE =
  "ℹ️  Free for public repositories: a repository runs free because it is public. Private " +
  "ones need Solo or Team, or the Worker Pilot.";

/**
 * License and sign-in, reported but never aborting setup. The wizard shows
 * one step for the Worker Pilot sign-in, relay pairing, and the GitHub App:
 * this part checks the license and goes straight to the sign-in address, where
 * Enter skips (signed-in and LICENSE_KEY users do not see it). Flags mode
 * checks the entitlement (the readiness step reports the verdict) and starts a
 * `--sign-in` when signing in is what is missing.
 */
export async function licenseStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") {
    await flagsLicenseStep(run);
    return true;
  }
  const { workspaceDir } = run;
  // A sign-in skipped earlier in this run is not offered again: the title then
  // waits until this step has something other than that sign-in to say.
  const askedBefore = run.signInDeclined === true && !run.deps.noRelay;
  let titled = false;
  const showTitle = () => {
    if (!titled) run.log(`\n5️⃣  ${WORKER_SIGN_IN_STEP}`);
    titled = true;
  };
  const say: LogFn = (message) => {
    showTitle();
    run.log(message);
  };
  if (!askedBefore) showTitle();
  try {
    const signedIn = await currentUser(run, workspaceDir);
    if (signedIn) {
      run.user = signedIn;
      say(`   Signed in as ${signedIn.email || signedIn.id}.`);
    }
    let freeTier = false;
    const onFreeTier = () => {
      freeTier = true;
      say(FREE_TIER_SETUP_NOTE);
    };
    let failure = run.deps.checkAutomationLicense
      ? await run.deps.checkAutomationLicense(workspaceDir, onFreeTier)
      : undefined;
    if (failure === null) {
      if (!freeTier) say("✅ Automation license OK.");
    } else if (failure !== undefined) {
      if (signedIn || process.env.LICENSE_KEY) {
        // Signed in (Pilot used or not granted) or a key that did not
        // validate: the license check's own words explain it best.
        say(`⚠️  ${failure}`);
      } else if (!askedBefore) {
        say(`   The worker needs the ${WORKER_PILOT_OFFER} (or a paid license).`);
      }
    }
    // The one sign-in: it starts the Pilot and lets the relay pair. No yes/no
    // before it, because Enter at the address skips it (`signInOnce` records that).
    // Left out when the license is already OK (nothing to start), or when a
    // sign-in was already declined or skipped in this run.
    let pilotStarted = false;
    // Not asked again when an earlier sign-in in this run was declined or failed.
    if (failure !== null && !signedIn && !process.env.LICENSE_KEY && !run.signInDeclined) {
      const signIn = await signInOnce(run, workspaceDir);
      if (
        signIn === "signed_in" &&
        failure !== undefined &&
        failure !== null &&
        run.deps.checkAutomationLicense
      ) {
        failure = await run.deps.checkAutomationLicense(workspaceDir, onFreeTier);
        pilotStarted = failure === null && !freeTier;
      }
    }
    if (failure === undefined) return true;
    if (failure === null) {
      if (pilotStarted) {
        say(
          `✅ Free Worker Pilot available: your ${WORKER_PILOT_OFFER} starts when the worker first starts.`,
        );
      }
    } else if (run.user || process.env.LICENSE_KEY) {
      // Otherwise signing in is a numbered step of the closing summary.
      say("   The worker will not start until this is done:");
      const signIn = workerSignInCommand(workspaceDir, { noRelay: run.deps.noRelay });
      say(`   run \`${signIn}\` to begin your ${WORKER_PILOT_OFFER},`);
      say(
        "   or, with a paid license, set LICENSE_KEY in the workspace .env (https://devintern.com/pricing).",
      );
    }
    run.outcome.licenseFailure = failure;
  } catch (error) {
    // Ctrl+C or Ctrl+D during the sign-in stops setup; worker/cli.ts reports
    // it. The license step must not swallow it and report success.
    if (isPromptAbort(error)) throw error;
    say(
      `⚠️  License check errored (${(error as Error).message}); the worker re-checks at startup.`,
    );
  }
  return true;
}

/**
 * Say how to pair later, unless the closing summary lists the sign-in that does
 * it. Not reached with `--no-relay`, so the command never carries that flag.
 */
function noteRelayNeedsSignIn(run: PromptRun): void {
  if (signInListedAtEnd(run)) return;
  run.log(
    `   Relay needs sign-in; skipped. Later: \`${workerSignInCommand(run.workspaceDir)}\` signs in ` +
      "and pairs it (or `devintern worker connect` once signed in). Polling still works.",
  );
}

/**
 * Relay pairing (polling stays the correctness layer; relay only improves
 * event latency). The wizard pairs automatically once signed in, unless
 * `--no-relay`, and waits for the GitHub App installation when a repository
 * needs it (Enter skips). Flags mode only notes whether the workspace is
 * paired; `worker login` pairs it after signing in.
 */
export async function relayStep(run: SetupRun): Promise<boolean> {
  const { outcome, workspaceDir } = run;
  if (run.input === "flags") {
    try {
      outcome.relayConnected = hasGitHubRelayRegistration(loadRelayState(workspaceDir));
    } catch {
      outcome.relayConnected = false;
    }
    return true;
  }
  outcome.relayConnected = hasGitHubRelayRegistration(loadRelayState(workspaceDir));
  if (run.deps.noRelay) {
    run.log(
      "   Instant events skipped (--no-relay). Polling still picks up ready tasks and reviews.",
    );
    return true;
  }
  const user = run.user ?? (run.signInDeclined ? null : await currentUser(run, workspaceDir));
  if (!user) {
    noteRelayNeedsSignIn(run);
    return true;
  }

  run.log("   Connecting instant events through the DevIntern relay (no open port needed)...");
  let gitLabLeftOut = false;
  const connectRelay =
    run.deps.connectRelay ??
    ((options) =>
      defaultConnectRelay(options, run.deps.runRelayConnect ?? connectRelayTarget, {
        onLeftOut: (repo) => {
          (run.githubAppPrivate ??= []).push(repo.toLowerCase());
        },
        onGitLabLeftOut: () => {
          gitLabLeftOut = true;
        },
        onGitHubPairing: async (pairing, getAccessToken) => {
          run.githubAppUrl = pairingNextUrl(pairing);
          run.githubAppWait = await waitForGitHubAppInstall(
            { pairing, getAccessToken, workspaceDir, log: run.log, guard: run.guard },
            {
              ...run.deps.githubAppWait,
              onMissingRepositories: (repos) => {
                run.githubAppMissing = repos;
              },
              onPrivateRepositories: (repos) => {
                (run.githubAppPrivate ??= []).push(...repos.map((repo) => repo.toLowerCase()));
              },
            },
          );
          return run.githubAppWait;
        },
      }));
  try {
    const connected = await connectRelay({
      projectRoot: run.projectRoot,
      workspaceDir,
      trackerType: run.trackerType,
      log: run.log,
    });
    outcome.relayConnected = connected || hasGitHubRelayRegistration(loadRelayState(workspaceDir));
    outcome.relayConnect = connected ? "succeeded" : "partial";
    if (connected) {
      run.log(`✅ Relay pairing stored under ${workspaceDir}.`);
    } else if (run.githubAppPrivate && !outcome.relayConnected) {
      run.log("   Private repositories use polling on Free for public repositories.");
    } else if (gitLabLeftOut && !outcome.relayConnected) {
      run.log("   GitLab projects use polling on Free for public repositories.");
    } else if (
      run.githubAppWait &&
      run.githubAppWait !== "installed" &&
      run.githubAppWait !== "private_only"
    ) {
      run.log("   Relay pairing is not finished yet. Polling still works in the meantime.");
    } else {
      run.log(
        "⚠️  Some relay sources did not connect. Polling still works; retry with worker connect.",
      );
    }
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    outcome.relayConnect = "failed";
    run.log(`⚠️  Relay setup failed: ${(error as Error).message}`);
    run.log("   Polling still works; relay only improves event latency.");
  }
  return true;
}

/**
 * Resolve the auth-session path `worker init` reads and writes.
 *
 * Once the workspace is known the session must live in the workspace config
 * dir — the same store used by the daemon and task subprocesses. Otherwise signing in
 * during `worker init` would write the session beside the imported checkout,
 * where the unattended worker never looks, and its license check would fail.
 *
 * @param projectRoot - Imported repository root, used only before the workspace exists
 * @param workspaceDir - Workspace home once it has been written
 */
export function workerAuthSessionPath(projectRoot: string, workspaceDir?: string): string {
  const configDir = workspaceDir
    ? workspaceCodeStateDir(workspaceDir)
    : join(projectRoot, ".devintern-code");
  return join(configDir, ".auth-session.json");
}

/** Reuse an existing project sign-in when setting up its first worker. */
export function copyProjectSessionToWorkspace(projectRoot: string, workspaceDir: string): boolean {
  const source = join(projectRoot, ".devintern-code", ".auth-session.json");
  const target = workerAuthSessionPath(projectRoot, workspaceDir);
  if (!existsSync(source) || existsSync(target)) return false;
  mkdirSync(workspaceCodeStateDir(workspaceDir), { recursive: true, mode: 0o700 });
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  return true;
}

function projectAuthConfig(projectRoot: string, workspaceDir?: string) {
  return createDefaultSupabaseAuthConfig(workerAuthSessionPath(projectRoot, workspaceDir));
}

async function defaultGetUser(
  projectRoot: string,
  workspaceDir?: string,
): Promise<InitUserLike | null> {
  return getAuthenticatedUser(projectAuthConfig(projectRoot, workspaceDir));
}

/**
 * Whether the workspace has a usable DevIntern session, which "Sign in with
 * GitHub" needs. Lookup errors count as signed out.
 */
export async function workspaceSignedIn(workspaceDir: string): Promise<boolean> {
  const path = workerAuthSessionPath(workspaceDir, workspaceDir);
  if (!existsSync(path)) return false;
  try {
    return (await getAuthenticatedUser(createDefaultSupabaseAuthConfig(path))) !== null;
  } catch {
    return false;
  }
}

async function defaultSignIn(
  projectRoot: string,
  workspaceDir: string | undefined,
  skipCommand: string,
): Promise<InitUserLike | null> {
  // The step says "Sign in with GitHub": no method question.
  const resolved = extractLoginFromArgv(process.argv) ?? { method: "github" as const };
  return login(projectAuthConfig(projectRoot, workspaceDir), resolved, {
    skipCommand,
  });
}

/**
 * `devintern worker login github`, with `--workspace` for a non-default
 * workspace and `--no-relay` when setup leaves the relay out.
 */
export function workerSignInCommand(
  workspaceDir?: string,
  options: { noRelay?: boolean } = {},
): string {
  const command = signInCommand(
    workspaceDir ? workerLoginCommandFor(workspaceConfigPath(workspaceDir)) : undefined,
  );
  return options.noRelay ? `${command} --no-relay` : command;
}

/**
 * Whether the closing summary lists the sign-in as a step: the license check
 * failed and nobody is signed in. The steps before it then leave it out.
 */
export function signInListedAtEnd(run: PromptRun): boolean {
  return Boolean(run.outcome.licenseFailure) && !run.user && !process.env.LICENSE_KEY;
}

/** How a DevIntern sign-in ended: `skipped` is the user's choice, `failed` is an error. */
export type SignInResult = "signed_in" | "skipped" | "failed";

/**
 * Run the sign-in flow once. Ctrl+C stops setup (rethrown); a skipped or
 * failed sign-in is reported, and keeps later steps from asking on their own.
 */
export async function signInOnce(ctx: PromptRun, workspaceDir: string): Promise<SignInResult> {
  const signIn = ctx.deps.signIn ?? defaultSignIn;
  void trackFunnelStep("sign_in", { result: "started" });
  try {
    const skipCommand = workerSignInCommand(workspaceDir, { noRelay: ctx.deps.noRelay });
    const user = await ctx.guard(signIn(ctx.projectRoot, workspaceDir, skipCommand));
    if (user) {
      ctx.user = user;
      ctx.log(`✅ Signed in as ${user.email || user.id}.`);
      void trackFunnelStep("sign_in", { result: "passed", signedIn: "success" });
      return "signed_in";
    }
    ctx.signInDeclined = true;
    ctx.signInSkipped = true;
    void trackFunnelStep("sign_in", { result: "skipped", signedIn: "skipped" });
    return "skipped";
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    ctx.signInDeclined = true;
    if (isLoginSkipped(error)) {
      ctx.signInSkipped = true;
      // How to sign in later comes with the relay step or the closing summary.
      ctx.log("⏭️  Sign-in skipped.");
      void trackFunnelStep("sign_in", { result: "skipped", signedIn: "skipped" });
      return "skipped";
    }
    ctx.log(`⚠️  Sign-in failed: ${(error as Error).message}`);
    void trackFunnelStep("sign_in", { result: "failed", signedIn: "failed" });
    return "failed";
  }
}

/** GitHub slugs already represented by a workspace, deduped in config order. */
export function workspaceGitHubRepos(config: WorkspaceConfig): string[] {
  return [
    ...new Set(
      config.repos
        .map((repo) => repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))
        .filter((repo): repo is string => Boolean(repo)),
    ),
  ];
}

async function defaultConnectRelay(
  options: {
    projectRoot: string;
    workspaceDir: string;
    trackerType: string;
    log: LogFn;
  },
  runConnect: typeof connectRelayTarget = connectRelayTarget,
  hooks: GitHubPairingHooks & { onGitLabLeftOut?: () => void } = {},
): Promise<boolean> {
  const getAccessToken = async () => {
    const user = await requireAuthenticatedUser(
      projectAuthConfig(options.projectRoot, options.workspaceDir),
      "devintern worker login",
    );
    return user.accessToken;
  };
  const deps = { workingDir: options.workspaceDir, getAccessToken };
  const workspace = loadWorkspaceConfig(workspaceConfigPath(options.workspaceDir));
  // Every target is tried; one failure does not skip the rest.
  const results: boolean[] = [];
  const connect = async (target: string, extra: Omit<RelayConnectDeps, keyof typeof deps> = {}) => {
    results.push((await runConnect(target, { ...deps, ...extra })) === 0);
  };

  const repos = workspaceGitHubRepos(workspace);
  results.push(
    ...(await pairGitHubRepos(repos, {
      workspaceDir: options.workspaceDir,
      getAccessToken,
      log: options.log,
      runConnect,
      hooks,
    })),
  );
  if (repos.length === 0) {
    options.log("   No GitHub remote detected; skipping GitHub relay registration.");
  }
  const gitlabProjects = workspaceGitLabRelayProjects(workspace, options.workspaceDir);
  let gitLabLeftOut = false;
  for (const { env, instanceUrl, projectPath } of gitlabProjects) {
    let leftOut = false;
    const code = await runConnect("gitlab", {
      ...deps,
      env,
      gitlabProject: { instanceUrl, projectPath },
      onLeftOut: () => (leftOut = true),
    });
    // A project left to polling is neither connected nor a failure.
    if (leftOut) {
      gitLabLeftOut = true;
      hooks.onGitLabLeftOut?.();
    } else {
      results.push(code === 0);
    }
  }
  if (gitlabProjects.length === 0) {
    options.log("   No GitLab remote detected; skipping GitLab relay registration.");
  }
  const oauthTracker = oauthConnectedTracker(options.trackerType, options.workspaceDir);
  if (oauthTracker) {
    // The OAuth connect already registered the site with the relay and created its webhook.
    options.log(`   ${oauthTracker} is connected with OAuth; no webhook to register.`);
  } else if (options.trackerType !== "github" && options.trackerType !== "markdown") {
    // A Linear API key keeps the webhook registration; OAuth would wait here
    // for a workspace admin.
    await connect(
      options.trackerType,
      options.trackerType === "linear" ? { linearApiKey: true } : {},
    );
  }
  // Nothing connected at all must not read as a stored pairing.
  if (gitLabLeftOut && results.length === 0 && !oauthTracker) return false;
  return results.every(Boolean);
}

/** The tracker's display name when it is connected with OAuth, which registers its own webhook. */
function oauthConnectedTracker(trackerType: string, workspaceDir: string): string | null {
  const env = { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir };
  if (trackerType === "linear" && resolveLinearAuth(env)?.kind === "oauth") return "Linear";
  if (trackerType === "jira" && resolveJiraAuth(env)?.kind === "oauth") return "Jira";
  return null;
}

/** The signed-in user for the workspace, or null (lookup errors count as signed out). */
export async function currentUser(
  ctx: PromptRun,
  workspaceDir: string,
): Promise<InitUserLike | null> {
  const getUser = ctx.deps.getUser ?? defaultGetUser;
  try {
    return await getUser(ctx.projectRoot, workspaceDir);
  } catch {
    return null;
  }
}

/** Flags mode: the checks start with the entitlement, because `--sign-in` depends on it. */
async function flagsLicenseStep(run: FlagsRun): Promise<void> {
  const { deps, workspaceDir } = run;
  run.log("🩺 Running checks...");
  const check = deps.doctor?.checkEntitlement;
  // `worker doctor` loads the workspace .env into process.env first; this
  // command does not, so pass the composed env (workspace .env < env <
  // --env-file): LICENSE_KEY and DEVINTERN_SKIP_LICENSE_CHECK then give the
  // same verdict as `worker doctor`.
  run.entitlement = withTimeout(
    Promise.resolve().then(() =>
      check
        ? check(workspaceDir)
        : checkWorkerEntitlement(workspaceDir, run.plan?.credentialEnv ?? {}, deps.checkLicense),
    ),
    deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    "license check",
  );
  // The readiness step awaits this promise later (after the credential and
  // repo probes); attach a handler now so an early rejection or timeout is not
  // reported as an unhandled rejection. Consumers still see the rejection.
  void run.entitlement.catch(() => undefined);
}

/**
 * The worker's automation entitlement, as `worker doctor` checks it. Worded
 * for setup, and naming the workspace sign-in command (the worker reads the
 * workspace session).
 */
export async function checkWorkerEntitlement(
  workspaceDir: string,
  env: Env = process.env,
  checkLicenseOverride?: NonInteractiveInitDeps["checkLicense"],
): Promise<WorkerEntitlementLike> {
  const [{ checkLicense }, { loadSupabaseConfig }] = await Promise.all([
    import("@devintern/license-check"),
    import("../cli/bootstrap"),
  ]);
  return (checkLicenseOverride ?? checkLicense)({
    productKey: "devintern/code",
    licenseKey: env.LICENSE_KEY || undefined,
    supabaseConfig: loadSupabaseConfig(workspaceCodeStateDir(workspaceDir)),
    requireAutomation: true,
    allowTrial: true,
    allowPublicRepos: true,
    setup: true,
    loginCommand: "devintern worker login",
    env,
  });
}

/** Where and how the service would run. */
interface ServiceRuntime {
  platform: "linux" | "darwin";
  workspaceDir: string;
  paths: { execPath: string; runtimePath: string; environmentPath: string };
  /** Host-memory percentages for the generated systemd unit. */
  memory: MemoryBudgetPercentages;
  deps: WorkerServiceDeps;
}

/** The workspace's memory budget, or the defaults when its config cannot be read. */
function serviceMemoryBudget(workspaceDir: string): MemoryBudgetPercentages {
  try {
    return loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).workspace.execution.memory;
  } catch {
    return DEFAULT_MEMORY_BUDGET;
  }
}

/**
 * Whether this flags run still leaves a sign-in for a person to finish: it
 * started one (`--sign-in`), the entitlement check is the `action` row that
 * says nobody is signed in yet, or `--start` deferred the service to it.
 */
function reportsPendingSignIn(report: NonInteractiveInitReport): boolean {
  return (
    report.signIn !== undefined ||
    report.start?.result === "after_sign_in" ||
    report.checks.some((check) => check.name === "entitlement" && check.status === "action")
  );
}

/**
 * Background service (optional). The wizard offers to install and launch it;
 * the foreground command stays an honest supported path on every platform,
 * and a declined offer (or a failed automatic install) keeps the manual
 * write-definition-and-print-instructions path. With readiness blockers it is
 * not offered: it would only start a failing worker. Flags mode reports it as
 * a next step.
 */
export async function serviceStep(run: SetupRun): Promise<boolean> {
  if (run.input === "prompt") {
    // The wizard decides about the service itself: an older `--start` request is void.
    clearWorkerStartIntent(run.workspaceDir);
    run.outcome.service = await offerService(run);
    const install = run.outcome.service.serviceInstall;
    void trackFunnelStep("service_install", {
      result:
        install === "installed" || install === "updated" || install === "existing"
          ? "passed"
          : install === "failed"
            ? "failed"
            : "skipped",
      serviceInstall: install,
    });
  } else if (run.args.start) {
    await flagsStartService(run);
  } else {
    // A re-run without `--start` withdraws an earlier "start once signed in",
    // but `--no-relay` still applies to the sign-in this run reports: remember
    // it for the completing `worker login` (which would otherwise pair). Only
    // while a sign-in is actually left: a run whose checks all passed leaves
    // no intent behind, so a later, deliberate login still pairs.
    if (run.args.noRelay && reportsPendingSignIn(run.report)) {
      saveWorkerStartIntent(run.workspaceDir, {
        requestedAt: new Date().toISOString(),
        relay: false,
        start: false,
      });
    } else {
      clearWorkerStartIntent(run.workspaceDir);
    }
  }
  return true;
}

/**
 * Flags mode with `--start`: install and start the service when every check
 * passed (the checks just ran, so the install does not repeat them). When
 * signing in is the only step left, record that the next `worker login`
 * should do it.
 */
async function flagsStartService(run: FlagsRun): Promise<void> {
  const { report, workspaceDir } = run;
  const blockers = report.checks.filter(
    (check) => check.status === "fail" || check.status === "action",
  );
  if (blockers.length > 0) {
    const signInOnly = blockers.every(
      (check) => check.status === "action" && check.name === "entitlement",
    );
    if (signInOnly) {
      saveWorkerStartIntent(workspaceDir, {
        requestedAt: new Date().toISOString(),
        relay: !run.args.noRelay,
      });
      report.start = { result: "after_sign_in" };
      run.log("ℹ️  --start: the service is installed and started once the sign-in completes.");
    } else {
      clearWorkerStartIntent(workspaceDir);
      report.start = { result: "not_ready" };
      run.log("ℹ️  --start: not started; the worker would not start with the problems above.");
    }
    return;
  }
  clearWorkerStartIntent(workspaceDir);
  run.log("🚀 --start: installing and starting the background service...");
  let service: ServiceCommandReport | undefined;
  let error: string | undefined;
  try {
    service = await (run.deps.installService ?? defaultStartService)(workspaceDir);
    report.service = service;
    if (service.result !== "running" && service.result !== "starting") {
      error = service.error ?? `the service is ${service.result}`;
    }
  } catch (caught) {
    error = errorMessage(caught);
  }
  report.start = { result: error ? "failed" : "installed" };
  if (error) {
    report.checks.push({
      name: "service",
      label: "Background service",
      status: "fail",
      message: `Could not start the worker service: ${error}`,
      hint: `See \`${serviceInstallCommand(workspaceDir, run.deps.home)}\`, or run \`devintern worker\` in a terminal`,
    });
  }
}

/** `worker service install --json` without its readiness preflight (init just ran the checks). */
async function defaultStartService(workspaceDir: string): Promise<ServiceCommandReport> {
  const { runServiceAction } = await import("../worker/service-command");
  return runServiceAction(
    { action: "install", json: true, force: false, waitMs: DEFAULT_START_TIMEOUT_MS, lines: 100 },
    { workspaceDir },
  );
}

function serviceRuntime(ctx: PromptRun, platform: ServiceRuntime["platform"]): ServiceRuntime {
  const { deps, workspaceDir } = ctx;
  return {
    platform,
    workspaceDir,
    paths: {
      execPath: deps.execPath ?? (process.argv[1] ? resolve(process.argv[1]) : "devintern"),
      runtimePath: deps.runtimePath ?? process.execPath,
      environmentPath: deps.environmentPath ?? process.env.PATH ?? "",
    },
    memory: serviceMemoryBudget(workspaceDir),
    deps: { platform, homedir: deps.homedir, uid: deps.uid, run: deps.run },
  };
}

const SERVICE_STEP_TITLE = "\n6️⃣  Background service (optional)";

async function offerService(ctx: PromptRun): Promise<ServiceStepResult> {
  const { deps } = ctx;
  const platform = deps.platform ?? process.platform;
  // With only the person's steps left, the closing summary's last step says how
  // to start the worker; this step then speaks up only for a custom service.
  const listedAtEnd = onlyPersonSteps(ctx.outcome.blockers);
  const log: LogFn = listedAtEnd ? () => {} : ctx.log;
  log(SERVICE_STEP_TITLE);
  if (platform !== "linux" && platform !== "darwin") {
    log(`   No generated service definition for ${platform}; run the worker in a terminal.`);
    return { serviceRunning: false, serviceInstall: "unavailable" };
  }
  if (deps.noService) {
    log("   Skipped (--no-service); `devintern worker` runs the same daemon in a terminal.");
    return { serviceRunning: false, serviceInstall: "skipped" };
  }
  const runtime = serviceRuntime(ctx, platform);
  // The host step already asked the service manager; do not ask (or say it) twice.
  const checked = ctx.host?.checks.serviceManager;
  const manager =
    checked ?? (await (deps.checkServiceManager ?? (() => checkServiceManager(runtime.deps)))());
  if (!manager.available) {
    if (!checked) log(`   A background service is not available here: ${manager.reason}.`);
    log("   Run the worker in the foreground instead: `devintern worker`");
    log("   (inside tmux or screen to keep it running after you disconnect).");
    return { serviceRunning: false, serviceInstall: "unavailable" };
  }

  const state = deps.detectService
    ? await deps.detectService()
    : await detectWorkerService(runtime.deps);
  if (state.installed && !state.managed) {
    // Leave custom definitions and their running processes untouched.
    if (listedAtEnd) ctx.log(SERVICE_STEP_TITLE);
    ctx.log("⚠️  The installed service has custom settings and will not be overwritten.");
    printManualServiceDefinition(ctx, runtime);
    return { serviceRunning: state.active, serviceInstall: "existing" };
  }
  if (ctx.outcome.blockers.length > 0) {
    // Installing now would start a worker that exits (or crash-loops) at
    // once; the closing summary lists what to do first.
    log("   Not installed yet: the worker would not start until the steps below are done.");
    log("   Then install it with: devintern worker service install");
    return {
      serviceRunning: false,
      serviceInstalled: state.installed,
      serviceInstall: "not_ready",
    };
  }
  if (!(await confirmServiceInstall(ctx, state, platform))) {
    printManualServiceDefinition(ctx, runtime);
    return { serviceRunning: false, serviceInstall: "declined" };
  }
  return installService(ctx, runtime);
}

/** Ask whether to install/update the native user service. */
async function confirmServiceInstall(
  ctx: PromptRun,
  state: ServiceState,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (state.installed) {
    const offer = state.active ? "restart and update" : "update";
    const bootSuffix = platform === "linux" ? " and ensure it starts at boot" : "";
    return askYesNo(
      ctx,
      `A devintern-worker service is already installed. ${offer} it${bootSuffix} now? [Y/n]: `,
      true,
    );
  }
  const action =
    platform === "linux"
      ? "Install and start the background service at boot now? [Y/n]: "
      : "Install and start the background service now? [Y/n]: ";
  return askYesNo(ctx, action, true);
}

/** Write the platform service definition and print the manual install steps. */
function printManualServiceDefinition(ctx: PromptRun, runtime: ServiceRuntime): void {
  const { platform, workspaceDir, paths, memory } = runtime;
  const [name, content] =
    platform === "linux"
      ? [SYSTEMD_UNIT_NAME, renderSystemdUnit({ ...paths, projectDir: workspaceDir, memory })]
      : [LAUNCHD_PLIST_NAME, renderLaunchdPlist({ ...paths, workingDir: workspaceDir })];
  const definitionPath = join(workspaceDir, name);
  (ctx.deps.writeFile ?? ((path, text) => writeFileSync(path, text, "utf8")))(
    definitionPath,
    content,
  );
  ctx.log(`💾 Wrote ${definitionPath}`);
  ctx.log("   Install it yourself with:");
  for (const line of manualServiceInstructions({ platform, workspaceDir })) {
    ctx.log(`     ${line}`);
  }
}

/** Run the install/restart action and report its outcome. */
async function installService(ctx: PromptRun, runtime: ServiceRuntime): Promise<ServiceStepResult> {
  const { platform, workspaceDir, paths, memory } = runtime;
  const since = Date.now();
  const verify = ctx.deps.verifyServiceStart;
  const { install: result, start } = ctx.deps.installService
    ? {
        install: await ctx.deps.installService({ workspaceDir, ...paths, log: ctx.log }),
        start: undefined,
      }
    : await installAndStartWorkerService(
        {
          workspaceDir,
          ...paths,
          memory,
          waitForStart: verify ? (from) => verify({ workspaceDir, since: from }) : undefined,
        },
        runtime.deps,
      );

  if (!result.ok) {
    ctx.log(`❌ Could not install the service automatically: ${result.error}`);
    ctx.log("   Nothing was left half-installed. Install it manually:");
    printManualServiceDefinition(ctx, runtime);
    return { serviceRunning: false, serviceInstall: "failed" };
  }

  ctx.log(
    result.updated
      ? "✅ devintern-worker service updated and restarted; waiting for the worker..."
      : "✅ devintern-worker service installed; waiting for the worker to start...",
  );
  const check =
    start ?? (verify ? await verify({ workspaceDir, since }) : { state: "running" as const });
  for (const line of renderStartCheck(check, { platform, workspaceDir })) {
    ctx.log(line);
  }
  if (result.warning) {
    ctx.log(`⚠️  ${result.warning}`);
  } else if (platform === "linux") {
    ctx.log("   User lingering is on, so the service starts at boot and survives logout.");
  }
  ctx.log("   Manage it with `devintern worker service status|restart|stop|logs`.");
  return {
    serviceRunning: check.state === "running",
    serviceInstalled: true,
    serviceInstall: result.updated ? "updated" : "installed",
  };
}
