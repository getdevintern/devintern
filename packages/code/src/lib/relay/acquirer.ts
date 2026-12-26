/**
 * Relay acquirer (worker Mode 2): long-polls the DevIntern control plane for
 * reference envelopes and dispatches them to the same execution paths the
 * Mode 1 polling acquirers use.
 *
 * Envelopes carry references only (repo, PR number, task key) — the worker
 * fetches real data directly from GitHub / the tracker with its own local
 * credentials, so nothing sensitive ever transits DevIntern infrastructure.
 * The only things sent upstream are the durable relay token (authentication)
 * and the cursor.
 *
 * Failure model: relay errors never crash the worker. The loop backs off
 * exponentially (5s to 5min) and recovers when the relay returns; Mode 1
 * polling keeps running as the fallback sweep, and the shared
 * `processed_events` dedupe keeps the two from double-running work.
 *
 * Dispatch does not block the long-poll: each envelope's work (often a whole
 * agent run) starts in the background, so an @mention on one PR is not held
 * behind a run on another, and the poll keeps reporting relay health while
 * runs are going. Envelopes about the same subject (one PR, one task, one
 * code-host change) still run in arrival order. The durable cursor only moves
 * past an envelope once everything fetched before it has settled (see
 * {@link RelayCursorWindow}); a retryable failure rewinds the fetch position
 * to that cursor, so the relay redelivers it after a backoff.
 */

import { captureError } from "@devintern/utils";

import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";
import { classifyWebhookError } from "../webhook/webhook-errors";
import { RelayCursorWindow } from "./cursor-window";
import { RelayDeniedError, relayResponseError } from "./state";
import type { Acquirer } from "../../worker";

export type RelayEventType =
  | "pr.review_submitted"
  | "pr.comment_created"
  | "task.changed"
  | "task.delegated"
  | "task.prompted"
  | "change.feedback"
  | "change.changed"
  | "ci.changed"
  /** Sentry integration (`source: "sentry"`). */
  | `issue.${string}`
  | "installation.deleted";

export interface RelayCodeHostIdentity {
  provider: "github" | "gitlab";
  instanceUrl: string;
  projectId: string;
  projectPath: string;
}

export interface RelayEnvelope {
  version?: 1 | 2;
  seq: number;
  source: string;
  /** Stable team slug for team-scoped tracker deliveries. Absent on legacy envelopes and PRs. */
  team?: string;
  eventType: RelayEventType;
  repo?: string;
  codeHost?: RelayCodeHostIdentity;
  ref: {
    pr?: number;
    commentId?: number;
    task?: string;
    change?: number;
    branch?: string;
    headSha?: string;
    /** Linear agent session id (`task.delegated`, `task.prompted`). */
    agentSession?: string;
    /** Sentry organization slug (`source: "sentry"`). */
    org?: string;
    /** Sentry project slug (`issue.*`). */
    project?: string;
    issueId?: string | number;
    /** Sentry installation uuid (`installation.deleted`). */
    installation?: string;
  };
  deliveryId: string;
  ts: string;
  /** GitHub's `repository.private`; the relay applies the free tier with it. */
  repoPrivate?: boolean;
  /** `task.delegated`: Linear's agent guidance rules, as the webhook sent them. */
  guidance?: unknown;
  /** `task.delegated`: Linear's formatted prompt context, as the webhook sent it. */
  promptContext?: unknown;
}

export interface RelayHandlers {
  /**
   * Review submitted on one of the agent's own PRs → address it.
   * @returns Whether the run completed; `false` means it failed or matched
   *          no workspace repo. The delivery is acknowledged anyway, because
   *          the run reports its own failure and retrying it would re-run the
   *          whole review on every backoff cycle. `"deferred"` means every
   *          harness is usage-limited and the delivery stays retryable;
   *          `"skipped"` means the retry gate declined the run;
   *          `"interrupted"` means a shutdown drain killed it before it
   *          settled, so the delivery stays retryable without spending an
   *          attempt.
   */
  addressPr(
    repo: string,
    prNumber: number,
  ): Promise<boolean | "deferred" | "skipped" | "interrupted">;
  /**
   * New PR conversation comment → mention/permission gates decide inside.
   * @returns The run outcome, with the same semantics as {@link addressPr}:
   *          `"skipped"` for intentional no-ops (no credentials, comment gone,
   *          bot not mentioned, permission denied); `"deferred"` and
   *          `"interrupted"` keep the delivery retryable. A thrown error (for
   *          example a transient permission-API failure) is classified and
   *          retried within the bounded relay budget.
   */
  handlePrComment(
    repo: string,
    prNumber: number,
    commentId: number,
  ): Promise<boolean | "deferred" | "skipped" | "interrupted">;
  /**
   * Review submitted on a PR the agent did not open → act only when the
   * review @mentions the bot (body or line comments), after the same push
   * access gate as comment mentions. Reviews without a mention stay ignored.
   * Same outcome semantics as {@link handlePrComment}.
   *
   * @param submittedAt - The envelope timestamp (the review's `submitted_at`)
   */
  handlePrReview?(
    repo: string,
    prNumber: number,
    submittedAt: string,
  ): Promise<boolean | "deferred" | "skipped" | "interrupted">;
  /** Tracker task changed → re-evaluate the matching team/default source. */
  evaluateTask(taskKey: string, trackerSource: string, team?: string): Promise<void>;
  /**
   * Called as soon as a `task.delegated` envelope arrives, ahead of anything
   * queued for the same task: Linear expects the first agent activity within
   * 10 seconds. Safe to call again on redelivery; never rejects.
   */
  acknowledgeDelegation?(envelope: RelayEnvelope): Promise<void>;
  /** An issue was delegated to the app → run it without the query/label check. */
  delegateTask?(envelope: RelayEnvelope): Promise<void>;
  /** A user replied in an agent session → apply it, or say what is possible. */
  promptTask?(envelope: RelayEnvelope): Promise<void>;
  /** Sentry integration event: poll the matching monitor, or flag an uninstall. */
  handleSentryEvent?(envelope: RelayEnvelope): Promise<void>;
  /** Provider-neutral change hint; implementation must re-fetch authoritative state. */
  reconcileCodeHost?(envelope: RelayEnvelope & { codeHost: RelayCodeHostIdentity }): Promise<void>;
}

export interface RelayAcquirerOptions {
  relayUrl: string;
  /** Durable `drt_…` token minted by `devintern worker connect`. */
  relayToken: string;
  workerState: WorkerState;
  queue: WebhookQueue;
  handlers: RelayHandlers;
  /** Whether a PR is in the agent's own registry (`agent_prs`). */
  isAgentPr(repo: string, prNumber: number): boolean;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  verbose?: boolean;
  /** Records successful long polls so fallback acquirers can yield to relay. */
  onPollSuccess?: () => void;
  /**
   * Cursor to start from when none is stored yet: the relay buffer head at
   * this worker identity's registration, so a new worker never replays old
   * events. Without it a new worker starts at 0 (older relays).
   */
  initialCursor?: number;
  /** Relay worker label, for the startup line. */
  workerLabel?: string;
}

/** Dedupe source for relayed envelopes. */
const SOURCE = "relay";

/**
 * Marker: a shutdown drain stopped the run before it settled. Its failure is
 * an artifact of the drain, so the delivery is retried without spending an
 * attempt budget.
 */
class RelayInterruptedError extends Error {}

/**
 * Marker: the run never started because every harness is usage-limited.
 * Retried without spending an attempt budget, matching the polling acquirer's
 * deferral semantics.
 */
class RelayDeferredError extends Error {}

/** Client-side request timeout; the server holds long-polls up to 25s. */
const REQUEST_TIMEOUT_MS = 35_000;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;
/**
 * Most envelope dispatches in flight at once. Runs are admitted by the
 * workspace supervisor anyway; this only bounds how far the fetch position
 * runs ahead of the durable cursor.
 */
const MAX_IN_FLIGHT_DISPATCHES = 32;

/**
 * Key of the subject an envelope is about. Envelopes with the same key are
 * dispatched one after another, in arrival order.
 */
function subjectKey(envelope: RelayEnvelope): string {
  // A reply must not wait behind the run it is about.
  if (envelope.eventType === "task.prompted" && envelope.ref.agentSession) {
    return `agent-session:${envelope.ref.agentSession}`;
  }
  if (envelope.repo && envelope.ref.pr !== undefined) {
    return `pr:${envelope.repo.toLowerCase()}#${envelope.ref.pr}`;
  }
  if (envelope.ref.task) {
    return `task:${envelope.source}:${envelope.team ?? ""}:${envelope.ref.task}`;
  }
  if (envelope.codeHost) {
    const { provider, projectPath } = envelope.codeHost;
    const target = envelope.ref.change ?? envelope.ref.branch ?? envelope.ref.headSha ?? "";
    return `code:${provider}:${projectPath.toLowerCase()}:${target}`;
  }
  return `delivery:${envelope.deliveryId}`;
}

/**
 * Long-polls the control plane and dispatches envelopes.
 */
export class RelayAcquirer implements Acquirer {
  readonly name = "relay";
  private options: RelayAcquirerOptions;
  private running = false;
  private abort: AbortController | null = null;
  private loopDone: Promise<void> | null = null;
  private backoffMs = BACKOFF_INITIAL_MS;
  private cursorSource: string;
  private upgradeWarned = false;
  /** Next fetch position; runs ahead of the durable cursor while envelopes are in flight. */
  private fetchCursor: string | null = null;
  private window = new RelayCursorWindow();
  private dispatches = new Set<Promise<void>>();
  /** Tail of the dispatch chain per subject (see {@link subjectKey}). */
  private subjects = new Map<string, Promise<void>>();
  /** Set when a dispatch failed retryably: rewind the fetch position and back off. */
  private retryRequested = false;
  private retryBackoffMs = BACKOFF_INITIAL_MS;

  constructor(options: RelayAcquirerOptions) {
    this.options = options;
    this.cursorSource = `relay:${options.relayUrl}`;
  }

  /** Start the long-poll loop (runs until {@link stop}). */
  start(): void {
    this.running = true;
    console.log(`📡 Relay connected: ${this.options.relayUrl} (Mode 2)`);
    if (this.options.workerLabel) console.log(`   Relay worker: ${this.options.workerLabel}`);
    this.loopDone = this.loop();
  }

  /**
   * Stop the loop, abort any in-flight poll, cut short any backoff, and wait
   * for dispatched envelopes to settle.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    this.wakeSleep?.();
    await this.loopDone;
    await Promise.allSettled(this.dispatches);
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.waitForDispatchCapacity();
        const received = await this.pollOnce();
        this.backoffMs = BACKOFF_INITIAL_MS;
        if (this.options.verbose && received > 0) {
          console.log(`   [relay] received ${received} envelope${received === 1 ? "" : "s"}`);
        }
        if (this.retryRequested && this.running) {
          await this.rewindForRetry();
        }
      } catch (error) {
        if (!this.running) {
          break;
        }
        console.warn(
          `⚠️  [relay] poll failed (retrying in ${Math.round(this.backoffMs / 1000)}s): ${(error as Error).message}`,
        );
        await this.sleep(this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
      }
    }
  }

  /** One long-poll round trip; returns the number of envelopes processed. */
  private async pollOnce(): Promise<number> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const stored = this.options.workerState.getCursor(this.cursorSource)?.cursorValue;
    // All of an account's relay partitions share one sequence space, so a
    // legacy cursor stays valid after the worker gains an identity; only a
    // worker with no cursor at all starts from the registration head.
    const cursor = this.fetchCursor ?? stored ?? String(this.options.initialCursor ?? 0);
    if (stored === undefined && this.options.initialCursor !== undefined) {
      this.options.workerState.setCursor(this.cursorSource, cursor);
    }

    this.abort = new AbortController();
    const timeout = setTimeout(() => this.abort?.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(
        `${this.options.relayUrl}/v1/events?cursor=${encodeURIComponent(cursor)}`,
        {
          headers: { Authorization: `Bearer ${this.options.relayToken}` },
          signal: this.abort.signal,
        },
      );
    } finally {
      clearTimeout(timeout);
      this.abort = null;
    }

    if (!response.ok) {
      // A coded denial explains itself; anything else is reported by status.
      const error = await relayResponseError(response);
      if (error instanceof RelayDeniedError) throw error;
      throw new Error(`relay returned HTTP ${response.status}`);
    }

    const body = (await response.json()) as {
      events: RelayEnvelope[];
      cursor: number;
      upgrade?: { message?: unknown };
    };
    this.options.onPollSuccess?.();
    if (body.upgrade && !this.upgradeWarned) {
      // This token has no worker identity while other workers of the account do.
      this.upgradeWarned = true;
      const message =
        typeof body.upgrade.message === "string"
          ? body.upgrade.message
          : "Run `devintern worker connect` to register this worker with the relay.";
      console.warn(`⚠️  [relay] ${message}`);
    }
    for (const envelope of body.events) {
      // On empty responses the fetch position is already correct (never
      // trust the echo to move it).
      this.fetchCursor = String(envelope.seq);
      this.track(envelope);
    }
    return body.events.length;
  }

  /** Wait while the in-flight dispatch bound is reached. */
  private async waitForDispatchCapacity(): Promise<void> {
    while (this.running && this.dispatches.size >= MAX_IN_FLIGHT_DISPATCHES) {
      await Promise.race(this.dispatches);
    }
  }

  /**
   * Start an envelope's dispatch in the background, after any earlier
   * envelope about the same subject. A redelivery of an envelope that is
   * still running or already settled is ignored.
   */
  private track(envelope: RelayEnvelope): void {
    const state = this.window.get(envelope.seq);
    if (state === "running" || state === "done") {
      return;
    }
    this.window.start(envelope.seq);
    const key = subjectKey(envelope);
    const previous = this.subjects.get(key) ?? Promise.resolve();
    const acknowledged =
      envelope.eventType === "task.delegated"
        ? this.options.handlers.acknowledgeDelegation?.(envelope)
        : undefined;
    const run = Promise.all([previous, acknowledged]).then(() => this.dispatchTracked(envelope));
    this.subjects.set(key, run);
    this.dispatches.add(run);
    void run.finally(() => {
      this.dispatches.delete(run);
      if (this.subjects.get(key) === run) this.subjects.delete(key);
    });
  }

  /**
   * Dispatch one tracked envelope. Settling commits the durable cursor as far
   * as the window allows (so a crash never re-delivers handled work beyond
   * what processed_events already guards); a retryable failure keeps it in
   * the window and asks the loop to rewind.
   */
  private async dispatchTracked(envelope: RelayEnvelope): Promise<void> {
    try {
      await this.dispatch(envelope);
    } catch {
      // dispatch() already logged and released the claim.
      this.window.retry(envelope.seq);
      this.retryRequested = true;
      return;
    }
    this.retryBackoffMs = BACKOFF_INITIAL_MS;
    const committed = this.window.settle(envelope.seq);
    if (committed !== undefined) {
      this.options.workerState.setCursor(this.cursorSource, String(committed));
    }
  }

  /**
   * Fetch again from the durable cursor after a backoff, so the relay
   * redelivers the envelope that failed. Envelopes after it that are running
   * or settled are skipped on redelivery.
   */
  private async rewindForRetry(): Promise<void> {
    this.retryRequested = false;
    this.fetchCursor = null;
    const delayMs = this.retryBackoffMs;
    this.retryBackoffMs = Math.min(this.retryBackoffMs * 2, BACKOFF_MAX_MS);
    if (this.options.verbose) {
      console.log(`   [relay] retrying unsettled deliveries in ${Math.round(delayMs / 1000)}s`);
    }
    await this.sleep(delayMs);
  }

  private async dispatch(envelope: RelayEnvelope): Promise<void> {
    const externalId = [envelope.source, envelope.team, envelope.deliveryId]
      .filter((part): part is string => Boolean(part))
      .join(":");

    // Split dedupe into in-flight and handled. A redelivery that arrives while
    // the original is still running must not be acknowledged as done, and a
    // transient failure must not be recorded as handled so the relay redelivers.
    const claim = this.options.queue.beginDelivery(SOURCE, externalId);
    if (claim === "inFlight") {
      // Another dispatcher owns this delivery. Keep the cursor here until
      // that run settles; skipping it would acknowledge unfinished work.
      console.warn(`⏳ [relay] ${externalId} is still in flight elsewhere; will retry`);
      throw new Error(`Relay delivery ${externalId} is still in flight`);
    }
    if (claim === "handled") {
      if (this.options.verbose) {
        console.log(`   [relay] ${externalId} already ${claim}; skipping`);
      }
      return;
    }

    try {
      await this.runHandlers(envelope);
      // Success and intentional no-ops both count as handled.
      this.options.queue.completeDelivery(SOURCE, externalId);
      this.options.queue.clearRelayDeliveryAttempts(externalId);
    } catch (error) {
      if (error instanceof RelayInterruptedError) {
        // The shutdown drain killed the run before it settled. That is not a
        // failure of the delivery, so release the claim without advancing the
        // cursor or spending an attempt — the relay redelivers it after the
        // worker restarts.
        this.options.queue.abandonDelivery(SOURCE, externalId);
        console.warn(`⏸️  [relay] ${externalId} interrupted by worker shutdown; will retry`);
        throw error;
      }
      captureError(error, {
        acquirer: this.name,
        eventType: envelope.eventType,
        externalId,
        repo: envelope.repo,
        prNumber: envelope.ref.pr,
        codeHostProvider: envelope.codeHost?.provider,
        codeHostProject: envelope.codeHost?.projectPath,
        stage: "dispatch",
      });
      if (classifyWebhookError(error) === "permanent") {
        // Terminal errors: acknowledge and record so
        // the relay stops redelivering.
        this.options.queue.completeDelivery(SOURCE, externalId);
        this.options.queue.clearRelayDeliveryAttempts(externalId);
        console.warn(
          `⚠️  [relay] ${externalId} failed permanently and was acknowledged: ${(error as Error).message}`,
        );
        return;
      }
      if (error instanceof RelayDeferredError) {
        // Every harness is usage-limited. Keep the delivery retryable but do
        // not let a temporary capacity gap exhaust its attempt budget.
        this.options.queue.abandonDelivery(SOURCE, externalId);
        console.warn(`⏳ [relay] ${externalId} deferred until a harness is available (will retry)`);
        throw error;
      }
      // 429/5xx/network/setup errors: count the failure. Release the claim and
      // rethrow so the poll loop backs off without advancing the cursor — the
      // relay then redelivers — until the bounded attempt budget runs out.
      const attempts = this.options.queue.beginRelayDeliveryAttempt(
        externalId,
        (error as Error).message,
      );
      const maxAttempts = this.options.queue.getMaxRetries();
      if (attempts >= maxAttempts) {
        // One permanently failing envelope must not pin the cursor (and every
        // later envelope) forever. Acknowledge it after the bounded retries.
        this.options.queue.completeDelivery(SOURCE, externalId);
        this.options.queue.clearRelayDeliveryAttempts(externalId);
        console.warn(
          `⚠️  [relay] ${externalId} failed ${attempts} times and was acknowledged: ${(error as Error).message}`,
        );
        return;
      }
      this.options.queue.abandonDelivery(SOURCE, externalId);
      console.warn(
        `⚠️  [relay] transient failure for ${externalId} ` +
          `(attempt ${attempts}/${maxAttempts}, will retry): ${(error as Error).message}`,
      );
      throw error;
    }
  }

  private async runHandlers(envelope: RelayEnvelope): Promise<void> {
    const { handlers } = this.options;
    switch (envelope.eventType) {
      case "pr.review_submitted": {
        const { repo } = envelope;
        const pr = envelope.ref.pr;
        if (!repo || pr === undefined) {
          return;
        }
        if (!this.options.isAgentPr(repo, pr)) {
          // Reviews on human PRs act only when they @mention the bot.
          if (!handlers.handlePrReview) {
            if (this.options.verbose) {
              console.log(`   [relay] ignoring review on non-agent PR ${repo}#${pr}`);
            }
            return;
          }
          const outcome = await handlers.handlePrReview(repo, pr, envelope.ts);
          this.settleMentionOutcome(outcome, repo, pr);
          return;
        }
        console.log(`📌 [relay] review feedback on ${repo}#${pr}`);
        const ok = await handlers.addressPr(repo, pr);
        if (ok === "deferred") {
          throw new RelayDeferredError(
            `Relay review ${repo}#${pr} deferred until a harness is available`,
          );
        }
        if (ok === "interrupted") {
          // A shutdown drain killed the run; its outcome is unknown, not
          // failed. Keep the delivery retryable so it is not lost.
          throw new RelayInterruptedError(`Relay review ${repo}#${pr} was interrupted`);
        }
        if (ok === "skipped") {
          console.log(`⏭️  [relay] ${repo}#${pr} skipped; nothing to address`);
          return;
        }
        if (!ok) {
          // The run started and reported failure (or the slug matched no
          // workspace repo). `devintern address-review` already reports the
          // concrete cause, so rethrowing here only adds a duplicate error and
          // keeps the delivery transient: the relay redelivers it on every
          // backoff cycle, re-running the whole review forever while pinning
          // the cursor for every later envelope. Treat it as terminal for this
          // delivery, matching the polling acquirer, which logs the same
          // outcome as a warning and moves on.
          console.warn(
            `⚠️  [relay] ${repo}#${pr} feedback run did not complete cleanly; ` +
              "acknowledging the delivery instead of retrying it",
          );
          return;
        }
        console.log(`✅ [relay] ${repo}#${pr} feedback addressed`);
        return;
      }
      case "pr.comment_created": {
        const { repo } = envelope;
        const pr = envelope.ref.pr;
        const commentId = envelope.ref.commentId;
        if (!repo || pr === undefined || commentId === undefined) {
          return;
        }
        const outcome = await handlers.handlePrComment(repo, pr, commentId);
        this.settleMentionOutcome(outcome, repo, pr);
        return;
      }
      case "task.changed": {
        if (envelope.ref.task) {
          await handlers.evaluateTask(envelope.ref.task, envelope.source, envelope.team);
        }
        return;
      }
      case "change.feedback":
      case "change.changed":
      case "ci.changed": {
        if (
          envelope.version !== 2 ||
          !envelope.codeHost ||
          envelope.codeHost.provider !== envelope.source ||
          (!envelope.ref.change && !envelope.ref.branch && !envelope.ref.headSha)
        ) {
          return;
        }
        await handlers.reconcileCodeHost?.(
          envelope as RelayEnvelope & { codeHost: RelayCodeHostIdentity },
        );
        return;
      }
      default:
        await this.runOtherHandler(envelope);
    }
  }

  /** Sentry and agent session envelopes; anything else is unknown and ignored. */
  private async runOtherHandler(envelope: RelayEnvelope): Promise<void> {
    if (envelope.source === "sentry") {
      await this.options.handlers.handleSentryEvent?.(envelope);
      return;
    }
    switch (envelope.eventType) {
      case "task.delegated":
        await this.options.handlers.delegateTask?.(envelope);
        return;
      case "task.prompted":
        await this.options.handlers.promptTask?.(envelope);
        return;
      default:
        if (this.options.verbose) {
          console.log(`   [relay] ignoring unknown event type ${envelope.eventType as string}`);
        }
    }
  }

  /** Map a mention run outcome onto the delivery: retry, or acknowledge. */
  private settleMentionOutcome(
    outcome: boolean | "deferred" | "skipped" | "interrupted",
    repo: string,
    pr: number,
  ): void {
    if (outcome === "deferred") {
      throw new RelayDeferredError(
        `Relay mention ${repo}#${pr} deferred until a harness is available`,
      );
    }
    if (outcome === "interrupted") {
      throw new RelayInterruptedError(`Relay mention ${repo}#${pr} was interrupted`);
    }
    if (outcome === false) {
      // Same as reviews: the run reports its own failure, so acknowledge
      // instead of re-running the whole pipeline on every backoff cycle.
      console.warn(
        `⚠️  [relay] mention run on ${repo}#${pr} did not complete cleanly; ` +
          "acknowledging the delivery instead of retrying it",
      );
    }
  }

  private wakeSleep: (() => void) | null = null;

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.wakeSleep = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wakeSleep = () => {
        clearTimeout(timer);
        finish();
      };
    });
  }
}
