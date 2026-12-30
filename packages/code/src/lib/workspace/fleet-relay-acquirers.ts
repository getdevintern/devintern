/**
 * The fleet's side of the hosted relay: this worker's relay identity, the
 * handlers for relayed PR, task, delegation and Sentry events, and the
 * acquirer that polls the relay for them.
 */

import type { Acquirer } from "../../worker";
import { RelayAcquirer } from "../relay/acquirer";
import type { RelayHandlers } from "../relay/acquirer";
import { createRelayMentionHandlers } from "../relay/mention-handlers";
import { createSentryEventHandler } from "../relay/sentry-events";
import { AGENT_PR_TRIGGER } from "../review/mention-trigger";
import { buildFleetDelegation } from "./fleet-delegation";
import type { FleetEventAcquirerOptions, RelayTaskSourceRuntime } from "./fleet-event-acquirers";
import { createFleetRelayTaskDispatcher, createFleetTaskEvaluator } from "./fleet-events";
import { createGatedFleetTaskExecutor, resolveActionedSource } from "./fleet-executor";
import type { FleetGitHubHandlers } from "./fleet-github-follow-ups";
import { relayMentionGitHub } from "./fleet-mention-github";
import type { buildGitLabFleetAcquirers } from "./gitlab-fleet-events";
import { skipHeldRelayEvents } from "./held-repos";

/** The relay connection and the local handlers its events are routed to. */
export interface FleetRelayWiring {
  relayUrl: string;
  relayToken: string;
  /** Tracker sources that evaluate relayed task envelopes. */
  taskSources: RelayTaskSourceRuntime[];
  /** Absent without GitHub credentials: PR envelopes are then declined. */
  github: FleetGitHubHandlers | undefined;
  gitlab: Awaited<ReturnType<typeof buildGitLabFleetAcquirers>>;
  onPollSuccess: () => void;
}

/**
 * Verify GitHub repos added after the first pairing without a browser (they
 * verify when they fall under an installation this customer already paired),
 * and publish the verifier for config reloads. Fire-and-forget so a slow or
 * failing relay never blocks worker startup.
 */
async function startRelayAutoVerify(
  options: FleetEventAcquirerOptions,
  relayUrl: string,
  relayToken: string,
): Promise<void> {
  const { createRelayAutoVerifier } = await import("../relay/auto-verify");
  const verifyRelayRepos = createRelayAutoVerifier({
    config: options.config,
    workspaceDir: options.workspaceDir,
    relayUrl,
    relayToken,
    fetchImpl: options.relayFetchImpl,
    verbose: options.verbose,
  });
  options.runtime?.onConfigApplied(() => void verifyRelayRepos());
  void verifyRelayRepos();
}

/**
 * Register (or reuse) this workspace's relay worker identity before polling,
 * claiming the registrations it connected. Never throws: a relay without
 * per-worker routing, or a failed registration, keeps account-level delivery.
 *
 * @returns The cursor a worker without one starts from, and its label
 */
async function startRelayWorkerIdentity(
  options: FleetEventAcquirerOptions,
  relayUrl: string,
  relayToken: string,
): Promise<{ initialCursor?: number; label?: string }> {
  const { describeWorkerConflicts, registerRelayWorker } = await import("../relay/worker-identity");
  try {
    const result = await registerRelayWorker({
      relayToken,
      workingDir: options.workspaceDir,
      relayUrl,
      fetchImpl: options.relayFetchImpl,
    });
    if (result.kind === "unsupported") return {};
    for (const line of describeWorkerConflicts(result.conflicts)) {
      console.warn(`⚠️  [relay] ${line}`);
    }
    return { initialCursor: result.worker.startCursor, label: result.worker.label };
  } catch (error) {
    console.warn(
      `⚠️  [relay] worker identity registration failed (${(error as Error).message}); ` +
        "events keep arriving through the account-level route.",
    );
    const { loadRelayState } = await import("../relay/connect");
    const persisted = loadRelayState(options.workspaceDir)?.worker;
    return persisted ? { initialCursor: persisted.startCursor, label: persisted.label } : {};
  }
}

/** Evaluate relayed task envelopes against the tracker source they belong to. */
function buildRelayTaskEvaluator(
  options: FleetEventAcquirerOptions,
  taskSources: RelayTaskSourceRuntime[],
): RelayHandlers["evaluateTask"] {
  const { config, workspaceDir, state, repoManager, verbose } = options;
  const sources = taskSources.map((source) => {
    const execute = createGatedFleetTaskExecutor(
      {
        config,
        workspaceDir,
        skips: state.skips,
        repoManager,
        team: source.team,
        actionedSource: resolveActionedSource(config, source.team),
        supervisor: options.supervisor,
      },
      {
        source: source.team
          ? `relay:${source.tracker}:${source.team.name}`
          : `relay:${source.tracker}`,
        dependencyGate: source.dependencyGate,
        holdAtOpenPrLimit: true,
      },
    );
    return {
      tracker: source.tracker,
      label: source.team?.name,
      evaluate: createFleetTaskEvaluator({
        query: source.query,
        searchTasks: source.searchTasks,
        execute,
        isTaskActionedUnchanged: source.isTaskActionedUnchanged,
        verbose,
      }),
    };
  });
  return createFleetRelayTaskDispatcher({ sources, verbose });
}

/** Handlers for relayed PR events; without GitHub credentials they only report why. */
function buildRelayPrHandlers(
  options: FleetEventAcquirerOptions,
  github: FleetGitHubHandlers | undefined,
): Required<Pick<RelayHandlers, "addressPr" | "handlePrComment" | "handlePrReview">> {
  const { state, verbose } = options;
  const relayMentions = github
    ? createRelayMentionHandlers({
        queue: state.queue,
        handleMention: github.handleMention,
        verbose,
        github: (repo) => relayMentionGitHub(github.gh(repo), repo),
      })
    : undefined;
  return {
    addressPr: async (repo, prNumber) => {
      if (github) return github.addressPr(repo, prNumber, AGENT_PR_TRIGGER);
      // No GitHub credentials → review envelopes cannot be acted on.
      console.warn(
        `⚠️  [relay] review feedback on ${repo}#${prNumber} cannot be addressed: ` +
          "GITHUB_TOKEN is not set in this relay-backed workspace.",
      );
      return false;
    },
    handlePrComment: async (repo, prNumber, commentId) => {
      if (!relayMentions) {
        if (verbose) {
          console.log(
            `   [relay] ignoring comment on ${repo}#${prNumber}: no GitHub credentials ` +
              "(GITHUB_TOKEN is not set in this relay-backed workspace).",
          );
        }
        return "skipped";
      }
      return relayMentions.handlePrComment(repo, prNumber, commentId);
    },
    handlePrReview: async (repo, prNumber, submittedAt) => {
      if (!relayMentions) {
        if (verbose) {
          console.log(
            `   [relay] ignoring review on non-agent PR ${repo}#${prNumber}: no GitHub credentials.`,
          );
        }
        return "skipped";
      }
      return relayMentions.handlePrReview(repo, prNumber, submittedAt);
    },
  };
}

/** Reconcile a relayed GitLab hint through the local GitLab pollers. */
function buildGitLabReconciler(
  reconcile: FleetRelayWiring["gitlab"]["reconcile"],
  verbose: boolean | undefined,
): NonNullable<RelayHandlers["reconcileCodeHost"]> {
  return async (envelope) => {
    if (envelope.codeHost.provider !== "gitlab") return;
    if (!reconcile) {
      if (verbose) {
        console.log(
          `   [relay] ignoring GitLab hint for ${envelope.codeHost.projectPath}: ` +
            "no matching local code-host credentials",
        );
      }
      return;
    }
    await reconcile(envelope);
  };
}

/**
 * Connect the workspace worker to the relay. Independent of GitHub polling
 * credentials: tracker envelopes only need the active tracker client, and PR
 * envelopes use the GitHub handlers when those credentials are available.
 */
export async function buildFleetRelayAcquirers(
  options: FleetEventAcquirerOptions,
  wiring: FleetRelayWiring,
): Promise<Acquirer[]> {
  const { config, workspaceDir, state, verbose } = options;
  const { relayUrl, relayToken, taskSources, github, gitlab } = wiring;
  const relayWorker = await startRelayWorkerIdentity(options, relayUrl, relayToken);
  await startRelayAutoVerify(options, relayUrl, relayToken);
  const evaluateTask = buildRelayTaskEvaluator(options, taskSources);
  const delegation = buildFleetDelegation({
    config,
    workspaceDir,
    state,
    repoManager: options.repoManager,
    sources: taskSources,
    supervisor: options.supervisor,
    addressPr: github?.addressPr,
    addressMr: gitlab.addressMr,
    runtime: options.runtime,
    intervalSeconds: options.intervalSeconds,
    workerLabel: relayWorker.label,
    verbose,
  });
  const relayAcquirer = new RelayAcquirer({
    relayUrl,
    relayToken,
    initialCursor: relayWorker.initialCursor,
    workerLabel: relayWorker.label,
    workerState: state.workerState,
    queue: state.queue,
    isAgentPr: (repo, prNumber) =>
      state.workerState.listOpenAgentPrs(repo).some((pr) => pr.prNumber === prNumber),
    handlers: skipHeldRelayEvents(config, {
      ...buildRelayPrHandlers(options, github),
      evaluateTask,
      ...delegation?.handlers,
      handleSentryEvent: createSentryEventHandler({
        workspaceDir,
        targets: options.sentryTargets ?? [],
        verbose,
      }),
      reconcileCodeHost: buildGitLabReconciler(gitlab.reconcile, verbose),
    }),
    onPollSuccess: wiring.onPollSuccess,
    verbose,
  });
  return delegation ? [delegation.acquirer, relayAcquirer] : [relayAcquirer];
}
