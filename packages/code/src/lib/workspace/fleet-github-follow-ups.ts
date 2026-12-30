/**
 * GitHub PR follow-ups of the fleet: review polling and base sync, CI repair,
 * auto-merge and mention sweeps, plus the dashboard controls over them.
 */

import { isBaseMergeRequested } from "../acquirers/ci-base-hold";
import {
  CI_FIX_INCOMPLETE_REASON,
  CiFailureWatcherAcquirer,
} from "../acquirers/ci-failure-watcher";
import { collectReviewsSince, MentionSweepAcquirer } from "../acquirers/mention-sweep";
import { ReviewPollingAcquirer } from "../acquirers/review-polling";
import { parseEnvInteger } from "../config/env-integer";
import type { RelayFeedbackGate } from "../relay/feedback-gate";
import { explainedCiFailureIds, latestNoChangeExplanation } from "../review/ci-fix-explanation";
import { AGENT_PR_TRIGGER } from "../review/mention-trigger";
import { settleInProgressCiFixRun } from "../state/orphaned-follow-ups";
import { RunStore } from "../state/run-recorder";
import { runHarnessForRecording } from "../worker/failover";
import type { Acquirer } from "../../worker";
import type { WorkspaceConfig } from "./config";
import { buildFleetEventEnv } from "./env";
import { buildAutoMergeWatcher } from "./fleet-auto-merge-watcher";
import type { FleetEventAcquirerOptions, FleetEventControls } from "./fleet-event-acquirers";
import {
  createDashboardFeedbackDispatcher,
  createFleetAddressPr,
  createFleetAutoMerge,
  createFleetCiFix,
  createFleetMentionHandler,
  createFleetResolveConflicts,
  fleetGitHubSlugs,
} from "./fleet-events";
import type { FleetEventDeps, FleetMentionHandler } from "./fleet-events";
import { findRepoBySlug } from "./fleet-github-access";
import type { FleetGitHubClientResolver } from "./fleet-github-access";
import { mentionSweepOptions } from "./fleet-mention-sweep";
import { buildFleetCiProvider, buildReviewPollingGitHub } from "./fleet-pr-watcher-github";
import { isSlugHeld } from "./held-repos";
import { manageMentionSweeps } from "./mention-sweep-manager";
import { coalescePrFeedbackRuns } from "./pr-feedback-runs";
import type { AddressPr } from "./pr-feedback-runs";
import { teamPrSyncSlugs } from "./team-pr-sync";

/** What the follow-up acquirers share. */
interface FollowUpContext {
  options: FleetEventAcquirerOptions;
  gh: FleetGitHubClientResolver;
  relayGate: RelayFeedbackGate;
  /** Dependencies of the `fleet-events.ts` runners. */
  eventDeps: FleetEventDeps;
  runStore: RunStore;
}

/** The GitHub handlers relayed PR events run through. */
export interface FleetGitHubHandlers {
  gh: FleetGitHubClientResolver;
  addressPr: AddressPr;
  handleMention: FleetMentionHandler;
}

export interface FleetGitHubFollowUps {
  acquirers: Acquirer[];
  controls: FleetEventControls;
  handlers: FleetGitHubHandlers;
}

const ownerAndName = (slug: string) => slug.split("/") as [string, string];

/** Harness to record on a PR run the worker opens for `slug`. */
function fleetRunHarness(
  config: WorkspaceConfig,
  workspaceDir: string,
  slug: string,
  pinned: string | undefined,
): string {
  const repo = pinned ? undefined : findRepoBySlug(config, slug);
  return runHarnessForRecording(
    pinned,
    repo ? buildFleetEventEnv(config, repo, workspaceDir) : undefined,
  );
}

function fleetEventDeps(
  options: FleetEventAcquirerOptions,
  gh: FleetGitHubClientResolver,
): FleetEventDeps {
  const { config, workspaceDir, repoManager, verbose } = options;
  return {
    config,
    workspaceDir,
    repoManager,
    userHasPushAccess: (owner, repo, user) =>
      // Throwing variant: a transient permission-API error must be retried by
      // the relay / mention sweep, not treated as a denial.
      gh(`${owner}/${repo}`).userHasPushAccessOrThrow(owner, repo, user),
    closedPrMentions: {
      getPrState: (slug, prNumber) => gh(slug).getPullRequest(...ownerAndName(slug), prNumber),
      postPrComment: (slug, prNumber, body) =>
        gh(slug).postPullRequestComment(...ownerAndName(slug), prNumber, body),
    },
    verbose,
    supervisor: options.supervisor,
  };
}

/**
 * Tier 1: the agent's own PRs (central agent_prs registry is repo-keyed, so
 * one acquirer covers the whole fleet).
 */
function buildReviewPoller(context: FollowUpContext, addressPr: AddressPr): ReviewPollingAcquirer {
  const { options, gh, relayGate, eventDeps, runStore } = context;
  const { config, workspaceDir, state, intervalSeconds, verbose } = options;
  return new ReviewPollingAcquirer({
    intervalSeconds,
    shouldPollFeedback: relayGate.shouldPollFeedback,
    isRepoHeld: (slug) => isSlugHeld(config, slug),
    workerState: state.workerState,
    queue: state.queue,
    // Read at run time so a live reload of the conflict agent applies.
    harness: (repo) =>
      fleetRunHarness(config, workspaceDir, repo, config.workspace.conflictAgent?.harness),
    github: buildReviewPollingGitHub(gh),
    addressPr: (repo, n) => addressPr(repo, n, AGENT_PR_TRIGGER),
    resolveConflicts: createFleetResolveConflicts(eventDeps),
    baseMergeRequested: (repo, n, headSha) =>
      isBaseMergeRequested(state.workerState, repo, n, headSha),
    conflictSchedule: config.workspace.conflictSchedule,
    conflictResolution: config.workspace.conflictResolution,
    quietPeriodSeconds: parseEnvInteger("WORKER_BASE_SYNC_QUIET_SECONDS", 30, { min: 0 }),
    // Background syncs: the supervisor admits them as `pr_worktree` jobs (per-repo
    // limit, one job per PR). Without one nothing else bounds them: one at a time.
    maxConcurrentBaseSyncs: () =>
      options.supervisor ? config.workspace.execution.maxConcurrency : 1,
    admissionsBlocked: () => options.supervisor?.admissionsBlocked() ?? false,
    runStore,
    // Factory form: repos added at runtime become watchable without a
    // restart (a static list would pin the startup slug set).
    allowedRepos: () => fleetGitHubSlugs(config),
    // Factory form for the same reason: reloads toggling `sync_team_prs`
    // apply on the next tick (and prune per-repo state when turned off).
    syncTeamPrsRepos: () => teamPrSyncSlugs(config),
    verbose,
  });
}

/**
 * CI failure repair uses the same durable agent-PR registry, repo worktree,
 * per-PR lock, and workspace supervisor as reviews.
 */
function buildCiFailureWatcher(context: FollowUpContext): CiFailureWatcherAcquirer {
  const { options, gh, eventDeps, runStore } = context;
  const { config, state, intervalSeconds, verbose } = options;
  return new CiFailureWatcherAcquirer({
    intervalSeconds,
    enabled: () => config.workspace.ciFailureFix,
    watchedChanges: () =>
      state.workerState.listOpenAgentPrs().filter((pr) => !isSlugHeld(config, pr.repo)),
    workerState: state.workerState,
    queue: state.queue,
    provider: buildFleetCiProvider(gh),
    fixPr: createFleetCiFix(eventDeps),
    // Base sync, which does the merge, is off in `disabled` mode.
    canMergeBase: () => config.workspace.conflictResolution !== "disabled",
    admissionsBlocked: () => options.supervisor?.admissionsBlocked() ?? false,
    settleCiFixRun: (repo, prNumber) => {
      settleInProgressCiFixRun(runStore, repo, prNumber, CI_FIX_INCOMPLETE_REASON);
    },
    readNoChangeExplanation: (repo, prNumber, headSha) =>
      latestNoChangeExplanation(runStore, repo, prNumber, headSha),
    readExplainedFailureIds: (repo, prNumber, headSha) =>
      explainedCiFailureIds(runStore, repo, prNumber, headSha),
    verbose,
  });
}

/**
 * Tier 2: one mention sweep per GitHub repo (cursor sources are already
 * namespaced by slug). The permission gate runs in the fleet handler. Sweeps
 * are map-managed so live config reloads can attach sweeps for newly added
 * repos and stop them for removed ones.
 */
function buildMentionSweeps(context: FollowUpContext, handleMention: FleetMentionHandler) {
  const { options, gh, relayGate } = context;
  const { config, state, runtime, intervalSeconds, verbose } = options;
  const createMentionSweep = (slug: string) =>
    new MentionSweepAcquirer(
      mentionSweepOptions(slug, {
        config,
        state,
        gh,
        // New sweeps attached by a reload start on the live cadence.
        intervalSeconds: runtime?.pollIntervalSeconds() ?? intervalSeconds,
        shouldPollFeedback: () => relayGate.shouldPollFeedback(slug),
        handleMention,
        collectReviewsSince,
        verbose,
      }),
    );
  return manageMentionSweeps(runtime, () => fleetGitHubSlugs(config), createMentionSweep);
}

/**
 * Wire every GitHub PR follow-up. Called whenever credentials exist, even with
 * zero GitHub repos today, so a repo added to the config at runtime gets full
 * event coverage.
 */
export async function buildFleetGitHubFollowUps(
  options: FleetEventAcquirerOptions,
  gh: FleetGitHubClientResolver,
  relayGate: RelayFeedbackGate,
): Promise<FleetGitHubFollowUps> {
  const { config, workspaceDir, state, runtime, intervalSeconds, verbose } = options;
  const eventDeps = fleetEventDeps(options, gh);
  const addressPr = coalescePrFeedbackRuns(createFleetAddressPr(eventDeps));
  const handleMention = createFleetMentionHandler(eventDeps, addressPr);
  const runStore = new RunStore(state.dbPath);
  const context: FollowUpContext = { options, gh, relayGate, eventDeps, runStore };

  const reviewAcquirer = buildReviewPoller(context, addressPr);
  const ciWatcher = buildCiFailureWatcher(context);
  runtime?.onPollIntervalChange((seconds) => ciWatcher.updateInterval(seconds));
  const autoMergeWatcher = await buildAutoMergeWatcher({
    config,
    workspaceDir,
    workerState: state.workerState,
    queue: state.queue,
    gh,
    mergePr: createFleetAutoMerge(eventDeps),
    admissionsBlocked: () => options.supervisor?.admissionsBlocked() ?? false,
    runStore,
    intervalSeconds,
    verbose,
    isStackedBase: options.isStackedBase,
    harness: (repo, pinned) => fleetRunHarness(config, workspaceDir, repo, pinned),
  });
  runtime?.onPollIntervalChange((seconds) => autoMergeWatcher.updateInterval(seconds));
  const mentionSweeps = buildMentionSweeps(context, handleMention);
  runtime?.onConfigApplied(() =>
    reviewAcquirer.updateConflictResolution(
      config.workspace.conflictResolution,
      config.workspace.conflictSchedule,
    ),
  );

  return {
    acquirers: [reviewAcquirer, ciWatcher, autoMergeWatcher, ...mentionSweeps.initial],
    controls: {
      mentionSweepRepos: () => mentionSweeps.repos(),
      conflictWindowStatus: () => reviewAcquirer.conflictWindowStatus(),
      openConflictWindowNow: () => reviewAcquirer.openConflictWindowNow(),
      autoMergeStatus: () => autoMergeWatcher.status(),
      runAutoMergeNow: () => autoMergeWatcher.runNow(),
      dispatchDashboardFeedback: createDashboardFeedbackDispatcher(addressPr),
    },
    handlers: { gh, addressPr, handleMention },
  };
}
