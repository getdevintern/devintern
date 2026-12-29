/**
 * Base sync for PRs the review poller watches: when GitHub reports a PR as
 * conflicting with (`dirty`) or behind its base, queue a durable base-sync
 * event and run conflict resolution for it once the quiet period, retry
 * backoff, scheduled window, and concurrency limit allow.
 *
 * The {@link import("./review-polling").ReviewPollingAcquirer} owns one
 * {@link BaseSyncScheduler} and hands it every PR it observes (its own and,
 * with `sync_team_prs`, teammates'). Each sync runs in the background, so one
 * long resolution does not hold up the rest of the tick, and is cancelled when
 * the poller sees its PR close or merge. Event state (attempts,
 * exhaustion, revivals) lives in the webhook queue; this module holds only the
 * per-process defer, capacity, and in-flight bookkeeping.
 */

import { captureError } from "@devintern/utils";

import { runHarnessForRecording } from "../worker/failover";
import { agentPrKey, classifyAgentPrState } from "../review/agent-pr-reconciler";
import type { ConditionalResult, PolledPr } from "../review/agent-pr-reconciler";
import type { CronOrIntervalSchedule } from "../automation/config";
import type { RunStore } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import type { RunFailure } from "../state/run-outcome";
import type { BaseSyncEvent, WebhookQueue } from "../state/webhook-queue";
import type { ConflictResolutionMode } from "../workspace/config";
import type { AutomaticResolveResult } from "./review-cli";
import { isTeamAuthor } from "./team-pr-sweep";

const BASE_SYNC_SOURCE = "github:base-sync";

/**
 * Consecutive `deferred` resolver outcomes tolerated for one base-sync event
 * before it is exhausted. Defers do not consume attempts (they model benign
 * branch movement), so without a cap a deterministic defer would retry
 * silently on every poll tick forever.
 */
const MAX_CONSECUTIVE_DEFERS = 3;

/**
 * Wait before retrying a base sync deferred for lack of harness capacity when
 * the failover chain exposes no reset time.
 */
const CAPACITY_RETRY_FALLBACK_MS = 5 * 60_000;

/** Backoff before the first retry of a failed base-sync event. */
const RETRY_BACKOFF_BASE_MS = 30_000;
const REVIVE_COOLDOWN_BASE_MS = 3 * 60 * 60_000;
const REVIVE_COOLDOWN_MAX_MS = 24 * 60 * 60_000;

/**
 * Wait after an exhausted base sync's last failure before its base branch
 * moving earns it another attempt: 3 hours, doubling per earlier revival, at
 * most a day. A transient failure recovers within hours, while a conflict the
 * agent cannot resolve costs about one run a day instead of one per merge.
 */
export function baseSyncReviveCooldownMs(revivals: number): number {
  return Math.min(REVIVE_COOLDOWN_BASE_MS * 2 ** Math.max(0, revivals), REVIVE_COOLDOWN_MAX_MS);
}

/** Run outcome reason for a base sync cancelled because its PR closed or merged. */
const PR_CLOSED_REASON = "cancelled: the PR closed during base sync";

/** Upper bound on the wait between retries of a failed base-sync event. */
const RETRY_BACKOFF_MAX_MS = 10 * 60_000;

/**
 * Wait required before retrying a base-sync event that has failed `attempts`
 * times: 30s after the first failure, doubling to a 10-minute cap. Keeps
 * persistent failures (bad credentials, repo renamed, agent crash loop) from
 * hammering GitHub and the agent on every poll tick while still retrying.
 */
export function baseSyncRetryBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (attempts - 1), RETRY_BACKOFF_MAX_MS);
}

/**
 * Classify a failed base sync. `aborted` means the conflict agent could not
 * produce a mergeable tree (the merge was rolled back), which is the agent's
 * failure; setup, push, and verification failures are DevIntern's git steps
 * (or the environment).
 *
 * @param result - Resolver result with outcome `failed`
 */
export function baseSyncFailure(result: AutomaticResolveResult): RunFailure {
  // Base churn is external: other PRs landed faster than the merge could settle.
  const outcomeClass =
    result.failureKind === "aborted"
      ? "agent"
      : result.failureKind === "base-churn"
        ? "environment"
        : "internal";
  return failureFromError(result.message, "base_sync", outcomeClass);
}

/**
 * Resolve merge conflicts on one PR at the expected head/base pair. `runId` is
 * the run recorded for this attempt, so the resolver's agent transcripts link
 * to it; absent when recording failed. `signal` aborts when the PR closes or
 * merges: the resolver must stop its agent and not push.
 */
export type ResolveConflicts = (
  repo: string,
  prNumber: number,
  expected: { headSha: string; baseSha: string },
  runId?: number,
  signal?: AbortSignal,
) => Promise<AutomaticResolveResult>;

/** GitHub reads base sync needs (a subset of the poller's client). */
interface BaseSyncGitHub {
  fetchPr(repo: string, prNumber: number, etag?: string): Promise<ConditionalResult<PolledPr>>;
  fetchBranchHeadSha?(repo: string, branch: string): Promise<string | null>;
}

/**
 * Poller settings base sync reads on every use, so live reloads apply. The
 * poller passes its own options object; see `ReviewPollingAcquirerOptions`
 * for what each field means.
 */
export interface BaseSyncSettings {
  queue: WebhookQueue;
  github: BaseSyncGitHub;
  resolveConflicts?: ResolveConflicts;
  /**
   * Whether this PR head wants its base merged in although GitHub does not
   * report it conflicting or behind (its CI ran against a base since fixed).
   */
  baseMergeRequested?: (repo: string, prNumber: number, headSha: string) => boolean;
  conflictResolution?: ConflictResolutionMode;
  conflictSchedule?: CronOrIntervalSchedule;
  quietPeriodSeconds?: number;
  maxConcurrentBaseSyncs?: number | (() => number);
  admissionsBlocked?: () => boolean;
  runStore?: Pick<RunStore, "createRun" | "finishRun">;
  harness?: string | ((repo: string) => string | undefined);
  now?: () => number;
}

/** The scheduled conflict-resolution window, as base sync consults it. */
export interface BaseSyncWindow {
  /** Scheduled mode: are resolution attempts allowed right now? */
  isOpen(now: number): boolean;
  /** Keep an open window draining while conflict work is active. */
  extendForDrain(now: number): void;
}

/** One base-sync event: a PR at a specific base/head pair. */
interface BaseSyncTarget {
  repo: string;
  prNumber: number;
  externalId: string;
  headSha: string;
  baseSha: string;
  /** Teammate PR (team-PR base sync); affects eligibility and logging. */
  external?: boolean;
  /** The merge was asked for, whatever GitHub's mergeability verdict. */
  requested?: boolean;
}

/** A target cleared to run, with the refs re-read just before execution. */
interface BaseSyncRun extends BaseSyncTarget {
  now: number;
  branch: string | undefined;
}

/** A base sync running in the background. */
interface InFlightBaseSync {
  done: Promise<void>;
  /** Aborted when the PR closes or merges. */
  cancel: AbortController;
  repo: string;
  prNumber: number;
  /** Teammate PR, which has no agent-PR registry row. */
  external: boolean;
}

type RefetchResult =
  | { kind: "go"; headSha: string; baseSha: string; branch: string | undefined }
  | { kind: "stop" };

const STOP: RefetchResult = { kind: "stop" };

function baseSyncExternalId(repo: string, prNumber: number, baseSha: string, headSha: string) {
  return `base-sync:${repo}#${prNumber}:${baseSha}:${headSha}`;
}

/** GitHub's verdict that the PR needs its base merged in. */
function needsBaseSync(mergeableState: string | undefined): boolean {
  return mergeableState === "dirty" || mergeableState === "behind";
}

/** Whether the PR's head branch lives in a fork, which the agent cannot push to. */
function isForkHead(repo: string, pr: PolledPr): boolean {
  const headRepo = pr.head?.repo?.full_name;
  return !!headRepo && headRepo.toLowerCase() !== repo.toLowerCase();
}

/** Whether a fresh PR payload still sits at the target's head and base. */
function matchesTarget(fresh: PolledPr, target: BaseSyncTarget): boolean {
  return (
    fresh.state === "open" &&
    fresh.head?.sha === target.headSha &&
    fresh.base?.sha === target.baseSha
  );
}

/** Teammate PRs stay eligible only while non-draft and authored by a team member. */
function teamPrStillEligible(fresh: PolledPr): boolean {
  return fresh.draft !== true && isTeamAuthor(fresh.author_association);
}

/** Run status recorded for a resolver outcome. */
function runStatusFor(result: AutomaticResolveResult): "failed" | "deferred" | "succeeded" {
  if (result.outcome === "failed") return "failed";
  return result.outcome === "deferred" ? "deferred" : "succeeded";
}

/** Detects base-sync work on polled PRs and runs it in the background. */
export class BaseSyncScheduler {
  /** Consecutive `deferred` resolver outcomes per base-sync event. */
  private deferCounts = new Map<string, number>();
  /** Base-sync events waiting for harness capacity, keyed to their retry time. */
  private capacityRetryAt = new Map<string, number>();
  /** Base syncs running in the background, keyed by {@link agentPrKey}. */
  private inFlightBaseSyncs = new Map<string, InFlightBaseSync>();
  /** Base branch tips read this tick (`repo#branch`), so each is fetched once. */
  private branchTips = new Map<string, Promise<string | null>>();

  constructor(
    private readonly name: string,
    private readonly settings: BaseSyncSettings,
    private readonly window: BaseSyncWindow,
  ) {}

  private now(): number {
    return (this.settings.now ?? Date.now)();
  }

  /** Forget branch tips read on the previous tick. */
  beginTick(): void {
    this.branchTips.clear();
  }

  /** Give every event a fresh defer budget (new window or mode change). */
  resetDeferBudget(): void {
    this.deferCounts.clear();
  }

  /** Resolves once every base sync running in the background has settled. */
  async waitForBaseSyncs(): Promise<void> {
    while (this.inFlightBaseSyncs.size > 0) {
      await Promise.all([...this.inFlightBaseSyncs.values()].map((sync) => sync.done));
    }
  }

  /** The PR closed or merged: cancel its running base sync, if it has one. */
  cancelClosedPr(repo: string, prNumber: number): void {
    const key = agentPrKey(repo, prNumber);
    const sync = this.inFlightBaseSyncs.get(key);
    if (sync) this.cancelSync(key, sync);
  }

  /**
   * Cancel running syncs of the agent's own PRs that are no longer in the open
   * registry: other watchers (CI, auto-merge) also record closures, and the
   * poller never fetches those PRs again.
   *
   * @param watchedKeys - {@link agentPrKey} of every PR still open in the registry
   */
  cancelUnwatchedOwnPrs(watchedKeys: ReadonlySet<string>): void {
    for (const [key, sync] of this.inFlightBaseSyncs) {
      if (!sync.external && !watchedKeys.has(key)) this.cancelSync(key, sync);
    }
  }

  /**
   * Cancel running syncs of teammate PRs in `repo` that are no longer open.
   *
   * @param openKeys - {@link agentPrKey} of every open PR in the repository
   */
  cancelUnlistedTeamPrs(repo: string, openKeys: ReadonlySet<string>): void {
    const prefix = agentPrKey(repo, 0).slice(0, -1);
    for (const [key, sync] of this.inFlightBaseSyncs) {
      if (sync.external && key.startsWith(prefix) && !openKeys.has(key)) this.cancelSync(key, sync);
    }
  }

  /**
   * Teammate syncs keep running when their repository leaves the team sweep
   * (a live reload turned it off), so check those PRs for closure directly.
   *
   * @param sweptRepos - Repositories the team sweep still covers this tick
   */
  async cancelClosedUnsweptTeamPrs(sweptRepos: readonly string[]): Promise<void> {
    const swept = new Set(sweptRepos.map((repo) => repo.toLowerCase()));
    for (const [key, sync] of this.inFlightBaseSyncs) {
      if (!sync.external || sync.cancel.signal.aborted) continue;
      if (swept.has(sync.repo.toLowerCase())) continue;
      try {
        const { data } = await this.settings.github.fetchPr(sync.repo, sync.prNumber);
        const lifecycle = classifyAgentPrState(data?.state);
        if (lifecycle === "closed" || lifecycle === "merged") this.cancelSync(key, sync);
      } catch (error) {
        console.warn(`⚠️  [${this.name}] checking ${key} failed: ${(error as Error).message}`);
      }
    }
  }

  private cancelSync(key: string, sync: InFlightBaseSync): void {
    if (sync.cancel.signal.aborted) return;
    console.log(`🛑 [${this.name}] ${key} closed; cancelling its base sync`);
    sync.cancel.abort();
  }

  private baseSyncLimit(): number {
    const raw = this.settings.maxConcurrentBaseSyncs;
    const limit = typeof raw === "function" ? raw() : raw;
    return limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  }

  /**
   * Queue a base-sync event for `pr` when GitHub reports it conflicting or
   * behind, and start the sync once every gate allows it.
   */
  async maybeSyncBase(
    repo: string,
    prNumber: number,
    pr: PolledPr,
    opts: { external?: boolean } = {},
  ): Promise<void> {
    if (!this.settings.resolveConflicts || this.settings.conflictResolution === "disabled") return;
    if (!pr.head?.sha || !pr.base?.sha || !pr.head.ref) return;
    // A sync already running for this PR settles its own event; a head or
    // base that moved meanwhile is picked up on a later tick.
    const syncKey = agentPrKey(repo, prNumber);
    if (this.inFlightBaseSyncs.has(syncKey)) return;

    // The event key includes the head SHA so that new commits on the branch
    // (e.g. after a failed attempt was exhausted) open a fresh event without
    // waiting for the API-reported base SHA to move.
    const target: BaseSyncTarget = {
      repo,
      prNumber,
      externalId: baseSyncExternalId(repo, prNumber, pr.base.sha, pr.head.sha),
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      external: opts.external,
    };
    if (isForkHead(repo, pr)) {
      this.completeForkEvent(target);
      return;
    }

    // GitHub's own mergeability verdict is the source of truth: "dirty"
    // means conflicting with the base, "behind" means mergeable but not up
    // to date. Ancestry checks against the API-reported base.sha are not
    // usable here — the field can lag the real branch tip for days, which
    // makes branches cut from newer main look "already included" and skips
    // them forever. "unknown" just means GitHub is recomputing after a push.
    const reported = needsBaseSync(pr.mergeable_state);
    target.requested =
      !opts.external && this.settings.baseMergeRequested?.(repo, prNumber, pr.head.sha) === true;
    if (!reported) {
      // A definitive non-conflicting verdict means the conflict is gone
      // without a worker run (a human pushed, or merged the base): clear any
      // exhaustion row from an earlier restart loop. An exhausted event never
      // reaches the execution path below, so this is the only place a clean
      // PR clears it. "unknown"/missing must only wait: the PR may still
      // conflict, and the event stays paused until GitHub recomputes.
      this.clearBaseSyncExhaustionIfClean(repo, prNumber, pr.mergeable_state);
      if (!target.requested) return;
    }

    if (!(await this.baseSyncEventOpen(target, pr.base.ref))) return;
    const now = this.now();
    // A requested merge without a conflict needs no agent, so no window either.
    if (!this.readyToRun(target, now, reported)) return;

    // Re-fetch immediately before execution. Any movement leaves the current
    // event pending and consumes no retry; a new base supersedes it immediately.
    const fresh = await this.refetchForBaseSync(target, now);
    if (fresh.kind === "stop") return;
    this.startBaseSync(syncKey, {
      ...target,
      now,
      headSha: fresh.headSha,
      baseSha: fresh.baseSha,
      branch: fresh.branch,
    });
  }

  /** Fork heads cannot be pushed to: record the event once as done, never run it. */
  private completeForkEvent(target: BaseSyncTarget): void {
    const { queue } = this.settings;
    if (queue.hasProcessed(BASE_SYNC_SOURCE, target.externalId)) return;
    this.observe(target);
    queue.completeBaseSyncEvent(BASE_SYNC_SOURCE, target.externalId);
  }

  private observe(target: BaseSyncTarget, now?: number): BaseSyncEvent {
    return this.settings.queue.observeBaseSyncEvent({
      externalId: target.externalId,
      repo: target.repo,
      prNumber: target.prNumber,
      baseSha: target.baseSha,
      headSha: target.headSha,
      now,
    });
  }

  /**
   * Record the event and decide whether it may run now: still pending, past
   * its retry backoff, inside the scheduled window (scheduled mode), past the
   * quiet period, and within the capacity and concurrency limits.
   */
  private readyToRun(target: BaseSyncTarget, now: number, windowed: boolean): boolean {
    const event = this.observe(target, now);
    if (event.status !== "pending") return false;
    // A conflict first seen (or whose head moved) while a scheduled window
    // is open keeps that window draining long enough to resolve it.
    const windowOpen = this.window.isOpen(now);
    if (event.updatedAt === now && windowOpen) this.window.extendForDrain(now);

    // Retry backoff: a previously failed event waits (doubled per further
    // failure) before another attempt. The anchor is the event's own
    // `updated_at`, stamped by the queue's clock at the last meaningful
    // change, so this works across worker restarts too.
    const backoffMs = baseSyncRetryBackoffMs(event.attempts);
    if (backoffMs > 0 && now - event.updatedAt < backoffMs) return false;

    // Scheduled mode, outside the window: the conflict stays queued (the
    // event above is durable) and the agent is not invoked. A manual
    // `devintern resolve-conflicts <pr-url>` still runs on demand; once the
    // PR is no longer conflicting, the mergeability check keeps the queued
    // event out of execution without spending tokens.
    if (windowed && this.settings.conflictSchedule && !windowOpen) return false;

    const quietMs = (this.settings.quietPeriodSeconds ?? 30) * 1000;
    if (now - event.headObservedAt < quietMs) return false;

    return this.canStartBaseSync(target.externalId, now);
  }

  /**
   * Re-fetch the PR immediately before executing a base sync. Returns a "go"
   * with the fresh refs, or "stop" after recording/deferring or when the PR
   * changed, resolved itself, or GitHub is still recomputing mergeability.
   */
  private async refetchForBaseSync(target: BaseSyncTarget, now: number): Promise<RefetchResult> {
    const fresh = (await this.settings.github.fetchPr(target.repo, target.prNumber)).data;
    // Teammate PRs: eligibility must still hold on the payload the run acts
    // on (the author's association or draft flag may have changed).
    if (target.external && fresh && !teamPrStillEligible(fresh)) return STOP;
    if (!fresh || !matchesTarget(fresh, target)) {
      this.observeMovedPr(target, fresh, now);
      return STOP;
    }
    // Mergeability resolved itself while we waited (someone else synced the
    // branch): nothing left to do.
    if (fresh.mergeable_state === "unknown" || !fresh.mergeable_state) return STOP;
    if (!needsBaseSync(fresh.mergeable_state) && !target.requested) {
      this.completeResolvedEvent(target);
      return STOP;
    }
    return {
      kind: "go",
      headSha: target.headSha,
      baseSha: target.baseSha,
      branch: fresh.head?.ref,
    };
  }

  /** The PR moved while the event waited: record its current pair as the live event. */
  private observeMovedPr(target: BaseSyncTarget, fresh: PolledPr | null, now: number): void {
    if (fresh?.state !== "open" || !fresh.head?.sha || !fresh.base?.sha) return;
    const { repo, prNumber } = target;
    this.observe(
      {
        repo,
        prNumber,
        externalId: baseSyncExternalId(repo, prNumber, fresh.base.sha, fresh.head.sha),
        headSha: fresh.head.sha,
        baseSha: fresh.base.sha,
      },
      now,
    );
  }

  /** The PR no longer needs a base sync: close its event and any exhaustion row. */
  private completeResolvedEvent(target: BaseSyncTarget): void {
    const { queue } = this.settings;
    this.deferCounts.delete(target.externalId);
    this.capacityRetryAt.delete(target.externalId);
    queue.completeBaseSyncEvent(BASE_SYNC_SOURCE, target.externalId);
    // A human (or GitHub's own merge) may have resolved the conflict while
    // this event waited; the exhaustion row is no longer true.
    queue.resolveBaseSyncExhausted(target.repo, target.prNumber);
  }

  /** Run conflict resolution for a queued base-sync event and advance its state. */
  private async executeBaseSync(run: BaseSyncRun, signal: AbortSignal): Promise<void> {
    const { queue, resolveConflicts } = this.settings;
    if (!resolveConflicts) return;
    const { repo, prNumber, externalId, now, headSha, baseSha } = run;

    const attempt = queue.beginBaseSyncAttempt(externalId, now);
    this.window.extendForDrain(now);
    const runId = this.recordRunStart(run, attempt);

    console.log(
      `\n🔀 [${this.name}] syncing ${repo}#${prNumber}` +
        `${run.external ? " (external PR)" : ""} with its advanced base`,
    );
    let result: AutomaticResolveResult;
    try {
      result = await resolveConflicts(
        repo,
        prNumber,
        { headSha, baseSha },
        runId ?? undefined,
        signal,
      );
    } catch (error) {
      result = { outcome: "failed", message: (error as Error).message };
    }
    // A merge the resolver already reported stands; anything else was cut short
    // by the cancel (including a push it had not finished verifying).
    if (signal.aborted && result.outcome !== "clean" && result.outcome !== "resolved") {
      this.settleCancelled(run, runId);
      return;
    }
    const exhausted = this.settleBaseSync(run, result, now);
    // Live (or just-landed) conflict work keeps a scheduled window draining.
    if (!exhausted) this.window.extendForDrain(this.now());
    if (runId !== null) this.recordRunEnd(runId, result);
  }

  /**
   * The PR closed mid-resolve: nothing failed, so give the attempt back and
   * leave the event pending (a reopened PR syncs again).
   */
  private settleCancelled(run: BaseSyncRun, runId: number | null): void {
    this.settings.queue.deferBaseSyncAttempt(run.externalId);
    console.log(`⏹️  [${this.name}] ${run.repo}#${run.prNumber} base sync cancelled: PR closed`);
    if (runId === null) return;
    try {
      this.settings.runStore?.finishRun(runId, "abandoned", PR_CLOSED_REASON);
    } catch (error) {
      console.warn(`⚠️  Run recording (base sync end) failed: ${(error as Error).message}`);
    }
  }

  /** Best-effort run record for a base-sync attempt; null when recording fails. */
  private recordRunStart(run: BaseSyncRun, attempt: number): number | null {
    const { runStore, harness } = this.settings;
    try {
      return (
        runStore?.createRun({
          origin: "conflict_resolution",
          repo: run.repo,
          prNumber: run.prNumber,
          prUrl: `https://github.com/${run.repo}/pull/${run.prNumber}`,
          branch: run.branch,
          harness: runHarnessForRecording(
            typeof harness === "function" ? harness(run.repo) : harness,
          ),
          attempt,
        }) ?? null
      );
    } catch (error) {
      console.warn(`⚠️  Run recording (base sync begin) failed: ${(error as Error).message}`);
      return null;
    }
  }

  private recordRunEnd(runId: number, result: AutomaticResolveResult): void {
    try {
      this.settings.runStore?.finishRun(
        runId,
        runStatusFor(result),
        result.message,
        result.outcome === "failed" ? { failure: baseSyncFailure(result) } : {},
      );
    } catch (error) {
      console.warn(`⚠️  Run recording (base sync end) failed: ${(error as Error).message}`);
    }
  }

  /** Persist a resolver outcome on its base-sync event; returns true when exhausted. */
  private settleBaseSync(
    target: BaseSyncTarget,
    result: AutomaticResolveResult,
    now: number,
  ): boolean {
    const { queue } = this.settings;
    const { externalId } = target;
    if (result.outcome !== "failed" && result.outcome !== "deferred") {
      this.deferCounts.delete(externalId);
      this.capacityRetryAt.delete(externalId);
      queue.completeBaseSyncEvent(BASE_SYNC_SOURCE, externalId);
      return false;
    }
    if (result.outcome === "deferred" && result.capacity) {
      this.awaitCapacity(target, result, now);
      return false;
    }
    this.capacityRetryAt.delete(externalId);
    if (result.outcome === "deferred") return this.noteDefer(target, result);
    console.warn(
      `⚠️  [${this.name}] ${target.repo}#${target.prNumber} base sync failed: ${result.message}`,
    );
    const exhausted = queue.failBaseSyncEvent(externalId, result.message, now);
    if (exhausted) queue.exhaustBaseSyncEvent(BASE_SYNC_SOURCE, externalId, result.message);
    return exhausted;
  }

  /**
   * No harness could run the resolver: nothing about the PR failed, so keep
   * the event pending without spending an attempt or a defer, and wait for
   * capacity instead of exhausting the conflict.
   */
  private awaitCapacity(target: BaseSyncTarget, result: AutomaticResolveResult, now: number): void {
    const retryAt =
      result.retryAt && result.retryAt > now ? result.retryAt : now + CAPACITY_RETRY_FALLBACK_MS;
    this.capacityRetryAt.set(target.externalId, retryAt);
    console.log(
      `⏳ [${this.name}] ${target.repo}#${target.prNumber} base sync waiting for agent capacity until ` +
        `${new Date(retryAt).toISOString()}: ${result.message}`,
    );
    this.settings.queue.deferBaseSyncAttempt(target.externalId);
  }

  /** Count a benign defer; exhausts the event (returns true) once the cap is hit. */
  private noteDefer(target: BaseSyncTarget, result: AutomaticResolveResult): boolean {
    const { queue } = this.settings;
    const { repo, prNumber, externalId } = target;
    const defers = (this.deferCounts.get(externalId) ?? 0) + 1;
    this.deferCounts.set(externalId, defers);
    console.warn(
      `⚠️  [${this.name}] ${repo}#${prNumber} base sync deferred: ${result.message} ` +
        `(${defers}/${MAX_CONSECUTIVE_DEFERS})`,
    );
    if (defers >= MAX_CONSECUTIVE_DEFERS) {
      console.warn(
        `⛔ [${this.name}] ${repo}#${prNumber} base sync keeps deferring; giving up until ` +
          `the head or base moves again`,
      );
      this.deferCounts.delete(externalId);
      queue.exhaustBaseSyncEvent(BASE_SYNC_SOURCE, externalId, result.message);
      return true;
    }
    queue.deferBaseSyncAttempt(externalId);
    return false;
  }

  /**
   * Run a base sync in the background: the tick goes on polling other PRs
   * (and starting their syncs) while this resolution runs. The tick is
   * sequential, so the caller's limit check and this registration cannot
   * interleave.
   */
  private startBaseSync(syncKey: string, run: BaseSyncRun): void {
    const { repo, prNumber } = run;
    const cancel = new AbortController();
    const done = this.executeBaseSync(run, cancel.signal)
      .catch((error: unknown) => {
        captureError(error, { acquirer: this.name, repo, prNumber, stage: "base-sync" });
        console.warn(
          `⚠️  [${this.name}] ${repo}#${prNumber} base sync crashed: ${(error as Error).message}`,
        );
      })
      .finally(() => {
        this.inFlightBaseSyncs.delete(syncKey);
      });
    const external = run.external === true;
    this.inFlightBaseSyncs.set(syncKey, { done, cancel, repo, prNumber, external });
  }

  /**
   * False while the worker is not starting new jobs, the event waits for
   * harness capacity, or the poller is at its base-sync limit; in each case
   * the event stays pending for a later tick (or the next worker). An event
   * held back only by blocked admissions keeps a scheduled window draining,
   * so it can still run once the hold lifts or in the successor worker.
   */
  private canStartBaseSync(externalId: string, now: number): boolean {
    const capacityRetryAt = this.capacityRetryAt.get(externalId);
    if (capacityRetryAt !== undefined && now < capacityRetryAt) return false;
    if (this.inFlightBaseSyncs.size >= this.baseSyncLimit()) return false;
    if (this.settings.admissionsBlocked?.()) {
      this.window.extendForDrain(now);
      return false;
    }
    return true;
  }

  /**
   * Whether the event may still run: not yet processed, or exhausted but
   * revived here because its base branch moved (see {@link reviveExhaustedBaseSync}).
   */
  private async baseSyncEventOpen(
    target: BaseSyncTarget,
    baseRef: string | undefined,
  ): Promise<boolean> {
    if (!this.settings.queue.hasProcessed(BASE_SYNC_SOURCE, target.externalId)) return true;
    return this.reviveExhaustedBaseSync(target, baseRef);
  }

  /**
   * Revive an exhausted base sync for one more attempt when its base branch
   * tip has moved since it was last recorded and the revival cooldown since
   * the last failure has passed. The first time an exhausted event is seen,
   * only the tip is recorded. A completed event is never revived.
   */
  private async reviveExhaustedBaseSync(
    target: BaseSyncTarget,
    baseRef: string | undefined,
  ): Promise<boolean> {
    const { queue } = this.settings;
    const { repo, prNumber, externalId } = target;
    if (!baseRef || !this.settings.github.fetchBranchHeadSha) return false;
    const event = queue.getBaseSyncEvent(externalId);
    if (event?.status !== "failed") return false;
    const tip = await this.branchTip(repo, baseRef);
    if (!tip) return false;
    if (!event.reviveBaseTip) {
      queue.noteBaseSyncBaseTip(externalId, tip);
      return false;
    }
    if (tip === event.reviveBaseTip) return false;
    if (this.now() - event.updatedAt < baseSyncReviveCooldownMs(event.revivals)) return false;
    queue.reviveBaseSyncEvent(BASE_SYNC_SOURCE, externalId, tip);
    console.log(
      `🔁 [${this.name}] ${repo}#${prNumber} base sync gave up earlier, but ${baseRef} has ` +
        `moved to ${tip.slice(0, 8)}; trying once more (revival ${event.revivals + 1})`,
    );
    return true;
  }

  /** Base branch tip for this tick; null when unreadable (the error is logged). */
  private branchTip(repo: string, branch: string): Promise<string | null> {
    const key = `${repo.toLowerCase()}#${branch}`;
    let tip = this.branchTips.get(key);
    if (!tip) {
      const fetchTip = this.settings.github.fetchBranchHeadSha;
      tip = (fetchTip ? fetchTip(repo, branch) : Promise.resolve(null)).catch((error: unknown) => {
        console.warn(
          `⚠️  [${this.name}] reading ${repo} branch ${branch} failed: ${(error as Error).message}`,
        );
        return null;
      });
      this.branchTips.set(key, tip);
    }
    return tip;
  }

  /**
   * Clear a restart-exhaustion row only for a definitive non-conflicting
   * mergeability verdict. `unknown` (GitHub recomputing after a push) and a
   * missing value prove nothing: the PR may still conflict, so the row must
   * survive until a later tick resolves the verdict.
   */
  private clearBaseSyncExhaustionIfClean(
    repo: string,
    prNumber: number,
    mergeableState: string | undefined,
  ): void {
    if (mergeableState && mergeableState !== "unknown") {
      this.settings.queue.resolveBaseSyncExhausted(repo, prNumber);
    }
  }
}
