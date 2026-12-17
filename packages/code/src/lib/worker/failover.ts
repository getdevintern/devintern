/**
 * Shared harness failover for every long-running worker surface.
 *
 * Webhook serve, fleet polling, PR mentions, review addressing, conflict
 * resolution, scheduled automations, and estimations all share one
 * {@link HarnessFailover} instance so a usage limit on Codex fails over to
 * Grok (etc.) instead of only working inside `devintern webhook serve`.
 *
 * CLI subprocesses are pinned to the active harness via `AGENT_HARNESS` and
 * signal a limit with {@link USAGE_LIMIT_EXIT_CODE} or a startup failure with
 * {@link HARNESS_UNAVAILABLE_EXIT_CODE}; this module retries the same spawn on
 * the next chain entry, or reports `deferred` when the chain is exhausted.
 * A run whose repo or team env names its own chain follows that one instead
 * ({@link harnessRoute}).
 */

import {
  parseHarnessList,
  resetHarnessSandboxProbeCache,
  resetHintToMs,
  resolveHarnessChain,
  resolveHarnessChainSync,
} from "@devintern/agent-harness";
import type {
  AgentQuotaSnapshot,
  HarnessChainEntry,
  HarnessSandboxProbeResult,
  ResolvedHarness,
  ResolvedHarnessChain,
} from "@devintern/agent-harness";

import { AGENT_START_RETRY_BASE_MS, agentStartRetryDelayMs } from "../agent/agent-start-failure";
import { HarnessFailover } from "../agent/harness-failover";
import type { FailoverOutcome } from "../agent/harness-failover";
import { HARNESS_CHAIN_ENV, resolveAgentModel } from "../agent/model";
import { runHarnessChain } from "../agent/run-harness-chain";
import { dropForeignHarnessCliPaths } from "../agent/selection";
import { resetSandboxResolutionCache } from "../agent/sandbox";
import type { WebhookQueue } from "../state/webhook-queue";
import {
  RATE_LIMIT_FALLBACK_MAX_MS,
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_PERIOD_FLOOR_MS,
  USAGE_LIMIT_FILE_ENV,
  WORKER_CHILD_ENV,
} from "./usage-limit-protocol";
import type { UsageLimitHint } from "./usage-limit-protocol";
import { describeQuotaSnapshot } from "./harness-quota";
import type { PersistedQuotaSnapshot, QuotaSnapshotInput } from "./harness-quota";
import { decideLimitWindow, isUnconfirmedWindow } from "./usage-limit-state";

/** Why no harness in the chain can run ({@link WorkerFailover.exhaustionCause}). */
export type HarnessExhaustionCause = "usage_limit" | "start_failure" | "mixed";

/**
 * How long a harness that could not start is first skipped for this process.
 * Short enough that a fixed path is retried without restarting the worker;
 * repeated failures back off from here ({@link WorkerFailover.reportStartFailure}).
 */
export const HARNESS_UNAVAILABLE_COOLDOWN_MS = AGENT_START_RETRY_BASE_MS;

export interface WorkerFailoverOptions {
  /** Queue used to persist windows and the active harness across restarts. */
  queue?: WebhookQueue | null;
  /**
   * Probe installability at startup (default true). Tests that do not want
   * PATH checks pass false, matching webhook-server's lazy fallback.
   */
  checkInstalled?: boolean;
  /** Override `AGENT_HARNESS` (tests). */
  raw?: string;
  /** Called when every chain entry is limited (pause new agent work). */
  onPause?: (info: {
    untilMs: number;
    harness: string;
    resetHint?: string;
    reason?: "quota";
  }) => void;
  /** Called when a window elapses and at least one harness is available. */
  onResume?: () => void;
  log?: (message: string) => void;
  /** Pre-resolved chain (tests/async startup); otherwise resolved internally. */
  chain?: ResolvedHarnessChain;
  /** Sandbox readiness probe override (tests). */
  probeSandbox?: (entry: {
    name: string;
    path: string;
  }) => HarnessSandboxProbeResult | Promise<HarnessSandboxProbeResult>;
  /** Effective sandbox name override (tests). Defaults to `AGENT_SANDBOX`. */
  sandboxName?: string;
  /** Clock for usage-limit windows (tests). */
  now?: () => number;
  /** Stop new runs within this percent of a quota limit (`0` disables). */
  quotaReservePercent?: number | (() => number);
}

/**
 * In-process failover controller: chain resolution, persistence, failback
 * timers, and child-env pinning.
 */
export class WorkerFailover {
  readonly chain: ResolvedHarnessChain;
  readonly manager: HarnessFailover;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private readonly onPause?: WorkerFailoverOptions["onPause"];
  private readonly onResume?: WorkerFailoverOptions["onResume"];
  private readonly log: (message: string) => void;
  /**
   * Consecutive usage limits per harness that came without a reset time. Each
   * one doubles the fallback cooldown so a quota that is gone for days is not
   * re-probed hourly by launching real tasks. In memory only: a restart starts
   * again from {@link RATE_LIMIT_FALLBACK_MS}.
   */
  private readonly unknownResetStreak = new Map<string, number>();
  /** Consecutive start failures per harness (in memory; see {@link reportStartFailure}). */
  private readonly startFailureStreak = new Map<string, number>();
  private readonly now: () => number;
  /** Shared queue used to pick up quota snapshots written by worker children. */
  private readonly queue: WebhookQueue | null;

  constructor(options: WorkerFailoverOptions = {}) {
    this.now = options.now ?? Date.now;
    this.chain =
      options.chain ??
      resolveHarnessChainSync({
        checkInstalled: options.checkInstalled ?? true,
        raw: options.raw,
      });
    this.onPause = options.onPause;
    this.onResume = options.onResume;
    this.log = options.log ?? ((message) => console.log(message));

    const queue = options.queue;
    this.queue = queue ?? null;
    this.manager = new HarnessFailover({
      entries: this.chain.entries,
      persistLimit: queue ? (harness, untilMs) => queue.setRateLimit(harness, untilMs) : undefined,
      clearPersistedLimit: queue ? (harness) => queue.clearRateLimit(harness) : undefined,
      persistActive: queue ? (harness) => queue.setActiveHarness(harness) : undefined,
      persistLimitState: queue
        ? (harness, state) => queue.setUsageLimitState(harness, state)
        : undefined,
      persistQuota: queue
        ? (harness, snapshot) => queue.setQuotaSnapshot(harness, snapshot)
        : undefined,
      ...(options.quotaReservePercent === undefined
        ? {}
        : { quotaReservePercent: options.quotaReservePercent }),
      log: this.log,
      now: this.now,
    });

    if (queue) {
      try {
        // Read the two pieces of persisted state separately so a corrupt
        // active-harness row does not discard the already-parsed healthy
        // rate-limit windows (that read is deliberately per-row tolerant).
        const limits = queue.getAllRateLimits();
        let active: string | null = null;
        try {
          active = queue.getActiveHarness();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(
            `⚠️  Could not restore persisted active harness, using priority default: ${detail}`,
          );
        }
        this.manager.restoreLimitStates(queue.getAllUsageLimitStates());
        this.manager.restoreQuotas(queue.getAllQuotaSnapshots());
        for (const warning of this.manager.restore(limits, active)) {
          console.warn(`⚠️  ${warning}`);
        }
      } catch (error) {
        // Corrupt persisted state must never block worker startup; fall back to
        // the primary harness with no restored windows.
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`⚠️  Could not restore persisted failover state, starting fresh: ${detail}`);
      }
    }
  }

  /** Canonical name of the active harness. */
  get activeName(): string {
    return this.manager.activeName;
  }

  /** Active chain entry. */
  get active(): HarnessChainEntry {
    return this.manager.active;
  }

  /**
   * Pick up quota snapshots worker children wrote to the shared queue while
   * this process was running, so the next route decision sees them.
   */
  refreshQuotas(): void {
    if (!this.queue) return;
    let snapshots: Record<string, PersistedQuotaSnapshot> | null = null;
    try {
      snapshots = this.queue.getAllQuotaSnapshots();
    } catch {
      // A busy or unreadable queue must not block routing; keep in-memory state.
    }
    if (snapshots) this.manager.restoreQuotas(snapshots);
    const previous = this.manager.activeName;
    this.manager.ensureAvailableActive();
    if (this.manager.activeName !== previous && this.manager.quotaBlockedUntil(previous) !== null) {
      const snapshot = this.manager.quotaSnapshot(previous);
      const summary = snapshot
        ? describeQuotaSnapshot(snapshot, this.manager.quotaReserve(), this.now())
        : "";
      const until = this.manager.quotaBlockedUntil(previous);
      this.log(
        `⏳ ${previous} is close to its usage limit${summary ? ` (${summary})` : ""}; ` +
          `failing over to ${this.manager.activeName}` +
          `${until !== null ? ` until ${new Date(until).toISOString()}` : ""}.`,
      );
    }
    if (this.manager.noneAvailable() && !this.paused) {
      this.paused = true;
      const untilMs = this.manager.earliestResetMs() ?? this.now();
      this.onPause?.({ untilMs, harness: previous, reason: "quota" });
    } else if (this.paused && !this.manager.noneAvailable()) {
      this.paused = false;
      this.onResume?.();
    }
    this.armTimers();
  }

  /**
   * Record a quota snapshot reported by a run on `harness`. The harness is
   * left alone when it is already running; only selection of new runs moves
   * away from a harness whose quota is inside the configured reserve.
   *
   * @returns Epoch ms until which the harness is held by the reserve, or null
   */
  recordQuota(
    harness: string,
    snapshot: QuotaSnapshotInput | AgentQuotaSnapshot,
    observedAtMs: number = this.now(),
  ): number | null {
    const previousActive = this.manager.activeName;
    const wasBlocked = this.manager.quotaBlockedUntil(harness) !== null;
    const record = this.manager.recordQuota(harness, snapshot, observedAtMs);
    const blockedUntil = this.manager.quotaBlockedUntil(harness);
    const nowMs = this.now();
    if (blockedUntil !== null && !wasBlocked) {
      const summary = describeQuotaSnapshot(record, this.manager.quotaReserve(), nowMs);
      this.log(
        `⏳ ${harness} is close to its usage limit${summary ? ` (${summary})` : ""}; ` +
          `routing new runs elsewhere until ${new Date(blockedUntil).toISOString()}.`,
      );
    }
    this.manager.ensureAvailableActive();
    if (this.manager.activeName !== previousActive && blockedUntil !== null) {
      this.log(`🔁 ${harness} quota reserve reached — failing over to ${this.manager.activeName}.`);
    }
    if (this.manager.noneAvailable() && !this.paused) {
      this.paused = true;
      const untilMs = this.manager.earliestResetMs() ?? blockedUntil ?? nowMs;
      this.onPause?.({ untilMs, harness, reason: "quota" });
    }
    this.armTimers();
    return blockedUntil;
  }

  /**
   * All harnesses in the chain are blocked by a limit window, quota reserve or
   * start cooldown; new work pauses until the earliest returns.
   */
  allBlocked(): boolean {
    this.refreshQuotas();
    return this.manager.noneAvailable();
  }

  /** Resolved harness + path for in-process spawns (webhook serve). */
  resolvedHarness(): ResolvedHarness {
    return { harness: this.active.harness, path: this.active.path };
  }

  describeChain(): string {
    return this.manager.describeChain();
  }

  windows(): Record<string, number> {
    this.refreshQuotas();
    return this.manager.windows();
  }

  allLimited(): boolean {
    this.refreshQuotas();
    return this.manager.allLimited();
  }

  /**
   * Whether no chain entry can start a run right now: every entry is either
   * usage-limited or cooling down after a startup failure.
   *
   * Callers that would otherwise touch the repository first (fleet worktree
   * creation, for example) use this to defer before doing disposable work that
   * no child will use.
   */
  allExhausted(): boolean {
    this.refreshQuotas();
    return this.manager.noneAvailable();
  }

  /**
   * Epoch ms when the first chain entry becomes usable again while
   * {@link allExhausted}; `undefined` while an entry is usable now. Covers
   * usage-limit windows and startup-failure cooldowns alike.
   */
  chainUsableAtMs(): number | undefined {
    this.refreshQuotas();
    return this.manager.availableAtMs() ?? undefined;
  }

  /**
   * What keeps the chain from running, or null while an entry is usable:
   * `usage_limit` when every entry is usage-limited, `start_failure` when
   * every entry is cooling down after failing to start, `mixed` otherwise.
   */
  exhaustionCause(): HarnessExhaustionCause | null {
    this.refreshQuotas();
    if (!this.manager.noneAvailable()) return null;
    if (this.manager.allLimited()) return "usage_limit";
    if (this.manager.allUnavailable()) return "start_failure";
    return "mixed";
  }

  /** Live startup-failure cooldown ends per chain entry (in memory only). */
  startCooldowns(): Record<string, number> {
    return this.manager.startCooldowns();
  }

  /** Startup banner line (`Agent harness: a → b (failover enabled)`). */
  describeStartup(): string {
    return `Agent harness: ${this.manager.describeChain()}${
      this.chain.multiHarness ? " (failover enabled)" : ""
    }`;
  }

  /**
   * Environment overlay for a CLI child: pin `AGENT_HARNESS` to the active
   * entry (or the first usable entry of the run's own chain) so one-shot
   * resolution uses that harness, keep the configured chain so model
   * resolution can tell a fallback from the primary, and point at a hint file.
   */
  childEnv(
    base: Record<string, string | undefined>,
    hintPath: string,
    waitingFor?: string,
  ): Record<string, string | undefined> {
    this.refreshQuotas();
    const own = runHarnessChain(base);
    const harness =
      waitingFor ?? (own ? (this.manager.selectFrom(own) ?? own[0]!) : this.manager.activeName);
    const env = {
      ...base,
      AGENT_HARNESS: harness,
      [HARNESS_CHAIN_ENV]: (own ?? this.chain.parsed).join(","),
      [WORKER_CHILD_ENV]: "1",
      [USAGE_LIMIT_FILE_ENV]: hintPath,
    };
    const primary = own?.[0] ?? (waitingFor ? this.chain.parsed[0] : undefined);
    if (primary) dropForeignHarnessCliPaths(env, harness, primary);
    return env;
  }

  /**
   * Record a usage limit and fail over. Pauses via {@link onPause} when the
   * chain is exhausted; always rearms the failback timer.
   *
   * @param hint - Reset hint the child wrote, if any
   * @param harness - Harness the limited child ran on. Pass it whenever runs
   *   can overlap: by the time a long run reports, another run may already
   *   have failed over, and charging the limit to the now-active fallback
   *   would close the whole chain.
   */
  reportFromHint(
    hint?: UsageLimitHint,
    harness: string = this.manager.activeName,
  ): FailoverOutcome {
    const until = this.limitUntilFromHint(hint, harness);
    const outcome = this.manager.reportUsageLimit(until, harness);
    if (outcome.kind === "exhausted") {
      this.paused = true;
      this.onPause?.({ untilMs: outcome.untilMs, harness, resetHint: hint?.resetsAt });
    }
    this.armTimers();
    return outcome;
  }

  /**
   * Record a usage limit reported by a run pinned to `harness` (an automation
   * or estimation `harness`, a pinned fleet job). The caller never re-spawns
   * on another harness.
   *
   * When `harness` is the active chain entry this is a normal
   * {@link reportFromHint}: other jobs must stop using a limited harness.
   * Otherwise only the window is recorded, so the active harness does not
   * change. Either way the unknown-reset escalation applies.
   *
   * @param harness - Harness the pinned child ran on
   * @param hint - Reset hint the child wrote, if any
   * @returns Epoch ms when `harness` is usable again
   */
  recordLimit(harness: string, hint?: UsageLimitHint): number {
    if (harness === this.manager.activeName) {
      this.reportFromHint(hint, harness);
    } else {
      this.manager.recordWindow(harness, this.limitUntilFromHint(hint, harness));
      this.armTimers();
    }
    return this.limitedUntil(harness) ?? this.now();
  }

  /**
   * Epoch ms until which `harness` is usage-limited, or `null` when it has no
   * open window. Covers chain entries and harnesses only pinned runs use.
   */
  limitedUntil(harness: string): number | null {
    this.refreshQuotas();
    return this.manager.blockedUntil(harness, this.now());
  }

  /**
   * Earliest open window end among chain entries (`undefined` when none).
   * Windows recorded for harnesses outside the chain are ignored: they say
   * nothing about when the chain can run again.
   */
  earliestChainResetMs(now: number = this.now()): number | undefined {
    this.refreshQuotas();
    const windows = this.manager.windows();
    const manager = this.manager as {
      quotaBlockedUntil?: (harness: string, nowMs: number) => number | null;
    };
    const open = this.chain.entries
      .map((entry) => {
        const rate = windows[entry.name];
        const rateUntil = rate !== undefined && rate > now ? rate : 0;
        const quota =
          typeof manager.quotaBlockedUntil === "function"
            ? (manager.quotaBlockedUntil(entry.name, now) ?? 0)
            : 0;
        return Math.max(rateUntil, quota);
      })
      .filter((until) => until > now);
    return open.length > 0 ? Math.min(...open) : undefined;
  }

  /**
   * Window end for a reported limit: short for a first text-only detection,
   * otherwise the stated reset time or the escalating fallback.
   */
  private limitUntilFromHint(hint: UsageLimitHint | undefined, harness: string): number {
    const now = this.now();
    const known =
      hint?.untilMs && hint.untilMs > now ? hint.untilMs : resetHintToMs(hint?.resetsAt, now);
    const { untilMs, state } = decideLimitWindow(this.manager.limitState(harness), {
      source: hint?.source,
      now,
      statedUntilMs: known,
      fallbackMs: () => this.unknownResetCooldownMs(harness, hint?.period),
    });
    this.manager.setLimitState(harness, state);
    if (isUnconfirmedWindow(state, untilMs)) {
      this.log(
        `⏱️  ${harness} may be usage-limited (unconfirmed: detected from agent output); ` +
          `rechecking at ${new Date(untilMs).toISOString()}.`,
      );
    } else if (known !== null) {
      this.unknownResetStreak.delete(harness);
    }
    return untilMs;
  }

  /**
   * A run on the active harness completed, so its quota is back: the next
   * limit without a reset time starts again from the base fallback.
   */
  recordSuccess(harness: string = this.manager.activeName): void {
    this.unknownResetStreak.delete(harness);
    this.startFailureStreak.delete(harness);
    this.manager.setLimitState(harness, null);
  }

  /**
   * Record that a child could not start `harness` and cool it down. Each
   * consecutive start failure doubles the cooldown (1m, 2m, 4m, ... up to
   * 30m), so an agent CLI with a bad API key is not relaunched every couple
   * of minutes. A successful run resets the streak ({@link recordSuccess}).
   *
   * @param harness - Harness the failed child ran on
   * @returns What the failover decided
   */
  reportStartFailure(harness: string = this.manager.activeName): FailoverOutcome {
    const streak = (this.startFailureStreak.get(harness) ?? 0) + 1;
    this.startFailureStreak.set(harness, streak);
    const delayMs = agentStartRetryDelayMs(streak);
    if (streak > 1) {
      this.log(
        `🛠️  ${harness} failed to start ${streak} times in a row; ` +
          `not trying it again for ${Math.round(delayMs / 60_000)}m.`,
      );
    }
    return this.manager.reportHarnessUnavailable(this.now() + delayMs, harness);
  }

  /**
   * Fallback cooldown for a limit with no reset time: doubles per consecutive
   * occurrence on the same harness (1h, 2h, 4h, ... up to 24h), and never
   * shorter than the floor for a named quota period (a monthly quota waits at
   * least a day).
   */
  private unknownResetCooldownMs(harness: string, period?: UsageLimitHint["period"]): number {
    const streak = (this.unknownResetStreak.get(harness) ?? 0) + 1;
    this.unknownResetStreak.set(harness, streak);
    const backoff = Math.min(
      RATE_LIMIT_FALLBACK_MS * 2 ** Math.min(streak - 1, 10),
      RATE_LIMIT_FALLBACK_MAX_MS,
    );
    const cooldown = Math.max(backoff, period ? RATE_LIMIT_PERIOD_FLOOR_MS[period] : 0);
    const hours = Math.round((cooldown / 3_600_000) * 10) / 10;
    this.log(
      `⏱️  ${harness} reported a ${period ? `${period} ` : ""}usage limit without a reset time ` +
        `(${streak} in a row); re-checking in ${hours}h.`,
    );
    return cooldown;
  }

  /** Start (or restart) the failback/resume timer at the earliest window. */
  armTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // While paused, a startup-failure cooldown ending can make the chain
    // usable before any usage window does (a mixed pause), so wake for it too.
    const candidates = [
      this.manager.earliestWindowEndMs(),
      this.manager.earliestQuotaEndMs(),
      this.paused ? this.manager.earliestCooldownEndMs() : null,
    ].filter((ms): ms is number => ms !== null);
    if (candidates.length === 0) {
      return;
    }
    const nextMs = Math.min(...candidates);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        const nowMs = this.now();
        // Falling back may select a harness whose sandbox readiness changed
        // (binary updated/reconfigured); re-probe it on the next readiness
        // resolution instead of trusting the cached failure.
        resetHarnessSandboxProbeCache();
        for (const [harness, until] of Object.entries(this.manager.windows())) {
          if (until <= nowMs) {
            this.manager.windowElapsed(harness);
          }
        }
        // Quota holds expire by clock without a row to clear: reselect the
        // highest-priority harness that is usable again.
        const previous = this.manager.activeName;
        const selected = this.manager.ensureAvailableActive();
        if (selected.name !== previous) {
          this.log(`🔁 Quota window elapsed — resuming on ${selected.name} (from ${previous}).`);
        }
        if (this.paused && !this.manager.noneAvailable()) {
          this.paused = false;
          this.onResume?.();
        }
        this.armTimers();
      },
      Math.max(0, nextMs - this.now()),
    );
  }

  /**
   * Clear one harness's usage-limit window and reselect the active entry by
   * priority, exactly like a window elapsing naturally.
   *
   * The in-memory window is authoritative for this process while it runs; the
   * caller also clears the persisted `rate_limit:<harness>` row so a restart
   * does not restore it. When clearing the last open window of a paused chain,
   * the pause callbacks fire so queued work resumes immediately.
   *
   * @param harness - Canonical harness name
   * @returns The active harness after the clear
   */
  clearLimit(harness: string): string {
    this.manager.setLimitState(harness, null);
    this.manager.clearQuota(harness);
    this.manager.windowElapsed(harness);
    if (this.paused && !this.manager.allLimited()) {
      this.paused = false;
      this.onResume?.();
    }
    this.armTimers();
    return this.manager.activeName;
  }

  /**
   * Record a manual usage-limit window for one harness, then reselect the
   * active entry. Used by `harness clear-limit --until`: the operator can stop
   * new work on a harness without waiting for a real limit report.
   *
   * @param harness - Canonical harness name
   * @param untilMs - Epoch ms when the harness may run again
   * @returns The active harness after the change
   */
  setLimit(harness: string, untilMs: number): string {
    this.manager.setLimitState(harness, null);
    this.manager.clearQuota(harness);
    this.manager.recordWindow(harness, untilMs);
    this.manager.ensureAvailableActive();
    if (this.manager.allLimited() && !this.paused) {
      this.paused = true;
      this.onPause?.({ untilMs: this.manager.earliestResetMs() ?? untilMs, harness });
    }
    this.armTimers();
    return this.manager.activeName;
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * After restoring persisted windows, pause immediately when every entry is
   * still limited instead of recording a fresh limit on the active harness.
   */
  pauseIfExhaustedOnRestore(): void {
    if (this.manager.allLimited()) {
      this.paused = true;
      const untilMs = this.manager.earliestResetMs() ?? Date.now();
      this.onPause?.({ untilMs, harness: this.manager.activeName });
    }
    this.armTimers();
  }

  /** Warn about dropped chain entries and log the effective chain. */
  announceStartup(): void {
    for (const issue of this.chain.issues) {
      console.warn(`⚠️  ${issue.message}`);
    }
    this.log(`   ${this.describeStartup()}`);
    if (this.chain.multiHarness) {
      // Model ids are harness-specific; show what each entry will actually run
      // so a fallback configured with no model is obvious at startup.
      const models = this.chain.entries
        .map(
          (entry) =>
            `${entry.name}: ${resolveAgentModel(entry.name, this.chain.parsed) ?? "default"}`,
        )
        .join(" | ");
      this.log(`   Models: ${models}`);
    }
  }
}

let instance: WorkerFailover | null = null;

/**
 * Initialize process-wide failover. Replaces any previous instance (tests).
 *
 * @param options - Persistence, pause/resume hooks, and installability
 */
export async function startWorkerFailover(
  options: WorkerFailoverOptions = {},
): Promise<WorkerFailover> {
  instance?.stop();
  // A fresh start is a configuration reload: drop cached sandbox readiness so
  // a fixed <HARNESS>_CLI_PATH is probed again, and spawn-time sandbox
  // selection runs again for each harness instead of reusing stale picks.
  resetHarnessSandboxProbeCache();
  resetSandboxResolutionCache();
  const chain =
    options.chain ??
    (await resolveHarnessChain({
      checkInstalled: options.checkInstalled ?? true,
      raw: options.raw,
      ...(options.sandboxName !== undefined ? { sandboxName: options.sandboxName } : {}),
      ...(options.probeSandbox ? { probeSandbox: options.probeSandbox } : {}),
    }));
  instance = new WorkerFailover({ ...options, chain });
  instance.announceStartup();
  instance.pauseIfExhaustedOnRestore();
  return instance;
}

/** The process-wide controller, or null when failover has not been started. */
export function getWorkerFailover(): WorkerFailover | null {
  return instance;
}

/**
 * Harness to record on a run the worker opens before its CLI child resolves
 * one (conflict resolution, auto-merge review).
 *
 * The run row is written by the parent, so the child's own harness choice is
 * not known yet: use the harness a pinned job will run, otherwise the failover
 * entry that is active now, otherwise the configured primary. Reading
 * `AGENT_HARNESS[0]` alone mislabels runs that failed over to a fallback.
 *
 * @param pinned - Harness explicitly pinned by the job, when it has one
 * @param env - Composed run env, for a repo or team with its own chain
 * @returns Harness id for the run record
 */
export function runHarnessForRecording(
  pinned?: string,
  env: Record<string, string | undefined> = {},
): string {
  if (pinned) return pinned;
  const failover = getWorkerFailover();
  const own = runHarnessChain(env);
  if (own) return failover?.manager.selectFrom(own) ?? own[0]!;
  return failover?.activeName ?? parseHarnessList(process.env.AGENT_HARNESS)[0];
}

/**
 * {@link harnessChainBlockedUntil} for one run: judged on the run's own chain
 * when its env names one.
 */
export function harnessRunBlockedUntil(
  env: Record<string, string | undefined> | undefined,
  failover: WorkerFailover | null = getWorkerFailover(),
  now: number = Date.now(),
): number | undefined {
  const own = env && runHarnessChain(env);
  if (!own) return harnessChainBlockedUntil(failover, now);
  return failover?.manager.usableAtMs(own) ?? undefined;
}

/**
 * When no harness in the chain can start a run, the earliest time one of them
 * becomes usable again; `undefined` while any entry can start a run. Each
 * entry is blocked by a usage-limit window, a startup-failure cooldown, or
 * both (then the later of the two counts for it).
 *
 * Pickup loops use this to pause once with a reason instead of claiming and
 * deferring every ready task on each tick.
 */
export function harnessChainBlockedUntil(
  failover: WorkerFailover | null = getWorkerFailover(),
  now: number = Date.now(),
): number | undefined {
  if (!failover) return undefined;
  if (failover.allLimited()) return failover.earliestChainResetMs(now);
  if (!failover.allExhausted()) return undefined;
  return failover.chainUsableAtMs();
}

const EXHAUSTION_CAUSE_LABELS: Record<HarnessExhaustionCause, string> = {
  usage_limit: "usage limit",
  start_failure: "agent start failures",
  mixed: "usage limits and agent start failures",
};

/**
 * Human-readable reason for a harness-chain pause, shared by pickup loops.
 *
 * @param untilMs - When the chain becomes usable again
 * @param failover - Controller to word the cause from (usage limit when unknown)
 */
export function harnessBlockedReason(
  untilMs: number,
  failover: WorkerFailover | null = getWorkerFailover(),
): string {
  const cause = failover?.exhaustionCause() ?? "usage_limit";
  return (
    `no agent harness is available until ${new Date(untilMs).toISOString()} ` +
    `(${EXHAUSTION_CAUSE_LABELS[cause]})`
  );
}

/**
 * Lazy fallback for in-process callers (webhook-server tests) that spawn
 * before {@link startWorkerFailover}. Does not persist or probe PATH.
 */
export function ensureWorkerFailover(): WorkerFailover {
  if (instance) {
    return instance;
  }
  instance = new WorkerFailover({ checkInstalled: false });
  return instance;
}

/** Drop the process-wide controller (tests). */
export function resetWorkerFailover(): void {
  instance?.stop();
  instance = null;
}
