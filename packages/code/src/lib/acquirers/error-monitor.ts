/**
 * Provider-neutral error-monitor polling.
 *
 * Provider adapters normalize their native issue shape through
 * {@link ErrorMonitorProvider}. The acquirer owns lifecycle, deduplication,
 * thresholds, and dispatch so providers do not duplicate worker behavior.
 */

import type { TaskExecutionResult } from "./task-polling";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import type { WebhookQueue } from "../state/webhook-queue";
import type { Acquirer } from "../../worker";
import type { ErrorMonitorConfig } from "../workspace/config";
import { DatadogClient } from "../observability/datadog-client";
import { resolveSentryAuth, sentryOAuthTokenProvider } from "../observability/sentry-auth";
import { SentryClient } from "../observability/sentry-client";
import { IssueClaimer, pickupLabel } from "./error-monitor-claim";
import type { ErrorMonitorClaim } from "./error-monitor-claim";
import { SourceFetchError } from "./source-fetch";
import type {
  SourceFetchFailureStatus,
  SourceFetchOutcome,
  SourceStatusInput,
  SourceStatusSink,
} from "./source-fetch";

export { SourceFetchError };
export type {
  SourceFetchFailureStatus,
  SourceFetchOutcome,
  SourceFetchStatus,
  SourceStatusRecord,
  SourceStatusSink,
} from "./source-fetch";

/** Minimum normalized issue data needed by the shared acquirer. */
export interface ErrorMonitorIssue {
  /** Provider-stable identifier used for durable deduplication. */
  externalId: string;
  /** Human-readable identifier used in logs and task filenames. */
  displayId: string;
  title: string;
  occurrenceCount: number;
  /** Source project identifier (the Sentry slug or the Datadog service) shown in pickup logs. */
  projectSlug?: string;
}

export interface IssueValidity {
  valid: boolean;
  reason?: string;
}

/**
 * Re-emit an unchanged read-failure warning once per this many consecutive
 * failed reads (and for the first failure of a streak). Keeps a long outage
 * visible in the logs without one warning per poll interval.
 */
const FAILURE_LOG_EVERY = 10;
/** Re-emit an unchanged failure at least this often, in case reads are rare. */
const FAILURE_LOG_HEARTBEAT_MS = 15 * 60 * 1000;
/**
 * Upper bound on an honored provider retry window, in poll intervals. A
 * `Retry-After` hint is untrusted (a buggy proxy or CDN can send years), and a
 * skipped tick never reads, so an unbounded window could stall a source
 * forever, even across restarts. Longer hints are clamped to
 * `max(poll_interval * RETRY_WINDOW_MAX_POLLS, RETRY_WINDOW_MIN_CAP_MS)`.
 */
const RETRY_WINDOW_MAX_POLLS = 10;
/** Floor for the retry-window cap so short poll intervals still honor normal hints. */
const RETRY_WINDOW_MIN_CAP_MS = 60 * 60 * 1000;
/** How long a requested poll waits so a burst of events becomes one read. */
const REQUESTED_POLL_DEBOUNCE_MS = 5_000;
/** Minimum spacing between requested polls, so an event storm cannot hammer the provider. */
const REQUESTED_POLL_MIN_GAP_MS = 30_000;

/** Adapter contract implemented once per error-monitoring vendor. */
export interface ErrorMonitorProvider<TIssue extends ErrorMonitorIssue> {
  readonly providerName: string;
  fetchIssues(): Promise<TIssue[]>;
  validateIssue(issue: TIssue): IssueValidity;
  /**
   * Called only for an issue about to be dispatched, so it may read more about
   * it. Null means those details show it is not actionable: the claim is
   * released, and {@link validateIssue} should reject the issue on later polls.
   * A throw also releases the claim and ends the tick; throw a `rate-limited`
   * {@link SourceFetchError} to have the provider's retry window waited out.
   */
  buildTaskMarkdown(issue: TIssue, regressedAt?: number): string | null | Promise<string | null>;
  /**
   * Optionally report when the issue last regressed (was resolved, then
   * unresolved again by a new event), in epoch ms; null when it is not
   * currently regressed. Providers without this never re-run a handled issue.
   */
  regressedAt?(issue: TIssue): Promise<number | null>;
  /**
   * Optionally leave provider-native feedback after a terminal automation run.
   * `prUrl` is set when a successful run opened or updated a pull request.
   */
  reportAction?(issue: TIssue, succeeded: boolean, prUrl?: string): Promise<void>;
}

export interface ErrorMonitorAcquirerOptions<TIssue extends ErrorMonitorIssue> {
  sourceId: string;
  intervalSeconds: number;
  queue: WebhookQueue;
  /** `true` while the source's repository must not be polled (needs a paid license). */
  isHeld?: () => boolean;
  provider: ErrorMonitorProvider<TIssue>;
  executeTask: (
    issue: TIssue,
    markdown: string,
    onOutcome: (outcome: RunOutcomeHint) => void,
    /** Set when this run handles a regression of an already handled issue. */
    regressedAt?: number,
  ) => Promise<TaskExecutionResult>;
  /**
   * URL of an earlier fix PR for the issue that is still open, or null. A
   * regression is not re-run while one exists. Throws when it cannot tell.
   */
  findOpenFixPr?: (issue: TIssue) => Promise<string | null>;
  minOccurrences?: number;
  maxIssuesPerTick?: number;
  commentOnAction?: boolean;
  verbose?: boolean;
  /**
   * Durable per-source health sink (for example {@link AutomationStateStore}).
   * When omitted, read outcomes are only logged; the acquirer never owns the
   * sink's lifecycle.
   */
  statusStore?: SourceStatusSink;
  /** Clock override for deterministic status timestamps. */
  now?: () => number;
  /** Override of the {@link ErrorMonitorAcquirer.requestPoll} debounce window (tests). */
  requestedPollDebounceMs?: number;
  /** Override of the minimum spacing between requested polls (tests). */
  requestedPollMinGapMs?: number;
}

/** Build the configured vendor adapter without leaking vendor logic into the worker. */
export function createErrorMonitorProvider(
  config: ErrorMonitorConfig,
  env: Record<string, string | undefined>,
  workspaceDir: string,
): ErrorMonitorProvider<ErrorMonitorIssue> {
  switch (config.provider) {
    case "sentry": {
      const auth = resolveSentryAuth(config, env, workspaceDir);
      if (!auth) {
        throw new Error(
          `Error monitor "${config.id}" is missing SENTRY_AUTH_TOKEN and the Sentry integration ` +
            `is not connected for "${config.organization}". Run \`devintern worker connect sentry\`, ` +
            "or add the token to the workspace, repo, team, or source env_file/env layer.",
        );
      }
      return new SentryClient({
        authToken:
          auth.kind === "api-token"
            ? auth.token
            : sentryOAuthTokenProvider(config.organization, workspaceDir),
        organization: config.organization,
        project: config.project,
        baseUrl: config.baseUrl,
        query: config.query,
      });
    }
    case "datadog": {
      const accessToken = env.DATADOG_ACCESS_TOKEN?.trim();
      if (!accessToken) {
        throw new Error(
          `Error monitor "${config.id}" is missing DATADOG_ACCESS_TOKEN. Run ` +
            "`devintern worker connect datadog`, or add a Datadog access token with " +
            "error_tracking_read to the workspace, repo, team, or source env_file/env layer.",
        );
      }
      return new DatadogClient({
        accessToken,
        service: config.service,
        site: config.site,
        query: config.query,
      });
    }
  }
}

/** Shared polling acquirer for every error-monitor provider. */
export class ErrorMonitorAcquirer<TIssue extends ErrorMonitorIssue> implements Acquirer {
  readonly name: string;
  private readonly options: ErrorMonitorAcquirerOptions<TIssue> & {
    minOccurrences: number;
    maxIssuesPerTick: number;
    commentOnAction: boolean;
  };
  private readonly claimer: IssueClaimer<TIssue>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  /** Armed while a requested poll waits out its debounce window. */
  private requestedPollTimer: ReturnType<typeof setTimeout> | null = null;
  /** A requested poll came due during a tick; run it once that tick ends. */
  private requestedPollQueued = false;
  private lastRequestedPollAt: number | null = null;
  /** Most recent read outcome; returned while a tick is already in flight. */
  private lastOutcome: SourceFetchOutcome<TIssue> = { status: "ok", issues: [] };
  /**
   * Last status actually persisted to the sink. Used to skip redundant
   * ok-to-ok writes on every poll; failures are always persisted.
   */
  private lastPersistedStatus: SourceFetchFailureStatus | "ok" | null = null;
  /**
   * Last failure detail that was logged. Repeated identical failures are
   * suppressed so one upstream outage does not produce a warning every tick.
   */
  private lastLoggedFailure: { status: SourceFetchFailureStatus; message: string } | null = null;
  /** Failed reads since the last successful one; drives the warning heartbeat. */
  private consecutiveReadFailures = 0;
  /** Wall-clock time of the last failure warning, for the heartbeat interval. */
  private lastFailureLogAt: number | null = null;
  /**
   * Epoch ms before which the provider asked us not to read (rate-limited
   * `Retry-After`). Mirrors the persisted `retry_after_at`; null when unset.
   */
  private retryAfterAt: number | null = null;
  /** Whether {@link retryAfterAt} was seeded from the durable store yet. */
  private retryWindowSeeded = false;
  /** Retry window whose start was already logged at normal level. */
  private loggedRetryWindow: number | null = null;

  constructor(options: ErrorMonitorAcquirerOptions<TIssue>) {
    this.options = {
      minOccurrences: 5,
      maxIssuesPerTick: 3,
      commentOnAction: false,
      ...options,
    };
    this.name = `errors:${options.provider.providerName}:${options.sourceId}`;
    this.claimer = new IssueClaimer({
      name: this.name,
      queue: options.queue,
      provider: options.provider,
      findOpenFixPr: options.findOpenFixPr,
    });
  }

  async start(): Promise<void> {
    if (this.timer) return;
    console.log(
      `🔎 [${this.name}] polling every ${this.options.intervalSeconds}s ` +
        `(min occurrences: ${this.options.minOccurrences}, max per tick: ${this.options.maxIssuesPerTick})`,
    );
    // Startup must never block on a read: a slow, throttled, or retrying fetch
    // (and any issue dispatched from it) must not delay other acquirers or the
    // successor readiness marker. The first tick still starts immediately.
    void this.tick().catch((error) => {
      console.warn(`⚠️  [${this.name}] initial poll failed: ${(error as Error).message}`);
    });
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.requestedPollTimer) {
      clearTimeout(this.requestedPollTimer);
      this.requestedPollTimer = null;
    }
    this.requestedPollQueued = false;
  }

  /**
   * Poll soon, ahead of the interval (an event says something changed).
   * Requests are coalesced, and the poll is an ordinary {@link tick}, so an
   * open provider retry window still applies. Ignored while not started.
   */
  requestPoll(): void {
    if (!this.timer || this.requestedPollTimer || this.requestedPollQueued) return;
    const debounceMs = this.options.requestedPollDebounceMs ?? REQUESTED_POLL_DEBOUNCE_MS;
    const minGapMs = this.options.requestedPollMinGapMs ?? REQUESTED_POLL_MIN_GAP_MS;
    const gapLeftMs =
      this.lastRequestedPollAt === null ? 0 : this.lastRequestedPollAt + minGapMs - this.now();
    this.requestedPollTimer = setTimeout(
      () => {
        this.requestedPollTimer = null;
        // The running tick may have read before the event, so it does not count.
        if (this.busy) {
          this.requestedPollQueued = true;
          return;
        }
        this.lastRequestedPollAt = this.now();
        void this.tick();
      },
      Math.max(debounceMs, gapLeftMs),
    );
  }

  /** A tick is running, or the repository is held (needs a paid license, open PR limit). */
  private sitsOutTick(): boolean {
    return this.busy || (this.options.isHeld?.() ?? false);
  }

  /**
   * Poll the provider once. Returns the read outcome so callers (worker,
   * dashboard, tests) can tell a quiet source from an unreadable one. A
   * failed read never marks issues processed, so the dedupe cursor cannot
   * advance past data that was not actually seen.
   */
  async tick(): Promise<SourceFetchOutcome<TIssue>> {
    if (this.sitsOutTick()) return this.lastOutcome;
    this.busy = true;

    const { queue, provider, maxIssuesPerTick, verbose } = this.options;
    const dedupeSource = this.name;
    try {
      const skip = this.retryWindowSkip();
      if (skip) return skip;
      let issues: TIssue[];
      try {
        issues = await provider.fetchIssues();
      } catch (error) {
        return this.recordReadFailure(error);
      }
      // Only a successful read may advance health/cursor state.
      this.recordReadSuccess();
      const outcome: SourceFetchOutcome<TIssue> = { status: "ok", issues };
      this.lastOutcome = outcome;

      this.claimer.startTick();
      let handled = 0;
      for (const issue of issues) {
        if (handled >= maxIssuesPerTick) break;

        if (!this.isEligible(issue)) continue;

        // Claim atomically before execution so competing watcher processes
        // cannot both submit the same issue. A capacity deferral is explicitly
        // unclaimed so it can run on a later tick.
        const claim = await this.claimer.claim(issue);
        if (!claim) continue;
        const markdown = await this.claimedTaskMarkdown(issue, claim);
        if (markdown === null) {
          queue.unmarkProcessed(dedupeSource, claim.key);
          // Counted, so one poll cannot read the details of every issue.
          handled++;
          if (verbose) {
            console.log(`   [${this.name}] skipping ${issue.displayId}: details not actionable`);
          }
          continue;
        }
        const projectLabel = issue.projectSlug ? `${issue.projectSlug} ` : "";
        console.log(
          `\n📌 [${this.name}] ${projectLabel}${issue.displayId} ` +
            `${pickupLabel(claim)} ` +
            `(${issue.occurrenceCount} occurrences): ${issue.title}`,
        );
        // A clean exit can still be an escalated or failed run; only a
        // succeeded one may announce its PR as the fix.
        let prUrl: string | undefined;
        const result = await this.options.executeTask(
          issue,
          markdown,
          (outcome) => {
            prUrl = outcome.status === "succeeded" ? outcome.prUrl : undefined;
          },
          claim.regressedAt,
        );
        if (result === "deferred") {
          queue.unmarkProcessed(dedupeSource, claim.key);
          console.log(`⏳ [${this.name}] ${issue.displayId} deferred; it will be retried`);
          break;
        }
        handled++;
        if (result === "skipped") {
          // A retry-gate skip started no run. The issue stays claimed so it
          // does not re-enter the sweep until it changes, and reporting a
          // "failed" action comment on the vendor would be wrong.
          console.log(
            `⏭️  [${this.name}] ${issue.displayId} skipped (previous attempt reported incomplete; ticket unchanged)`,
          );
          continue;
        }
        await this.reportAction(issue, result === true, result === true ? prUrl : undefined);
        console.log(
          result
            ? `✅ [${this.name}] fix for ${issue.displayId} completed`
            : `⚠️  [${this.name}] fix for ${issue.displayId} did not complete cleanly`,
        );
      }
      return outcome;
    } catch (error) {
      return this.processingFailure(error);
    } finally {
      this.busy = false;
      if (this.requestedPollQueued) {
        this.requestedPollQueued = false;
        this.requestPoll();
      }
    }
  }

  /** Build the task of a claimed issue, releasing the claim when that throws. */
  private async claimedTaskMarkdown(
    issue: TIssue,
    claim: ErrorMonitorClaim,
  ): Promise<string | null> {
    try {
      return await this.options.provider.buildTaskMarkdown(issue, claim.regressedAt);
    } catch (error) {
      // No run started, so a later tick must be able to claim the issue again.
      this.options.queue.unmarkProcessed(this.name, claim.key);
      throw error;
    }
  }

  /** Whether the issue passes the occurrence threshold and the provider's own check. */
  private isEligible(issue: TIssue): boolean {
    const { provider, minOccurrences, verbose } = this.options;
    let reason: string | undefined;
    if (!Number.isFinite(issue.occurrenceCount) || issue.occurrenceCount < minOccurrences) {
      reason = `only ${issue.occurrenceCount} occurrence(s); need ${minOccurrences}`;
    } else {
      const validity = provider.validateIssue(issue);
      if (!validity.valid) reason = validity.reason ?? "not actionable";
    }
    if (reason === undefined) return true;
    if (verbose) console.log(`   [${this.name}] skipping ${issue.displayId}: ${reason}`);
    return false;
  }

  /** Outcome of a tick that failed after the issue list was read. */
  private processingFailure(error: unknown): SourceFetchOutcome<TIssue> {
    // Throttled while checking for a regression or reading issue details: wait out the provider's retry
    // window, like a throttled list read.
    if (error instanceof SourceFetchError && error.status === "rate-limited") {
      return this.recordReadFailure(error);
    }
    // Any other processing failure is not a read failure: the source was
    // readable, so the read outcome stands and only this dispatch is logged.
    console.warn(`⚠️  [${this.name}] polling tick failed: ${(error as Error).message}`);
    return this.lastOutcome;
  }

  /**
   * Honor a provider-requested retry window. While the window is open no read
   * is attempted, nothing is persisted, and failure counters stay put; other
   * sources poll on their own timers. The first skip of a window is logged at
   * normal level, later skips in the same window only when verbose.
   */
  private retryWindowSkip(): SourceFetchOutcome<TIssue> | null {
    this.seedRetryWindow();
    const retryAfterAt = this.retryAfterAt;
    if (retryAfterAt === null) return null;
    const now = this.now();
    if (retryAfterAt <= now) {
      // Window passed: read on this tick and keep the normal cadence.
      this.retryAfterAt = null;
      this.loggedRetryWindow = null;
      return null;
    }
    const waitSeconds = Math.ceil((retryAfterAt - now) / 1000);
    const line =
      `⏳ [${this.name}] rate-limited; skipping reads until ` +
      `${new Date(retryAfterAt).toISOString()} (${waitSeconds}s) as the provider requested.`;
    if (this.loggedRetryWindow !== retryAfterAt) {
      this.loggedRetryWindow = retryAfterAt;
      console.log(line);
    } else if (this.options.verbose) {
      console.log(`   ${line}`);
    }
    return {
      status: "rate-limited",
      issues: [],
      error: this.lastOutcome.error,
      retryAfterMs: retryAfterAt - now,
      skipped: true,
    };
  }

  /**
   * Load a retry window persisted before this process started, once. Only a
   * rate-limited row carries one; storage errors fall back to polling.
   */
  private seedRetryWindow(): void {
    if (this.retryWindowSeeded) return;
    this.retryWindowSeeded = true;
    const store = this.options.statusStore;
    if (!store?.getSourceStatus) return;
    try {
      const record = store.getSourceStatus(
        this.options.provider.providerName,
        this.options.sourceId,
      );
      if (record?.status === "rate-limited" && record.retryAfterAt !== undefined) {
        // A row persisted by an older build (or a clock jump) may hold a window
        // beyond the cap; never wait longer than the cap from now.
        const now = this.now();
        const cap = this.maxRetryWindowMs();
        if (record.retryAfterAt - now > cap) {
          this.retryAfterAt = now + cap;
          console.warn(
            `⚠️  [${this.name}] persisted retry window until ${new Date(record.retryAfterAt).toISOString()} ` +
              `exceeds the ${Math.ceil(cap / 1000)}s cap; reads resume by ${new Date(now + cap).toISOString()}.`,
          );
        } else {
          this.retryAfterAt = record.retryAfterAt;
        }
      }
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not read persisted source status: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Classify a failed read, persist the per-source status, and return the
   * outcome. Callers must not mark any issue processed on this path: a source
   * that could not be read was not read, so its cursor stays put and the next
   * tick retries.
   */
  private recordReadFailure(error: unknown): SourceFetchOutcome<TIssue> {
    const failure = error instanceof SourceFetchError ? error : undefined;
    const status: SourceFetchFailureStatus = failure?.status ?? "unreadable";
    const message = failure?.message ?? (error as Error).message;
    const retryAfterMs = this.clampRetryAfterMs(failure?.retryAfterMs);
    const checkedAt = this.now();
    // Same derivation as the persisted `retry_after_at`.
    this.retryAfterAt =
      status === "rate-limited" && retryAfterMs !== undefined ? checkedAt + retryAfterMs : null;
    this.persistSourceStatus({
      sourceId: this.options.sourceId,
      provider: this.options.provider.providerName,
      status,
      checkedAt,
      message,
      retryAfterMs,
    });
    const outcome: SourceFetchOutcome<TIssue> = {
      status,
      issues: [],
      error: message,
      retryAfterMs,
    };
    this.lastOutcome = outcome;
    this.logReadFailure(status, message, retryAfterMs);
    return outcome;
  }

  /** Longest provider retry window this source will honor. */
  private maxRetryWindowMs(): number {
    return Math.max(
      this.options.intervalSeconds * 1000 * RETRY_WINDOW_MAX_POLLS,
      RETRY_WINDOW_MIN_CAP_MS,
    );
  }

  /** Clamp an untrusted `Retry-After` hint to {@link maxRetryWindowMs}, logging when it applies. */
  private clampRetryAfterMs(retryAfterMs: number | undefined): number | undefined {
    if (retryAfterMs === undefined) return undefined;
    const cap = this.maxRetryWindowMs();
    if (retryAfterMs <= cap) return retryAfterMs;
    console.warn(
      `⚠️  [${this.name}] provider asked to wait ${Math.ceil(retryAfterMs / 1000)}s; ` +
        `clamping the retry window to ${Math.ceil(cap / 1000)}s.`,
    );
    return cap;
  }

  /** Record a successful read so health counters reset and the cursor may advance. */
  private recordReadSuccess(): void {
    const recoveredFrom = this.lastLoggedFailure;
    this.lastLoggedFailure = null;
    this.consecutiveReadFailures = 0;
    this.lastFailureLogAt = null;
    this.retryAfterAt = null;
    if (recoveredFrom) {
      console.log(
        `✅ [${this.name}] source is readable again (was ${recoveredFrom.status}); polling resumed.`,
      );
    }
    // An ok source stays ok; skip the SQLite write (and WAL churn) on the
    // steady-state ok-to-ok transition. This is only an in-process hint, so a
    // source that failed and recovered is still persisted.
    if (this.lastPersistedStatus === "ok") return;
    this.persistSourceStatus({
      sourceId: this.options.sourceId,
      provider: this.options.provider.providerName,
      status: "ok",
      checkedAt: this.now(),
    });
  }

  /**
   * Persist a source health update without letting storage failures alter the
   * poll outcome. A throw here (SQLITE_BUSY after the busy timeout, disk full)
   * must never be mistaken for a read failure, escape the inner catch, or mask
   * a legitimately classified read.
   */
  private persistSourceStatus(status: SourceStatusInput): void {
    const store = this.options.statusStore;
    if (!store) return;
    try {
      store.recordSourceStatus(status);
      this.lastPersistedStatus = status.status;
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not persist source status: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Make an unreadable source visible instead of silently treating it as empty.
   * The first failure of a streak and every change of detail are always logged;
   * an unchanged failure is repeated on a heartbeat so a long outage does not
   * go silent and look like a dead worker.
   */
  private logReadFailure(
    status: SourceFetchFailureStatus,
    message: string,
    retryAfterMs?: number,
  ): void {
    this.consecutiveReadFailures++;
    const previous = this.lastLoggedFailure;
    this.lastLoggedFailure = { status, message };
    const now = this.now();
    const unchanged = previous?.status === status && previous.message === message;
    const heartbeatDue =
      this.lastFailureLogAt === null || now - this.lastFailureLogAt >= FAILURE_LOG_HEARTBEAT_MS;
    const everyNth = this.consecutiveReadFailures % FAILURE_LOG_EVERY === 0;
    // Log the transition into failure, and any new detail (for example a
    // different HTTP status or classification), but not the same outage on
    // every single tick.
    if (unchanged && !heartbeatDue && !everyNth) return;
    this.lastFailureLogAt = now;

    const streak =
      this.consecutiveReadFailures > 1
        ? ` (${this.consecutiveReadFailures} consecutive failed reads)`
        : "";
    const retry =
      retryAfterMs !== undefined ? ` (retry in ${Math.ceil(retryAfterMs / 1000)}s)` : "";
    switch (status) {
      case "auth-failed":
        console.error(
          `🔒 [${this.name}] source is unreadable${streak}: authentication failed — ${message}. ` +
            "No issues were read; the cursor was left unchanged.",
        );
        break;
      case "rate-limited":
        console.warn(
          `⏳ [${this.name}] source is unreadable${streak}: rate-limited${retry} — ${message}. ` +
            (retryAfterMs !== undefined
              ? "No issues were read; the cursor was left unchanged and reads pause until the provider's retry window passes."
              : "No issues were read; the cursor was left unchanged and the next tick will retry."),
        );
        break;
      default:
        console.warn(
          `⚠️  [${this.name}] source is unreadable${streak}: ${message}. ` +
            "No issues were read; the cursor was left unchanged and the next tick will retry.",
        );
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async reportAction(issue: TIssue, succeeded: boolean, prUrl?: string): Promise<void> {
    const { provider, commentOnAction } = this.options;
    if (!commentOnAction || !provider.reportAction) return;

    try {
      await provider.reportAction(issue, succeeded, prUrl);
    } catch (error) {
      console.warn(
        `⚠️  [${this.name}] could not comment on ${issue.displayId}: ${(error as Error).message}`,
      );
    }
  }
}
