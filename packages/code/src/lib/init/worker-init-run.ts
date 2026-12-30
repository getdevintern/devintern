/**
 * State of one `devintern worker init` run, shared by both input sources:
 * the interactive wizard (`prompt`) and `--non-interactive` (`flags`). The
 * steps in `worker-init-steps.ts` read their input through one of these runs
 * and record what they did in its {@link SetupOutcome}.
 */

import type { PromptSession } from "../cli/prompt-session";
import type {
  GitHubAppOutcome,
  RelayConnectOutcome,
  ServiceInstallOutcome,
} from "../observability/analytics";
import type { ReadinessCheck } from "../observability/readiness";
import type { WorkerEntitlementLike } from "../observability/worker-readiness";
import type { NextStep } from "../observability/readiness-json";
import type { connectRelayTarget } from "../relay/connect";
import type {
  RunCommandFn,
  ServiceInstallResult,
  ServiceManagerAvailability,
  ServiceState,
} from "../worker/service";
import type { StartCheck } from "../worker/service-control";
import type { GitHubCliToken } from "./github-cli-token";
import type { FirstTaskDeps } from "./worker-init-first-task";
import type { DevinternLabelOpsFactory } from "./worker-init-label";
import type { GitHubAppWaitDeps, GitHubAppWaitResult } from "./worker-init-github-app-wait";
import type { AppliedWrite } from "./worker-init-noninteractive-apply";
import type { Plan, PlanDraft } from "./worker-init-noninteractive-plan";
import type {
  Env,
  InitCheck,
  NonInteractiveInitArgs,
  NonInteractiveInitDeps,
  NonInteractiveInitReport,
} from "./worker-init-noninteractive-types";
import type { SetupOpportunityDeps } from "../advisor/setup-opportunities";
import type { AgentReuseOffer } from "./agent-reuse";
import type { TryDeps, TryTask } from "./try-mode";
import type { LogFn, PromptFn } from "./worker-init-policy";
import type { SentryIntegrationOptions } from "./worker-sentry-integration";
import type { SentryValidationOptions } from "./worker-sentry-setup";

export type { GitHubAppOutcome } from "../observability/analytics";

/** Where a step's input comes from: a person answering prompts, or flags and the environment. */
export type InputSource = "prompt" | "flags";

export interface WorkerInitResult {
  ok: boolean;
  /** No failing readiness check (or license problem) is left after setup. */
  ready?: boolean;
  /** Not ready, but only steps for a person remain (no failing check): exit code 2. */
  signInOnly?: boolean;
}

export interface InitUserLike {
  id: string;
  email: string | null;
}

export interface WorkerInitDeps {
  prompt?: PromptFn;
  /** Hidden-input prompt for tokens; defaults to `prompt` when `prompt` is injected. */
  promptSecret?: PromptFn;
  log?: LogFn;
  cwd?: string;
  /** Evaluate the ready-tasks query; returns the number of matching tasks. */
  dryRunQuery?: (query: string) => Promise<number>;
  /**
   * Looks up and creates the `devintern` label the default query selects.
   * Without it the wizard never offers to create the label.
   */
  devinternLabelOps?: DevinternLabelOpsFactory;
  /**
   * The closing sample-task offer once the worker runs (issue, task file, or
   * `worker add`, then a bounded wait for its run). Without it the wizard
   * never offers one.
   */
  firstTask?: FirstTaskDeps;
  /**
   * The closing suggestions of automations that fit the repository. Without it
   * the wizard makes none and does not contact the code host for them.
   */
  suggestions?: SetupOpportunityDeps;
  /**
   * "Try it on this repo first": the read-only suggestion scan and the
   * foreground run. Without it the try option falls back to the sample task
   * and prints the command that runs it.
   */
  tryMode?: TryDeps;
  /**
   * Automation license check; returns a human-readable failure, or null when
   * entitled. `onFreeTier` is called when that is Free for public repositories.
   */
  checkAutomationLicense?: (
    workspaceDir: string,
    onFreeTier?: () => void,
  ) => Promise<string | null>;
  /** Override tracker-config step. Return tracker id, or null to abort. */
  ensureTracker?: (ctx: {
    cwd: string;
    prompt: PromptFn;
    promptSecret: PromptFn;
    log: LogFn;
  }) => Promise<string | null>;
  /**
   * Override asking the tracker settings again after the query step went
   * back (default: re-prompt them with the saved values as Enter defaults,
   * validate, and update the workspace `.env`). Return false to abort.
   */
  reconfigureTracker?: (ctx: {
    cwd: string;
    trackerType: string;
    workspaceDir: string;
    prompt: PromptFn;
    promptSecret: PromptFn;
    log: LogFn;
  }) => Promise<boolean>;
  /** Teams of the connected Linear organization; defaults to the Linear API. */
  linearTeams?: () => Promise<{ id: string; key: string; name: string }[]>;
  /** Validates the settings asked again after going back; defaults to the tracker credential probe. */
  trackerProbe?: (trackerId: string, env: Record<string, string>) => Promise<void>;
  /** Reads a signed-in GitHub CLI token for tracker setup; defaults to `gh`. */
  githubCliToken?: () => GitHubCliToken | null;
  /**
   * Offers "Sign in with GitHub" before the GitHub token questions, when the
   * relay can issue GitHub user tokens. Without it the wizard never offers it;
   * the fields override the browser and the wait in tests.
   */
  githubSignIn?: {
    openUrl?: (url: string) => Promise<void>;
    sleep?: (ms: number) => Promise<void>;
    getAccessToken?: () => Promise<string>;
  };
  /** Probes a reused GitHub CLI token; defaults to the tracker credential probe. */
  githubTokenProbe?: (trackerId: string, env: Record<string, string>) => Promise<void>;
  /**
   * Readiness checks shown at the end (the `worker doctor` checks). Without
   * it the closing line relies on the license step alone.
   */
  collectReadiness?: (workspaceDir: string) => Promise<ReadinessCheck[]>;
  /** Override workspace write. */
  bootstrapWorkspace?: (opts: {
    cwd: string;
    log: LogFn;
  }) => Promise<{ workspaceDir: string; created?: boolean; repoName?: string } | { error: string }>;
  /** Signed-in user lookup for relay onboarding. */
  getUser?: (projectRoot: string, workspaceDir?: string) => Promise<InitUserLike | null>;
  /** Interactive login for relay onboarding. `skipCommand` is the later sign-in its prompt names. */
  signIn?: (
    projectRoot: string,
    workspaceDir: string | undefined,
    skipCommand: string,
  ) => Promise<InitUserLike | null>;
  /** Register relay sources while persisting state under the workspace home. */
  connectRelay?: (ctx: {
    projectRoot: string;
    workspaceDir: string;
    trackerType: string;
    log: LogFn;
  }) => Promise<boolean>;
  /** Override individual relay target setup while exercising default init orchestration. */
  runRelayConnect?: typeof connectRelayTarget;
  /** Skip relay pairing after sign-in (CLI `--no-relay`); polling still works. */
  noRelay?: boolean;
  /** Override the GitHub App install wait's browser, Enter key, and pairing checks (tests). */
  githubAppWait?: GitHubAppWaitDeps;
  /** Override GitHub remote detection for the App step (`owner/name` or null). */
  detectGithubRepo?: () => Promise<string | null>;
  /** Validate Sentry credentials and project access; returns the current issue count. */
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
  /** Override the relay and browser the Sentry integration setup uses (tests). */
  sentryIntegration?: Partial<
    Pick<SentryIntegrationOptions, "fetchImpl" | "openUrl" | "getAccessToken">
  >;
  /** Override the guided workspace operating-policy step. */
  configureOperatingPolicy?: (ctx: {
    workspaceDir: string;
    prompt: PromptFn;
    log: LogFn;
  }) => Promise<void>;
  /**
   * Host checks run before the first question (agent CLI, git, service
   * manager). Without it the wizard skips them and relies on the readiness
   * checks at the end.
   */
  checkHost?: () => Promise<HostChecks>;
  /** Ask the worker settings one by one, plus the Sentry step (CLI `--customize`). */
  customize?: boolean;
  /** Platform override for service-file tests. */
  platform?: NodeJS.Platform;
  /** Worker executable written into service definitions. */
  execPath?: string;
  /** Runtime executable used to launch the worker entrypoint (tests). */
  runtimePath?: string;
  /** PATH inherited by the background service (tests). */
  environmentPath?: string;
  /** File writer override for tests. */
  writeFile?: (path: string, content: string) => void;
  /** Skip the background-service offer entirely (CLI `--no-service`). */
  noService?: boolean;
  /** Home directory for the user-level service paths (tests). */
  homedir?: string;
  /** POSIX uid used by `launchctl gui/<uid>` (tests). */
  uid?: number;
  /** Command runner used by the service install (tests). */
  run?: RunCommandFn;
  /** Override installed/running detection for the service step (tests). */
  detectService?: () => Promise<ServiceState>;
  /** Override the systemd/launchd availability check for the service step (tests). */
  checkServiceManager?: () => Promise<ServiceManagerAvailability>;
  /** Override the whole install-and-launch action (tests). */
  installService?: (ctx: {
    workspaceDir: string;
    execPath: string;
    runtimePath: string;
    environmentPath: string;
    log: LogFn;
  }) => Promise<ServiceInstallResult>;
  /** Override the honest start check after installing (tests). */
  verifyServiceStart?: (ctx: { workspaceDir: string; since: number }) => Promise<StartCheck>;
}

/** What the wizard's host checks found (`worker-init-host.ts`). */
export interface HostChecks {
  /** The `worker doctor` harness check (agent CLI installed and spawnable). */
  harness: ReadinessCheck;
  /** Path of the `git` executable, or null when it is not on PATH. */
  git: string | null;
  /** Whether a background service can be installed; info only. Absent when not checked. */
  serviceManager?: ServiceManagerAvailability;
  /** How to install the agent CLI, when the harness check failed. */
  installAgent?: NextStep;
  /** Another agent that is installed and signed in, when the default one is not usable. */
  agentOffer?: AgentReuseOffer;
  /** The configured agent's `AGENT_HARNESS` id, for the setup funnel. */
  harnessId?: string;
}

/** The host step's result, read by later steps so they do not repeat it. */
export interface HostReport {
  checks: HostChecks;
  /** The harness problem was already shown; the readiness block refers back to it. */
  harnessReported: boolean;
}

/** Something that keeps the worker from starting; `action` is a step, not a failure. */
export interface ReadinessBlocker {
  text: string;
  action: boolean;
  /** The DevIntern sign-in the license check asks for (a LICENSE_KEY replaces it). */
  signIn?: boolean;
  /** The step is connecting Linear, Jira, or GitHub, not signing in. */
  linear?: boolean;
  /** Connecting goes through the relay, which refuses it without a DevIntern session. */
  needsSession?: boolean;
  /** The step is signing the agent CLI in. */
  agent?: boolean;
}

export interface ServiceStepResult {
  /** The worker was confirmed running under the service. */
  serviceRunning: boolean;
  /** A service now manages the worker (running, starting, or failed). */
  serviceInstalled?: boolean;
  serviceInstall: ServiceInstallOutcome;
}

/** What the steps did, read by the closing summary (text) and the report (JSON). */
export interface SetupOutcome {
  relayConnected: boolean;
  relayConnect: RelayConnectOutcome;
  githubApp: GitHubAppOutcome;
  /** License step: the problem left, null when entitled, undefined when not checked. */
  licenseFailure?: string | null;
  /** What keeps the worker from running, from the readiness step. */
  blockers: ReadinessBlocker[];
  /** Tasks the readiness step's query check found; undefined when it did not run. */
  queryMatches?: number;
  service: ServiceStepResult;
}

export function emptyOutcome(): SetupOutcome {
  return {
    relayConnected: false,
    relayConnect: "skipped",
    githubApp: "skipped",
    blockers: [],
    service: { serviceRunning: false, serviceInstall: "skipped" },
  };
}

/** The interactive wizard: every input comes from a prompt. */
export interface PromptRun {
  input: "prompt";
  deps: WorkerInitDeps;
  cwd: string;
  projectRoot: string;
  log: LogFn;
  prompt: PromptFn;
  promptSecret: PromptFn;
  /** Turns Ctrl+C during a browser sign-in wait into a prompt abort. */
  guard: PromptSession["guard"];
  /**
   * A sign-in earlier in this run was declined, skipped, or failed: later steps
   * do not ask on their own. It does not say which; `signInOnce` returns that.
   */
  signInDeclined?: boolean;
  /**
   * The user skipped or declined a sign-in in this run (a failed one does not
   * count): nothing offers it again, not even a step that needs it.
   */
  signInSkipped?: boolean;
  /**
   * The tracker has no credential because the sign-in to connect it was skipped:
   * later steps save their answers without using the tracker.
   */
  connectTrackerLater?: boolean;
  /** Set by the host step when it ran. */
  host?: HostReport;
  /** The signed-in user, once the sign-in step found or created a session. */
  user?: InitUserLike;
  /** Address of the GitHub App pairing relay pairing started in this run. */
  githubAppUrl?: string;
  /** How this run's GitHub App wait ended, when relay pairing started one. */
  githubAppWait?: GitHubAppWaitResult;
  /** Paired repositories a completed App pairing did not grant (set with `partial`). */
  githubAppMissing?: string[];
  /** Repositories the free tier left to polling for being private (lowercase). */
  githubAppPrivate?: string[];
  /** The checkout's repository, when it is one of those. */
  githubAppPrivateCheckout?: string;
  /**
   * Set while a later step has sent the wizard back to this step id (the
   * query step, after a credential or repository-access failure); the
   * revisited step clears it.
   */
  revisit?: string;
  /** How many times the query step has sent the wizard back to the tracker step. */
  trackerRevisits?: number;
  /** Set by the tracker step when "Try it on this repo first" was chosen (a Markdown tracker). */
  trial?: {
    tasksDir: string;
    tasks?: TryTask[];
    /**
     * Set when the first run left the checkout on another branch and it could
     * not be switched back: that branch is not a `default_branch` candidate.
     */
    leftOn?: { runBranch: string; preRunBranch?: string };
  };
  /** Set by a step that finished setup on purpose: the remaining steps are skipped. */
  finished?: boolean;
  /** Set by the tracker step. */
  trackerType: string;
  trackerName: string;
  queryExample?: string;
  /** Set by the workspace step ("" before): what a stopped setup leaves behind. */
  workspaceDir: string;
  repoName?: string;
  outcome: SetupOutcome;
}

/** `--non-interactive`: every input comes from flags and the environment. */
export interface FlagsRun {
  input: "flags";
  args: NonInteractiveInitArgs;
  deps: NonInteractiveInitDeps;
  cwd: string;
  processEnv: Env;
  workspaceDir: string;
  log: LogFn;
  /** Secret values to redact from the report; grows once the plan has the credentials. */
  secrets: string[];
  /** The JSON document; a failed step sets `error` and `code`. */
  report: NonInteractiveInitReport;
  /** Inputs validated so far (tracker and workspace steps). */
  draft?: PlanDraft;
  /** Every input validated (query step on). */
  plan?: Plan;
  /** What the save step wrote, so a failed check can restore it. */
  writes: AppliedWrite[];
  /** Markdown tasks folders the save step created, so a failed check can remove them. */
  createdDirs?: string[];
  /** `--tracker try`: the task files this run wrote (removed again when the checks fail). */
  trialFiles?: string[];
  /** The license step's entitlement check; the readiness step reports its verdict. */
  entitlement?: Promise<WorkerEntitlementLike>;
  /** A `--sign-in` that could not start, appended after the readiness checks. */
  signInCheck?: InitCheck;
  /** Next steps the readiness checks carry themselves (`linear_authorize`), by report row. */
  checkSteps?: Map<InitCheck, NextStep>;
  /** The agent flags mode picked because Claude Code was not usable. */
  agentCheck?: InitCheck;
  outcome: SetupOutcome;
}

export type SetupRun = PromptRun | FlagsRun;

/** Reject after `ms` so one hung API call cannot stall the command. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Env keys whose values are secrets and must never be printed. */
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|PASSPHRASE|_PAT$|API_KEY|PRIVATE_KEY|LICENSE_KEY/;

/**
 * Values of the env keys that name a secret. Only {@link SECRET_KEY} matches
 * count: non-secret settings such as `TASK_TRACKER=jira` or `JIRA_EMAIL` would
 * otherwise mask every occurrence of their value in the report.
 */
export function secretValues(env: Env): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value && SECRET_KEY.test(key)) values.add(value);
  }
  // Longest first, so a secret containing another is redacted whole.
  return [...values].sort((a, b) => b.length - a.length);
}

/** Per-probe timeout; keeps the whole command bounded when a service hangs. */
export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
