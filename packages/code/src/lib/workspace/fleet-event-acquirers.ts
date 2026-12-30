/**
 * Entry point of the fleet's event wiring: decides which GitHub follow-ups
 * (`fleet-github-follow-ups.ts`), GitLab follow-ups (`gitlab-fleet-events.ts`)
 * and relay acquirers (`fleet-relay-acquirers.ts`) this workspace runs.
 */

import type { Acquirer } from "../../worker";
import { AUTOMATIONS_ONLY_REASON, isAutomationsOnly } from "./worker-mode";
import type { SentryPollTarget } from "../relay/sentry-events";
import type {
  ConflictWindowStatus,
  ConflictWindowTriggerOutcome,
} from "../acquirers/review-polling";
import type { ChangeDetector } from "../acquirers/change-detector";
import type { TeamConfig, WorkspaceConfig } from "./config";
import {
  createFleetGitHubClientResolver,
  hasFleetGitHubCredentials,
  resolveFleetGitHubHosting,
} from "./fleet-github-access";
import type { FleetGitHubFollowUps } from "./fleet-github-follow-ups";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";
import { assertTeamPrSyncSandbox } from "./team-pr-sync";
import type { FleetTask, RepoManagerLike } from "./fleet-executor";
import type { openWorkspaceState } from "./state";
import type { TaskSupervisor } from "../worker/supervisor";
import type { TaskTrackerClient } from "../trackers/client";
import type { WorkerReloadRegistry } from "./worker-runtime";

// GitHub access lives in ./fleet-github-access; re-exported for existing importers.
export {
  createFleetGitHubClientResolver,
  fleetGitHubEnvForRepo,
  fleetGitHubTokenForRepo,
  resolveFleetGitHubHosting,
} from "./fleet-github-access";

type AutoMergeWatcherStatus = import("../acquirers/auto-merge-watcher").AutoMergeWatcherStatus;
type AutoMergeRunNowOutcome = import("../acquirers/auto-merge-watcher").AutoMergeRunNowOutcome;

/**
 * Dashboard-facing controls of the fleet event wiring (see
 * {@linkcode buildFleetEvents}). Live-reload reconciliation is registered on
 * the {@link WorkerReloadRegistry} instead.
 */
export interface FleetEventControls {
  /** Slugs currently served by a mention sweep (sorted). */
  mentionSweepRepos(): string[];
  /** Scheduled conflict window state for the dashboard (null unless scheduled). */
  conflictWindowStatus(): ConflictWindowStatus | null;
  /** Dashboard "Run now": open the scheduled conflict window immediately. */
  openConflictWindowNow(): ConflictWindowTriggerOutcome;
  /** Auto-merge watcher status for the dashboard (null while disabled). */
  autoMergeStatus(): AutoMergeWatcherStatus | null;
  /** Dashboard "Run now": check every watched PR for auto-merge immediately. */
  runAutoMergeNow(): AutoMergeRunNowOutcome;
  /** Send PR feedback typed in the dashboard through the mention pipeline. */
  dispatchDashboardFeedback: import("../review/dashboard-feedback").DashboardFeedbackDispatcher;
}

/** One tracker source served by the workspace worker. */
export interface FleetSourceRuntime {
  tracker: string;
  /** Initial team identity; live query/repo changes resolve by name from config. */
  team?: TeamConfig;
  query: () => string | undefined;
  searchTasks: (query: string) => Promise<{ tasks: FleetTask[] }>;
  detector: ChangeDetector;
  /**
   * Tracker client for the actioned gate. Present for multi-team sources
   * (built at startup); single-source workspaces resolve one lazily.
   */
  client?: TaskTrackerClient;
  /**
   * Actioned gate for relay task envelopes, wired by the workspace worker from
   * the same marker/source the polling acquirer uses. Absent in legacy
   * focused-test paths.
   */
  isTaskActionedUnchanged?: (taskKey: string, updated?: string) => Promise<boolean>;
  /**
   * Native-blocker gate shared with the polling acquirer, so a relayed
   * `task.changed` cannot start a ticket its blockers still hold back.
   */
  dependencyGate?: TrackerDependencyGate;
  /** The source's tracker client, wired with the actioned gate. Used by delegation. */
  getTracker?: () => TaskTrackerClient;
  /** Ticket keys a scheduled dashboard retry owns right now. */
  heldTaskKeys?: () => ReadonlySet<string>;
}

/** The parts of a tracker source that relay task envelopes use. */
export type RelayTaskSourceRuntime = Pick<
  FleetSourceRuntime,
  | "tracker"
  | "team"
  | "query"
  | "searchTasks"
  | "isTaskActionedUnchanged"
  | "dependencyGate"
  | "getTracker"
  | "heldTaskKeys"
>;

/** Inputs for {@link buildFleetEventAcquirers}. */
export interface FleetEventAcquirerOptions {
  config: WorkspaceConfig;
  workspaceDir: string;
  state: ReturnType<typeof openWorkspaceState>;
  repoManager: RepoManagerLike;
  /** Team/default tracker runtimes used to evaluate relay task envelopes. */
  sources?: FleetSourceRuntime[];
  /** Legacy single-source injectables retained for focused tests. */
  searchTasks?: (query: string) => Promise<{ tasks: FleetTask[] }>;
  query?: string | (() => string | undefined);
  intervalSeconds: number;
  verbose?: boolean;
  /**
   * Live-reload registry: pollers follow `poll_interval`, mention sweeps and
   * conflict resolution reconcile, and relay repos re-verify on each reload.
   * Absent in focused tests, which then see the startup settings only.
   */
  runtime?: WorkerReloadRegistry;
  /** Injectable relay fetch for tests. */
  relayFetchImpl?: typeof fetch;
  /** Stacked-base lookup for the auto-merge guard (see `stacked-pr-acquirer.ts`). */
  isStackedBase?: (slug: string, baseRef: string) => boolean;
  /** Shared admission supervisor for every fleet execution path. */
  supervisor?: TaskSupervisor;
  /** Error monitors a relayed Sentry event can poll immediately. */
  sentryTargets?: SentryPollTarget[];
}

/**
 * Wire the fleet's event acquirers: review polling on the agent's own PRs,
 * a mention sweep per GitHub repo, and the relay when configured.
 *
 * Runs are CLI subprocesses in each repo's base worktree; mention-driven
 * runs are permission-gated here (see `fleet-events.ts`). Relay in fleet
 * mode uses connect state under the workspace home (or `WORKER_RELAY_URL`
 * plus a stored `drt_…` token); per-repo `worker connect` state alone is
 * not enough for the fleet daemon.
 */
export async function buildFleetEventAcquirers(
  options: FleetEventAcquirerOptions,
): Promise<Acquirer[]> {
  return (await buildFleetEvents(options)).acquirers;
}

/** Fleet event acquirers plus their dashboard controls (absent without GitHub credentials). */
export interface FleetEvents {
  acquirers: Acquirer[];
  controls?: FleetEventControls;
}

/** {@link buildFleetEventAcquirers}, also returning the dashboard controls. */
export async function buildFleetEvents(options: FleetEventAcquirerOptions): Promise<FleetEvents> {
  // Automations-only: no PR follow-ups (GitHub or GitLab) and no relay, whatever the credentials.
  if (!isAutomationsOnly(options.config)) return buildPrAndRelayAcquirers(options);
  if (options.verbose)
    console.log(`   [fleet] PR follow-ups and relay off (${AUTOMATIONS_ONLY_REASON})`);
  return { acquirers: [] };
}

/** The tracker sources relay task envelopes are evaluated against. */
function relayTaskSources(options: FleetEventAcquirerOptions): RelayTaskSourceRuntime[] {
  if (options.sources) return options.sources;
  if (!options.searchTasks) return [];
  return [
    {
      tracker: options.config.defaults.tracker,
      query: () => {
        const query = options.query;
        return typeof query === "function" ? query() : query;
      },
      searchTasks: options.searchTasks,
    },
  ];
}

/** Make the hosted App's login count as a mention of this worker's bot. */
function addBotAlias(login: string): void {
  const aliasNames = new Set(
    (process.env.GITHUB_BOT_ALIASES ?? "")
      .split(",")
      .map((alias) => alias.trim())
      .filter(Boolean),
  );
  aliasNames.add(login);
  process.env.GITHUB_BOT_ALIASES = [...aliasNames].join(",");
}

async function buildPrAndRelayAcquirers(options: FleetEventAcquirerOptions): Promise<FleetEvents> {
  const { config, workspaceDir, state, repoManager, runtime, intervalSeconds, verbose } = options;

  // `sync_team_prs` hands teammates' code to the coding agent; refuse to
  // start unless every opted-in repo's effective env names a sandbox.
  assertTeamPrSyncSandbox(config, workspaceDir);

  const { fleetGitHubSlugs } = await import("./fleet-events");
  const { RELAY_BOT_LOGIN } = await import("../relay/connect");
  const { relayState, relayUrl, usesHostedApp } = await resolveFleetGitHubHosting(workspaceDir);
  const relayToken = relayState?.relayToken;
  const relayEnabled = Boolean(relayToken && relayUrl);
  const { createRelayFeedbackGate } = await import("../relay/feedback-gate");
  const relayGate = createRelayFeedbackGate({
    relayEnabled,
    workspaceDir,
    healthGraceMs: Math.max(90, intervalSeconds * 2) * 1000,
    repos: () => fleetGitHubSlugs(config),
  });

  // Hosted workspaces use the central App only for event delivery. All
  // follow-up GitHub reads/writes stay local and authenticate with the user's
  // GITHUB_TOKEN. Without a relay, preserve the customer-owned App-first path
  // for air-gapped/direct installations (with PAT fallback).
  const { GITHUB_AUTH_MODE_ENV, GitHubReviewsClient } = await import("../code-host/github/reviews");
  process.env[GITHUB_AUTH_MODE_ENV] = usesHostedApp ? "token-only" : "app-first";
  if (usesHostedApp) addBotAlias(RELAY_BOT_LOGIN);

  let github: FleetGitHubFollowUps | undefined;
  if (hasFleetGitHubCredentials(config, workspaceDir, fleetGitHubSlugs(config), usesHostedApp)) {
    const { buildFleetGitHubFollowUps } = await import("./fleet-github-follow-ups");
    github = await buildFleetGitHubFollowUps(
      options,
      createFleetGitHubClientResolver(config, workspaceDir, usesHostedApp, GitHubReviewsClient),
      relayGate,
    );
  } else if (verbose) {
    console.log(
      usesHostedApp
        ? "   [fleet] GITHUB_TOKEN not set; central-App events can arrive, but GitHub review/mention handling is disabled."
        : "   [fleet] GITHUB_TOKEN or complete custom GitHub App credentials not set; review/mention acquirers disabled.",
    );
  }

  const { buildGitLabFleetAcquirers } = await import("./gitlab-fleet-events");
  const gitlab = await buildGitLabFleetAcquirers({
    config,
    workspaceDir,
    state,
    repoManager,
    intervalSeconds,
    runtime,
    supervisor: options.supervisor,
    verbose,
  });

  const acquirers: Acquirer[] = [...(github?.acquirers ?? []), ...gitlab.acquirers];
  if (relayState || process.env.WORKER_RELAY_URL) {
    if (!relayToken) {
      console.warn(
        "⚠️  Relay is configured but no relay token is stored in the workspace — re-run `devintern worker init`. Polling continues.",
      );
    } else if (relayUrl) {
      const { buildFleetRelayAcquirers } = await import("./fleet-relay-acquirers");
      acquirers.push(
        ...(await buildFleetRelayAcquirers(options, {
          relayUrl,
          relayToken,
          taskSources: relayTaskSources(options),
          github: github?.handlers,
          gitlab,
          onPollSuccess: relayGate.noteRelaySuccess,
        })),
      );
    }
  }

  return { acquirers, controls: github?.controls };
}
