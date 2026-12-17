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

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  parseHarnessList,
  resetHarnessSandboxProbeCache,
  resetHintToMs,
  resolveHarnessChain,
  resolveHarnessChainSync,
} from "@devintern/agent-harness";
import type {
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
import { dropForeignHarnessCliPaths, pinnedHarnessChildEnv } from "../agent/selection";
import { resetSandboxResolutionCache } from "../agent/sandbox";
import type { WebhookQueue } from "../state/webhook-queue";
import { waitingRoute } from "./harness-route";
import type { UsageLimitWaitOptions } from "./harness-route";
import {
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  RATE_LIMIT_FALLBACK_MAX_MS,
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_PERIOD_FLOOR_MS,
  readUsageLimitHint,
  TASK_SKIP_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  WORKER_CHILD_ENV,
  WORKTREE_BUSY_EXIT_CODE,
} from "./usage-limit-protocol";
import type { UsageLimitHint } from "./usage-limit-protocol";

export type CliFailoverResult = "ok" | "failed" | "deferred" | "skipped";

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
  onPause?: (info: { untilMs: number; harness: string; resetHint?: string }) => void;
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
    this.manager = new HarnessFailover({
      entries: this.chain.entries,
      persistLimit: queue ? (harness, untilMs) => queue.setRateLimit(harness, untilMs) : undefined,
      clearPersistedLimit: queue ? (harness) => queue.clearRateLimit(harness) : undefined,
      persistActive: queue ? (harness) => queue.setActiveHarness(harness) : undefined,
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

  /** Resolved harness + path for in-process spawns (webhook serve). */
  resolvedHarness(): ResolvedHarness {
    return { harness: this.active.harness, path: this.active.path };
  }

  describeChain(): string {
    return this.manager.describeChain();
  }

  windows(): Record<string, number> {
    return this.manager.windows();
  }

  allLimited(): boolean {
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
    return this.manager.noneAvailable();
  }

  /**
   * Epoch ms when the first chain entry becomes usable again while
   * {@link allExhausted}; `undefined` while an entry is usable now. Covers
   * usage-limit windows and startup-failure cooldowns alike.
   */
  chainUsableAtMs(): number | undefined {
    return this.manager.availableAtMs() ?? undefined;
  }

  /**
   * What keeps the chain from running, or null while an entry is usable:
   * `usage_limit` when every entry is usage-limited, `start_failure` when
   * every entry is cooling down after failing to start, `mixed` otherwise.
   */
  exhaustionCause(): HarnessExhaustionCause | null {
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
    const until = this.manager.windows()[harness];
    return until !== undefined && until > this.now() ? until : null;
  }

  /**
   * Earliest open window end among chain entries (`undefined` when none).
   * Windows recorded for harnesses outside the chain are ignored: they say
   * nothing about when the chain can run again.
   */
  earliestChainResetMs(now: number = this.now()): number | undefined {
    const windows = this.manager.windows();
    const open = this.chain.entries
      .map((entry) => windows[entry.name])
      .filter((until): until is number => until !== undefined && until > now);
    return open.length > 0 ? Math.min(...open) : undefined;
  }

  /** Window end for a limit from its hint, or the escalating fallback. */
  private limitUntilFromHint(hint: UsageLimitHint | undefined, harness: string): number {
    const now = this.now();
    const known =
      hint?.untilMs && hint.untilMs > now ? hint.untilMs : resetHintToMs(hint?.resetsAt, now);
    if (known !== null) {
      this.unknownResetStreak.delete(harness);
      return known;
    }
    return now + this.unknownResetCooldownMs(harness, hint?.period);
  }

  /**
   * A run on the active harness completed, so its quota is back: the next
   * limit without a reset time starts again from the base fallback.
   */
  recordSuccess(harness: string = this.manager.activeName): void {
    this.unknownResetStreak.delete(harness);
    this.startFailureStreak.delete(harness);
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
      this.paused ? this.manager.earliestCooldownEndMs() : null,
    ].filter((ms): ms is number => ms !== null);
    if (candidates.length === 0) {
      return;
    }
    const nextMs = Math.min(...candidates);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        const nowMs = Date.now();
        // Falling back may select a harness whose sandbox readiness changed
        // (binary updated/reconfigured); re-probe it on the next readiness
        // resolution instead of trusting the cached failure.
        resetHarnessSandboxProbeCache();
        for (const [harness, until] of Object.entries(this.manager.windows())) {
          if (until <= nowMs) {
            this.manager.windowElapsed(harness);
          }
        }
        if (this.paused && !this.manager.noneAvailable()) {
          this.paused = false;
          this.onResume?.();
        }
        this.armTimers();
      },
      Math.max(0, nextMs - Date.now()),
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

/**
 * Run a CLI child, retrying on usage-limit exit 75 or harness-startup exit 78
 * until the chain is exhausted. A retry-gate skip
 * ({@link TASK_SKIP_EXIT_CODE}) is reported as `"skipped"` immediately:
 * another harness would make the same decision. When failover has not been
 * started, the spawn runs once with the caller's env (one-shot / tests).
 *
 * With `options.harnessPin` the job named its own agent: the child runs once
 * pinned to that harness, outside the failover chain, and a usage-limit or
 * harness-startup exit is reported as `"deferred"` instead of failing over.
 * A usage limit is still recorded for the pinned harness
 * ({@link WorkerFailover.recordLimit}) so later runs see its reset time.
 *
 * With `options.usageLimitWait` (`usage_limit_resume = "wait"`) the run never
 * fails over after a usage limit: the limit is recorded, `onWait` is told the
 * harness that hit it, and the run is `"deferred"`. Passing that harness back
 * as `usageLimitWait.harness` runs the retry on it alone, as long as it is
 * still in the run's chain.
 *
 * @param spawnOnce - Spawn the child with the given env; return its exit code
 * @param baseEnv - Environment to pin the active harness onto
 * @param options.harnessPin - Harness the job pinned (skips failover)
 * @param options.usageLimitWait - Wait for the interrupted harness instead of failing over
 */
export async function runWithFailover(
  spawnOnce: (env: Record<string, string | undefined>) => Promise<number>,
  baseEnv: Record<string, string | undefined> = { ...process.env },
  options: { harnessPin?: string; usageLimitWait?: UsageLimitWaitOptions } = {},
): Promise<CliFailoverResult> {
  const failover = getWorkerFailover();
  if (options.harnessPin) {
    const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
    const hintPath = join(hintDir, "hint.json");
    try {
      const code = await spawnOnce(pinnedChildEnvWithHint(baseEnv, options.harnessPin, hintPath));
      if (code === USAGE_LIMIT_EXIT_CODE) {
        // Never re-spawn elsewhere, but record the window so later runs
        // pinned to (or failing over onto) this harness wait for its reset.
        failover?.recordLimit(options.harnessPin, readUsageLimitHint(hintPath));
        return "deferred";
      }
      if (code === AUTOMATION_ACCESS_EXIT_CODE) return "deferred";
      if (code === HARNESS_UNAVAILABLE_EXIT_CODE) return "deferred";
      if (code === WORKTREE_BUSY_EXIT_CODE) return "deferred";
      if (code === TASK_SKIP_EXIT_CODE) return "skipped";
      return code === 0 ? "ok" : "failed";
    } finally {
      rmSync(hintDir, { recursive: true, force: true });
    }
  }
  if (!failover) {
    const code = await spawnOnce(baseEnv);
    if (code === AUTOMATION_ACCESS_EXIT_CODE) return "deferred";
    if (code === HARNESS_UNAVAILABLE_EXIT_CODE) return "deferred";
    if (code === WORKTREE_BUSY_EXIT_CODE) return "deferred";
    if (code === TASK_SKIP_EXIT_CODE) return "skipped";
    return code === 0 ? "ok" : "failed";
  }

  const wait = options.usageLimitWait;
  const route = waitingRoute(failover, baseEnv, wait?.harness);
  const attempts = Math.max(1, route.size);
  for (let attempt = 0; attempt < attempts; attempt++) {
    // Captured before the spawn: concurrent runs can fail over while this
    // child runs, and its exit must be charged to the harness it ran on.
    const harness = route.next();
    if (harness === undefined) {
      return "deferred";
    }
    const hintDir = mkdtempSync(join(tmpdir(), "devintern-usage-limit-"));
    const hintPath = join(hintDir, "hint.json");
    try {
      const code = await spawnOnce(failover.childEnv(baseEnv, hintPath, route.waitingFor));
      if (code === AUTOMATION_ACCESS_EXIT_CODE) return "deferred";
      if (code === WORKTREE_BUSY_EXIT_CODE) return "deferred";
      if (code === TASK_SKIP_EXIT_CODE) return "skipped";
      if (code === HARNESS_UNAVAILABLE_EXIT_CODE) {
        // The child never started: skip this entry for the process and try
        // the next one without recording a usage-limit window.
        if (route.startFailure(harness)) {
          return "deferred";
        }
        continue;
      }
      if (code !== USAGE_LIMIT_EXIT_CODE) {
        if (code === 0) failover.recordSuccess(harness);
        return code === 0 ? "ok" : "failed";
      }
      const exhausted = route.usageLimit(harness, readUsageLimitHint(hintPath));
      if (wait) {
        console.log(
          `⏸️  ${harness} hit a usage limit; usage_limit_resume = "wait", so this task waits ` +
            `for ${harness} instead of failing over.`,
        );
        wait.onWait(harness);
        return "deferred";
      }
      if (exhausted) {
        return "deferred";
      }
    } finally {
      rmSync(hintDir, { recursive: true, force: true });
    }
  }
  return "deferred";
}

/**
 * Child env for a run pinned to `harnessPin` that still reports its usage
 * limit: {@link pinnedHarnessChildEnv} (pinned `AGENT_HARNESS`, worker-child
 * marker so a limit exits 75) plus a hint file for the reset time. The
 * failover child-env overlay is deliberately not applied.
 *
 * @param base - Composed environment
 * @param harnessPin - Harness the job pinned
 * @param hintPath - File the child writes its usage-limit hint into
 */
export function pinnedChildEnvWithHint(
  base: Record<string, string | undefined>,
  harnessPin: string,
  hintPath: string,
): Record<string, string | undefined> {
  return { ...pinnedHarnessChildEnv(base, harnessPin), [USAGE_LIMIT_FILE_ENV]: hintPath };
}

/**
 * Map {@link runWithFailover} onto the poller's `TaskExecutionResult`
 * (`boolean | "deferred" | "skipped"`). The union is spelled out here rather
 * than imported so this module stays free of an import cycle with the acquirer.
 */
export function cliResultToTaskResult(result: CliFailoverResult): boolean | "deferred" | "skipped" {
  if (result === "ok") {
    return true;
  }
  if (result === "deferred") {
    return "deferred";
  }
  if (result === "skipped") {
    return "skipped";
  }
  return false;
}
