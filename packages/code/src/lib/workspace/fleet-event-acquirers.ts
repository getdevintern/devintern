import { AUTOMATIONS_ONLY_REASON, isAutomationsOnly } from "./worker-mode";
import { createGitHubCiProvider } from "../code-host/github/ci-provider";
import { parseEnvInteger } from "../config/env-integer";
import { RunStore } from "../state/run-recorder";
import { settleInProgressCiFixRun } from "../state/orphaned-follow-ups";
import type { MergeStateAnswer } from "../dependencies/gate";
import type { TaskExecutionResult } from "../acquirers/task-polling";
import type {
  ConflictWindowStatus,
  ConflictWindowTriggerOutcome,
} from "../acquirers/review-polling";
import type { ChangeDetector } from "../acquirers/change-detector";
import type { TeamConfig, WorkspaceConfig } from "./config";
import { buildFleetEventEnv, gitHubSlugFromRemote } from "./env";
import { buildFleetDelegation } from "./fleet-delegation";
import { createGatedFleetTaskExecutor, resolveActionedSource } from "./fleet-executor";
import { branchHeadShaFetcher, relayMentionGitHub, reviewFeedGitHub } from "./fleet-mention-github";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";
import { assertTeamPrSyncSandbox, teamAutoMergeSlugs, teamPrSyncSlugs } from "./team-pr-sync";
import type { FleetTask, RepoManagerLike } from "./fleet-executor";
import type { openWorkspaceState } from "./state";
import type { TaskSupervisor } from "../worker/supervisor";
import { runHarnessForRecording } from "../worker/failover";
import type { TaskTrackerClient } from "../trackers/client";
import type { WorkerReloadRegistry } from "./worker-runtime";
import { manageMentionSweeps } from "./mention-sweep-manager";

type FleetGitHubClient = import("../code-host/github/reviews").GitHubReviewsClient;
type AutoMergeWatcherAcquirer = import("../acquirers/auto-merge-watcher").AutoMergeWatcherAcquirer;
type AutoMergeWatcherOptions = import("../acquirers/auto-merge-watcher").AutoMergeWatcherOptions;
type AutoMergeWatcherStatus = import("../acquirers/auto-merge-watcher").AutoMergeWatcherStatus;
type WorkerState = import("../state/worker-state").WorkerState;
type WebhookQueue = import("../state/webhook-queue").WebhookQueue;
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

/**
 * Resolve the GitHub credential used for events in one workspace repository.
 *
 * Uses the same credentials as the follow-up runs that push to the PR
 * ({@link buildFleetEventEnv}), so API calls read PRs with the account that
 * pushed them.
 */
export function fleetGitHubTokenForRepo(
  config: WorkspaceConfig,
  workspaceDir: string,
  slug: string,
): string | undefined {
  const repo = config.repos.find(
    (candidate) =>
      (candidate.env.GITHUB_REPO ?? gitHubSlugFromRemote(candidate.remote))?.toLowerCase() ===
      slug.toLowerCase(),
  );
  if (!repo) return process.env.GITHUB_TOKEN;
  return buildFleetEventEnv(config, repo, workspaceDir).GITHUB_TOKEN;
}

/**
 * Whether the workspace's GitHub events arrive through the hosted relay App.
 * Relay-hosted workspaces authenticate follow-up GitHub calls `token-only`;
 * everything else stays `app-first`. Every fleet GitHub client builder calls
 * this directly so the choice never depends on which builder ran first.
 */
export async function resolveFleetGitHubHosting(workspaceDir: string): Promise<{
  relayState: import("../relay/connect").RelayConnectState | null;
  relayUrl: string;
  usesHostedApp: boolean;
}> {
  const { hasGitHubRelayRouting, loadRelayState } = await import("../relay/connect");
  const relayState = loadRelayState(workspaceDir);
  const relayUrl =
    process.env.WORKER_RELAY_URL?.replace(/\/+$/, "") || (relayState?.relayUrl ?? "");
  // Accept a live legacy repo registration at runtime as well as the newer
  // verified-id marker. The latter remains required when establishing a new
  // pairing, but upgrading must not disable an already-delivering relay.
  const usesHostedApp = Boolean(relayUrl && hasGitHubRelayRouting(relayState));
  return { relayState, relayUrl, usesHostedApp };
}

export function createFleetGitHubClientResolver(
  config: WorkspaceConfig,
  workspaceDir: string,
  usesHostedApp: boolean,
  Client: typeof import("../code-host/github/reviews").GitHubReviewsClient,
): (slug: string) => import("../code-host/github/reviews").GitHubReviewsClient {
  const clients = new Map<
    string,
    { token: string | undefined; client: import("../code-host/github/reviews").GitHubReviewsClient }
  >();
  return (slug) => {
    const token = fleetGitHubTokenForRepo(config, workspaceDir, slug);
    const cached = clients.get(slug);
    if (cached && cached.token === token) return cached.client;
    const client = new Client({ authMode: usesHostedApp ? "token-only" : "app-first", token });
    clients.set(slug, { token, client });
    return client;
  };
}

function hasFleetGitHubCredentials(
  config: WorkspaceConfig,
  workspaceDir: string,
  slugs: string[],
  usesHostedApp: boolean,
): boolean {
  const hasCustomAppCredentials = Boolean(
    process.env.GITHUB_APP_ID &&
    (process.env.GITHUB_APP_PRIVATE_KEY_PATH || process.env.GITHUB_APP_PRIVATE_KEY_BASE64),
  );
  return (
    Boolean(process.env.GITHUB_TOKEN) ||
    (!usesHostedApp && hasCustomAppCredentials) ||
    slugs.some((slug) => Boolean(fleetGitHubTokenForRepo(config, workspaceDir, slug)))
  );
}

/** Build the CI provider used by the fleet's CI-failure watcher. */
function buildFleetCiProvider(
  gh: (slug: string) => FleetGitHubClient,
  ownerOf: (slug: string) => string,
  nameOf: (slug: string) => string,
  isGitHubNotFound: (error: unknown) => boolean,
) {
  return createGitHubCiProvider({
    fetchPr: async (repo, n, etag) => {
      try {
        return await gh(repo).conditionalGet(
          `/repos/${repo}/pulls/${n}`,
          ownerOf(repo),
          nameOf(repo),
          etag,
        );
      } catch (error) {
        if (isGitHubNotFound(error)) {
          return { data: null, notModified: false, gone: true };
        }
        throw error;
      }
    },
    fetchWorkflowRuns: async (repo, sha, etag) => {
      const result = await gh(repo).conditionalGet<{
        workflow_runs: import("../code-host/github/reviews-types").WorkflowRunSummary[];
      }>(
        `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
        ownerOf(repo),
        nameOf(repo),
        etag,
      );
      return {
        data: result.data?.workflow_runs ?? null,
        etag: result.etag,
        notModified: result.notModified,
      };
    },
    fetchCommitStatus: (repo, sha, etag) =>
      gh(repo).getCombinedStatus(ownerOf(repo), nameOf(repo), sha, etag),
    fetchFailingJobLogs: async (repo, sha) => {
      const owner = ownerOf(repo);
      const name = nameOf(repo);
      const runs = await gh(repo)
        .getWorkflowRunsForSha(owner, name, sha)
        .catch(() => []);
      const chunks: string[] = [];
      for (const run of runs.slice(0, 3)) {
        const jobs = await gh(repo)
          .getWorkflowRunJobs(owner, name, run.id)
          .catch(() => []);
        for (const job of jobs
          .filter(
            (candidate) =>
              candidate.conclusion === "failure" || candidate.conclusion === "timed_out",
          )
          .slice(0, 5)) {
          const log = await gh(repo)
            .getJobLogs(owner, name, job.id)
            .catch(() => null);
          if (log) chunks.push(`## Job: ${job.name}\n${log}`);
        }
      }
      return chunks.length > 0 ? chunks.join("\n\n") : null;
    },
    postComment: (repo, n, body) =>
      gh(repo).postPullRequestComment(ownerOf(repo), nameOf(repo), n, body),
  });
}

/**
 * Auto-merge watcher (off by default): same PR registry and supervisor as
 * reviews; the switch and policy are read live so reloads need no restart.
 */
async function buildAutoMergeWatcher(params: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: WorkerState;
  queue: WebhookQueue;
  gh: (slug: string) => FleetGitHubClient;
  mergePr: AutoMergeWatcherOptions["mergePr"];
  runStore: RunStore;
  intervalSeconds: number;
  verbose: boolean | undefined;
  isStackedBase?: AutoMergeWatcherOptions["isStackedBase"];
}): Promise<AutoMergeWatcherAcquirer> {
  const { config, gh, workspaceDir } = params;
  const { AutoMergeWatcherAcquirer: Watcher, DEFAULT_AUTO_MERGE_QUIET_SECONDS } =
    await import("../acquirers/auto-merge-watcher");
  const { isGitHubNotFound } = await import("../code-host/github/github-errors");
  const { fleetAutoMergePolicyFingerprint } = await import("./fleet-events");
  const { OPEN_PR_LIST_PAGE_SIZE } = await import("../acquirers/team-pr-sweep");
  const settings = config.workspace.autoMerge;
  if (
    settings.enabled &&
    !settings.review &&
    settings.safePaths.length === 0 &&
    config.repos.every((repo) => !repo.autoMergeSafePaths?.length)
  ) {
    console.warn(
      "⚠️  [workspace].auto_merge is on with auto_merge_review = false and no " +
        "auto_merge_safe_paths, so no pull request can ever qualify.",
    );
  }
  return new Watcher({
    intervalSeconds: params.intervalSeconds,
    enabled: () => config.workspace.autoMerge.enabled,
    workerState: params.workerState,
    queue: params.queue,
    fetchPr: async (repo, n, etag) => {
      const [owner = "", name = ""] = repo.split("/");
      try {
        return await gh(repo).conditionalGet(`/repos/${repo}/pulls/${n}`, owner, name, etag);
      } catch (error) {
        if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
        throw error;
      }
    },
    mergePr: params.mergePr,
    runStore: params.runStore,
    // Only a run that can reach the agent review names a harness: the pinned
    // review agent, otherwise the failover entry that is active right now.
    harness: () =>
      config.workspace.autoMerge.review
        ? runHarnessForRecording(config.workspace.autoMerge.agent?.harness)
        : undefined,
    policyFingerprint: (slug) => fleetAutoMergePolicyFingerprint(config, slug, workspaceDir),
    recheckOnPush: () => config.workspace.autoMerge.recheckOnPush,
    isStackedBase: params.isStackedBase,
    // Factory form: reloads toggling `auto_merge_team_prs` apply next tick.
    teamPrRepos: () => teamAutoMergeSlugs(config),
    listOpenPullRequests: async (repo, etag) => {
      const [owner = "", name = ""] = repo.split("/");
      try {
        return await gh(repo).conditionalGet(
          `/repos/${repo}/pulls?state=open&per_page=${OPEN_PR_LIST_PAGE_SIZE}`,
          owner,
          name,
          etag,
        );
      } catch (error) {
        if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
        throw error;
      }
    },
    quietSeconds: parseEnvInteger(
      "WORKER_AUTO_MERGE_QUIET_SECONDS",
      DEFAULT_AUTO_MERGE_QUIET_SECONDS,
      { min: 0 },
    ),
    verbose: params.verbose,
  });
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
): Promise<import("../../worker").Acquirer[]> {
  return (await buildFleetEvents(options)).acquirers;
}

/** Fleet event acquirers plus their dashboard controls (absent without GitHub credentials). */
export interface FleetEvents {
  acquirers: import("../../worker").Acquirer[];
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

async function buildPrAndRelayAcquirers(options: FleetEventAcquirerOptions): Promise<FleetEvents> {
  const { config, workspaceDir, state, repoManager, intervalSeconds, verbose } = options;
  const taskSources: RelayTaskSourceRuntime[] =
    options.sources ??
    (options.searchTasks
      ? [
          {
            tracker: config.defaults.tracker,
            query: () => {
              const query = options.query;
              return typeof query === "function" ? query() : query;
            },
            searchTasks: options.searchTasks,
          },
        ]
      : []);
  const { runtime } = options;
  // New sweeps attached by a reload start on the live cadence.
  const currentIntervalSeconds = () => runtime?.pollIntervalSeconds() ?? intervalSeconds;
  const acquirers: import("../../worker").Acquirer[] = [];
  let controls: FleetEventControls | undefined;

  // `sync_team_prs` hands teammates' code to the coding agent; refuse to
  // start unless every opted-in repo's effective env names a sandbox.
  assertTeamPrSyncSandbox(config, workspaceDir);

  const {
    createFleetAddressPr,
    createFleetAutoMerge,
    createFleetCiFix,
    coalescePrFeedbackRuns,
    createFleetResolveConflicts,
    createFleetMentionHandler,
    createDashboardFeedbackDispatcher,
    createFleetRelayTaskDispatcher,
    createFleetTaskEvaluator,
    fleetGitHubSlugs,
  } = await import("./fleet-events");

  const { RELAY_BOT_LOGIN } = await import("../relay/connect");
  const { relayState, relayUrl, usesHostedApp } = await resolveFleetGitHubHosting(workspaceDir);
  const relayToken = relayState?.relayToken;
  const relayEnabled = Boolean(relayToken && relayUrl);
  let relayLastSuccessAt = 0;
  const relayHealthGraceMs = Math.max(90, intervalSeconds * 2) * 1000;
  const shouldPollFeedback = () =>
    !relayEnabled ||
    relayLastSuccessAt === 0 ||
    Date.now() - relayLastSuccessAt >= relayHealthGraceMs;

  // Hosted workspaces use the central App only for event delivery. All
  // follow-up GitHub reads/writes stay local and authenticate with the user's
  // GITHUB_TOKEN. Without a relay, preserve the customer-owned App-first path
  // for air-gapped/direct installations (with PAT fallback).
  const { GITHUB_AUTH_MODE_ENV, GitHubReviewsClient } = await import("../code-host/github/reviews");
  process.env[GITHUB_AUTH_MODE_ENV] = usesHostedApp ? "token-only" : "app-first";

  if (usesHostedApp) {
    const aliasNames = new Set(
      (process.env.GITHUB_BOT_ALIASES ?? "")
        .split(",")
        .map((alias) => alias.trim())
        .filter(Boolean),
    );
    aliasNames.add(RELAY_BOT_LOGIN);
    process.env.GITHUB_BOT_ALIASES = [...aliasNames].join(",");
  }

  const slugs = fleetGitHubSlugs(config);
  const hasGitHubCreds = hasFleetGitHubCredentials(config, workspaceDir, slugs, usesHostedApp);
  let githubFor: ((slug: string) => FleetGitHubClient) | undefined;
  let addressPr: ((repo: string, prNumber: number) => Promise<TaskExecutionResult>) | undefined;
  let handleMention: import("./fleet-events").FleetMentionHandler | undefined;

  // Built whenever credentials exist — even with zero GitHub repos today —
  // so a repo added to the config at runtime gets full event coverage.
  if (hasGitHubCreds) {
    githubFor = createFleetGitHubClientResolver(
      config,
      workspaceDir,
      usesHostedApp,
      GitHubReviewsClient,
    );
    const gh = githubFor;
    const ownerOf = (slug: string) => slug.split("/")[0] as string;
    const nameOf = (slug: string) => slug.split("/")[1] as string;

    const eventDeps = {
      config,
      workspaceDir,
      repoManager,
      userHasPushAccess: (owner: string, repo: string, user: string) =>
        // Throwing variant: a transient permission-API error must be retried by
        // the relay / mention sweep, not treated as a denial.
        gh(`${owner}/${repo}`).userHasPushAccessOrThrow(owner, repo, user),
      closedPrMentions: {
        getPrState: (slug: string, prNumber: number) =>
          gh(slug).getPullRequest(ownerOf(slug), nameOf(slug), prNumber),
        postPrComment: (slug: string, prNumber: number, body: string) =>
          gh(slug).postPullRequestComment(ownerOf(slug), nameOf(slug), prNumber, body),
      },
      verbose,
      supervisor: options.supervisor,
    };
    const fleetAddressPr = coalescePrFeedbackRuns(createFleetAddressPr(eventDeps));
    addressPr = fleetAddressPr;
    const resolveConflicts = createFleetResolveConflicts(eventDeps);
    const fleetHandleMention = createFleetMentionHandler(eventDeps, fleetAddressPr);
    handleMention = fleetHandleMention;

    // Tier 1: the agent's own PRs (central agent_prs registry is repo-keyed,
    // so one acquirer covers the whole fleet).
    const { ReviewPollingAcquirer, OPEN_PR_LIST_PAGE_SIZE } =
      await import("../acquirers/review-polling");
    const { isGitHubNotFound } = await import("../code-host/github/github-errors");
    const runStore = new RunStore(state.dbPath);
    const reviewAcquirer = new ReviewPollingAcquirer({
      intervalSeconds,
      shouldPollFeedback,
      workerState: state.workerState,
      queue: state.queue,
      // Read at run time so a live reload of the conflict agent applies.
      harness: () => config.workspace.conflictAgent?.harness,
      github: {
        fetchPr: async (repo, n, etag) => {
          try {
            return await gh(repo).conditionalGet(
              `/repos/${repo}/pulls/${n}`,
              ownerOf(repo),
              nameOf(repo),
              etag,
            );
          } catch (error) {
            if (isGitHubNotFound(error)) {
              // Deletion and missing repository access both return 404.
              // Preserve the watch until a closed PR state is confirmed.
              return { data: null, notModified: false, gone: true };
            }
            throw error;
          }
        },
        fetchReviews: (repo, n, etag) =>
          gh(repo).conditionalGet(
            `/repos/${repo}/pulls/${n}/reviews?per_page=100`,
            ownerOf(repo),
            nameOf(repo),
            etag,
          ),
        fetchReviewCommentsSince: async (repo, n, sinceIso) => {
          const result = await gh(repo).conditionalGet<
            Array<{ id: number; user: { login: string; type: string }; created_at: string }>
          >(
            `/repos/${repo}/pulls/${n}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`,
            ownerOf(repo),
            nameOf(repo),
          );
          return result.data ?? [];
        },
        // Throwing variant: the poller fails closed and retries next cycle.
        userHasPushAccess: (repo, login) =>
          gh(repo).userHasPushAccessOrThrow(ownerOf(repo), nameOf(repo), login),
        fetchBranchHeadSha: branchHeadShaFetcher(gh, isGitHubNotFound),
        listOpenPullRequests: async (repo, etag) => {
          try {
            return await gh(repo).conditionalGet(
              `/repos/${repo}/pulls?state=open&per_page=${OPEN_PR_LIST_PAGE_SIZE}`,
              ownerOf(repo),
              nameOf(repo),
              etag,
            );
          } catch (error) {
            if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
            throw error;
          }
        },
      },
      addressPr: fleetAddressPr,
      resolveConflicts,
      conflictSchedule: config.workspace.conflictSchedule,
      conflictResolution: config.workspace.conflictResolution,
      quietPeriodSeconds: parseEnvInteger("WORKER_BASE_SYNC_QUIET_SECONDS", 30, { min: 0 }),
      // Syncs run in the background; the supervisor admits them as
      // `pr_worktree` jobs (per-repo limit, one job per PR). Without a
      // supervisor nothing else bounds them, so keep them one at a time.
      maxConcurrentBaseSyncs: () =>
        options.supervisor ? config.workspace.execution.maxConcurrency : 1,
      runStore,
      // Factory form: repos added at runtime become watchable without a
      // restart (a static list would pin the startup slug set).
      allowedRepos: () => fleetGitHubSlugs(config),
      // Factory form for the same reason: reloads toggling `sync_team_prs`
      // apply on the next tick (and prune per-repo state when turned off).
      syncTeamPrsRepos: () => teamPrSyncSlugs(config),
      verbose,
    });
    acquirers.push(reviewAcquirer);

    // CI failure repair uses the same durable agent-PR registry, repo
    // worktree, per-PR lock, and workspace supervisor as reviews.
    const { CiFailureWatcherAcquirer, CI_FIX_INCOMPLETE_REASON } =
      await import("../acquirers/ci-failure-watcher");
    const fixPr = createFleetCiFix(eventDeps);
    const ciWatcher = new CiFailureWatcherAcquirer({
      intervalSeconds,
      enabled: () => config.workspace.ciFailureFix,
      workerState: state.workerState,
      queue: state.queue,
      provider: buildFleetCiProvider(gh, ownerOf, nameOf, isGitHubNotFound),
      fixPr,
      settleCiFixRun: (repo, prNumber) => {
        settleInProgressCiFixRun(runStore, repo, prNumber, CI_FIX_INCOMPLETE_REASON);
      },
      verbose,
    });
    acquirers.push(ciWatcher);
    runtime?.onPollIntervalChange((seconds) => ciWatcher.updateInterval(seconds));

    const autoMergeWatcher = await buildAutoMergeWatcher({
      config,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      gh,
      mergePr: createFleetAutoMerge(eventDeps),
      runStore,
      intervalSeconds,
      verbose,
      isStackedBase: options.isStackedBase,
    });
    acquirers.push(autoMergeWatcher);
    runtime?.onPollIntervalChange((seconds) => autoMergeWatcher.updateInterval(seconds));

    // Tier 2: one mention sweep per GitHub repo (cursor sources are already
    // namespaced by slug). The permission gate runs in the fleet handler.
    // Sweeps are map-managed so live config reloads can attach sweeps for
    // newly added repos and stop them for removed ones.
    const { MentionSweepAcquirer, collectReviewsSince } =
      await import("../acquirers/mention-sweep");
    type MentionSweep = import("../acquirers/mention-sweep").MentionSweepAcquirer;
    const createMentionSweep = (slug: string): MentionSweep => {
      const [repoOwner, repoName] = slug.split("/") as [string, string];
      return new MentionSweepAcquirer({
        repo: slug,
        intervalSeconds: currentIntervalSeconds(),
        shouldPollFeedback,
        workerState: state.workerState,
        queue: state.queue,
        github: {
          fetchIssueCommentsSince: async (sinceIso) => {
            const result = await gh(slug).conditionalGet<
              Array<{
                id: number;
                body: string | null;
                user: { login: string; type: string };
                created_at: string;
                html_url: string;
                issue_url?: string;
              }>
            >(
              `/repos/${slug}/issues/comments?since=${encodeURIComponent(sinceIso)}&per_page=100&sort=created&direction=asc`,
              repoOwner,
              repoName,
            );
            return result.data ?? [];
          },
          fetchReviewCommentsSince: async (sinceIso) => {
            const result = await gh(slug).conditionalGet<
              Array<{
                id: number;
                body: string | null;
                user: { login: string; type: string };
                created_at: string;
                html_url: string;
                pull_request_url?: string;
              }>
            >(
              `/repos/${slug}/pulls/comments?since=${encodeURIComponent(sinceIso)}&per_page=100&sort=created&direction=asc`,
              repoOwner,
              repoName,
            );
            return result.data ?? [];
          },
          getBotUsername: () => gh(slug).getBotUsername(repoOwner, repoName),
          getPr: async (prNumber) => {
            const pr = await gh(slug).getPullRequest(repoOwner, repoName, prNumber);
            return {
              number: pr.number,
              state: pr.state,
              headRepoFullName: pr.head.repo?.full_name,
              maintainerCanModify: pr.maintainer_can_modify,
            };
          },
          postComment: async (prNumber, body) => {
            await gh(slug).postPullRequestComment(repoOwner, repoName, prNumber, body);
          },
          userHasPushAccess: (login) =>
            gh(slug).userHasPushAccessOrThrow(repoOwner, repoName, login),
          fetchReviewsSince: (sinceIso) =>
            collectReviewsSince(reviewFeedGitHub(gh(slug), slug), sinceIso),
        },
        handleMention: (comment, prNumber, kind) =>
          fleetHandleMention(slug, comment, prNumber, kind),
        verbose,
      });
    };
    const mentionSweeps = manageMentionSweeps(
      runtime,
      () => fleetGitHubSlugs(config),
      createMentionSweep,
    );
    acquirers.push(...mentionSweeps.initial);
    runtime?.onConfigApplied(() =>
      reviewAcquirer.updateConflictResolution(
        config.workspace.conflictResolution,
        config.workspace.conflictSchedule,
      ),
    );
    controls = {
      mentionSweepRepos: () => mentionSweeps.repos(),
      conflictWindowStatus: () => reviewAcquirer.conflictWindowStatus(),
      openConflictWindowNow: () => reviewAcquirer.openConflictWindowNow(),
      autoMergeStatus: () => autoMergeWatcher.status(),
      runAutoMergeNow: () => autoMergeWatcher.runNow(),
      dispatchDashboardFeedback: createDashboardFeedbackDispatcher(fleetAddressPr),
    };
  } else if (verbose) {
    console.log(
      hasGitHubCreds
        ? "   [fleet] no GitHub repos configured yet; mention sweeps attach on config changes."
        : usesHostedApp
          ? "   [fleet] GITHUB_TOKEN not set; central-App events can arrive, but GitHub review/mention handling is disabled."
          : "   [fleet] GITHUB_TOKEN or complete custom GitHub App credentials not set; review/mention acquirers disabled.",
    );
  }

  const { buildGitLabFleetAcquirers } = await import("./gitlab-fleet-events");
  const gitlabEvents = await buildGitLabFleetAcquirers({
    config,
    workspaceDir,
    state,
    repoManager,
    intervalSeconds,
    runtime,
    supervisor: options.supervisor,
    verbose,
  });
  acquirers.push(...gitlabEvents.acquirers);
  const reconcileGitLabRelay = gitlabEvents.reconcile;

  // Mode 2 relay is independent of GitHub polling credentials: tracker
  // envelopes only need the active tracker client. PR envelopes use the
  // GitHub handlers when those credentials are available.
  if (relayState || process.env.WORKER_RELAY_URL) {
    if (!relayToken) {
      console.warn(
        "⚠️  Relay is configured but no relay token is stored in the workspace — re-run `devintern worker init`. Polling continues.",
      );
    } else if (relayUrl) {
      const relayWorker = await startRelayWorkerIdentity(options, relayUrl, relayToken);
      await startRelayAutoVerify(options, relayUrl, relayToken);
      const { RelayAcquirer } = await import("../relay/acquirer");
      const { createRelayMentionHandlers } = await import("../relay/mention-handlers");
      const relayGitHub = githubFor;
      const relayHandleMention = handleMention;
      const relayMentions =
        relayGitHub && relayHandleMention
          ? createRelayMentionHandlers({
              queue: state.queue,
              handleMention: relayHandleMention,
              verbose,
              github: (repo) => relayMentionGitHub(relayGitHub(repo), repo),
            })
          : undefined;
      const relayTaskSources = taskSources.map((source) => {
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
      const evaluateTask = createFleetRelayTaskDispatcher({
        sources: relayTaskSources,
        verbose,
      });

      const delegation = buildFleetDelegation({
        config,
        workspaceDir,
        state,
        repoManager,
        sources: taskSources,
        supervisor: options.supervisor,
        addressPr,
        runtime,
        intervalSeconds,
        workerLabel: relayWorker.label,
        verbose,
      });
      if (delegation) acquirers.push(delegation.acquirer);

      acquirers.push(
        new RelayAcquirer({
          relayUrl,
          relayToken,
          initialCursor: relayWorker.initialCursor,
          workerLabel: relayWorker.label,
          workerState: state.workerState,
          queue: state.queue,
          isAgentPr: (repo, prNumber) =>
            state.workerState.listOpenAgentPrs(repo).some((pr) => pr.prNumber === prNumber),
          handlers: {
            addressPr: async (repo, prNumber) => {
              if (addressPr) return addressPr(repo, prNumber);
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
            evaluateTask,
            ...delegation?.handlers,
            reconcileCodeHost: async (envelope) => {
              if (envelope.codeHost.provider !== "gitlab") return;
              if (!reconcileGitLabRelay) {
                if (verbose) {
                  console.log(
                    `   [relay] ignoring GitLab hint for ${envelope.codeHost.projectPath}: ` +
                      "no matching local code-host credentials",
                  );
                }
                return;
              }
              await reconcileGitLabRelay(envelope);
            },
          },
          onPollSuccess: () => {
            relayLastSuccessAt = Date.now();
          },
          verbose,
        }),
      );
    }
  }

  return { acquirers, controls };
}

/**
 * Build the injected-task acquirer's merge-state lookup: ask GitHub whether a
 * dependency PR the gate waits on (closed with an unknown reason, or still
 * `open` in the registry, or merged without a host merge time the gate needs
 * to order stacked merges) merged or closed, and record the answer (with
 * GitHub's `merged_at` and base ref for a merge) in `agent_prs`, so the
 * dependency gate (and later readers) never ask again.
 * The open case covers workspaces where no review poller watches the PR
 * (e.g. no fleet GitHub credentials). An open PR returns `null`.
 *
 * Only GitHub repos are looked up; GitLab pollers record the outcome when they
 * observe the close, and anything unresolvable (e.g. Bitbucket) stays unknown
 * (the dependent keeps waiting). Auth follows the mode the event wiring chose
 * (`token-only` for relay-hosted workspaces, else `app-first`).
 */
export function createDependencyMergeStateResolver(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: Pick<WorkerState, "markAgentPrClosed">;
}): (lookup: { repo: string; pr: { number: number } }) => Promise<MergeStateAnswer | null> {
  const { config, workspaceDir, workerState } = options;
  let resolver: ((slug: string) => FleetGitHubClient) | undefined;
  return async ({ repo, pr }) => {
    const repoConfig = config.repos.find((candidate) => candidate.name === repo);
    const slug = repoConfig
      ? (repoConfig.env.GITHUB_REPO ?? gitHubSlugFromRemote(repoConfig.remote))
      : undefined;
    if (!slug) return null;
    const { GITHUB_AUTH_MODE_ENV, GitHubReviewsClient } =
      await import("../code-host/github/reviews");
    const { closeReasonFromPr, mergeDetailsFromPr } = await import("../review/agent-pr-reconciler");
    resolver ??= createFleetGitHubClientResolver(
      config,
      workspaceDir,
      process.env[GITHUB_AUTH_MODE_ENV] === "token-only",
      GitHubReviewsClient,
    );
    const [owner = "", name = ""] = slug.split("/");
    const result = await resolver(slug).conditionalGet<
      import("../review/agent-pr-reconciler").PolledPr
    >(`/repos/${slug}/pulls/${pr.number}`, owner, name);
    if (!result.data) return null;
    const reason = closeReasonFromPr("closed", result.data);
    if (!reason || result.data.state === "open") return null;
    const merge = reason === "merged" ? mergeDetailsFromPr(result.data) : undefined;
    workerState.markAgentPrClosed(slug, pr.number, reason, merge);
    return { state: reason, ...merge };
  };
}
