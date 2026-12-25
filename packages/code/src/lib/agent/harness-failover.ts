/**
 * Harness failover state machine for worker mode.
 *
 * Given a priority-ordered harness chain (from `AGENT_HARNESS=claude-code,codex`),
 * tracks the active harness and per-harness usage-limit windows so the queue
 * keeps processing on a fallback when the primary hits its limit, and returns
 * to the primary once its window elapses (failback).
 *
 * This module is the in-memory source of truth. Persistence hooks let the
 * webhook server mirror the state into the queue database (`webhook_meta`
 * keys, per-harness) so a worker restart recovers the windows and the active
 * harness instead of immediately retrying a still-limited agent.
 *
 * Selection is deterministic: the active harness is always the highest-priority
 * (lowest-index) entry whose limit window has elapsed, so failback to the
 * primary happens automatically as soon as its window ends.
 */

import type { HarnessChainEntry } from "@devintern/agent-harness";
import {
  normalizeQuotaReservePercent,
  quotaBlockedUntilMs,
  toPersistedQuotaSnapshot,
} from "../worker/harness-quota";
import type { PersistedQuotaSnapshot, QuotaSnapshotInput } from "../worker/harness-quota";
import type { UsageLimitState } from "../worker/usage-limit-state";

/** What happened after a harness reported a usage limit. */
export type FailoverOutcome =
  | {
      kind: "switched";
      from: string;
      to: string;
      /** Epoch ms when the from-harness window ends. */
      untilMs: number;
    }
  | {
      kind: "stayed";
      entry: string;
      untilMs: number;
    }
  | {
      kind: "exhausted";
      /**
       * No chain entry is usable (each is usage-limited or cooling down after
       * a startup failure); the caller must pause until this time.
       */
      untilMs: number;
    };

/** Persistence + clock hooks injected by the host (webhook server / tests). */
export interface HarnessFailoverOptions {
  /** Priority-ordered usable chain entries (from `resolveHarnessChain`). */
  entries: HarnessChainEntry[];
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number;
  /** Persist a per-harness limit window (epoch ms). */
  persistLimit?: (harness: string, untilMs: number) => void;
  /** Remove a harness's persisted limit window. */
  clearPersistedLimit?: (harness: string) => void;
  /** Persist the current active harness name. */
  persistActive?: (harness: string) => void;
  /** Persist, or with `null` forget, what is known about a harness's last limit. */
  persistLimitState?: (harness: string, state: UsageLimitState | null) => void;
  /** Persist, or with `null` forget, a harness's latest reported quota snapshot. */
  persistQuota?: (harness: string, snapshot: PersistedQuotaSnapshot | null) => void;
  /** Stop new runs within this percent of a quota limit (`0` disables). */
  quotaReservePercent?: number | (() => number);
  /** Log line override (tests). Defaults to `console.log`. */
  log?: (message: string) => void;
}

/**
 * Manage the active harness of a chain and its per-harness limit windows.
 */
export class HarnessFailover {
  private readonly entries: HarnessChainEntry[];
  private readonly limited = new Map<string, number>();
  /**
   * Harnesses that could not start under the sandbox, with a short process-only
   * cooldown. Unlike usage-limit windows these are not persisted: a restart or
   * a config reload should get a fresh probe.
   */
  private readonly unavailable = new Map<string, number>();
  /** Unavailable entries whose cooldown is a provider network block. */
  private readonly networkBlocked = new Set<string>();
  /**
   * Source and confirmation of each harness's last usage limit. Outlives the
   * limit window, until a run succeeds on the harness or the limit is cleared.
   */
  private readonly limitStates = new Map<string, UsageLimitState>();
  /** Latest reported quota snapshot per harness (persisted alongside limit windows). */
  private readonly quotaSnapshots = new Map<string, PersistedQuotaSnapshot>();
  private activeIndex = 0;
  private readonly now: () => number;
  private readonly persistLimit?: (harness: string, untilMs: number) => void;
  private readonly clearPersistedLimit?: (harness: string) => void;
  private readonly persistActive?: (harness: string) => void;
  private readonly persistLimitState?: (harness: string, state: UsageLimitState | null) => void;
  private readonly persistQuota?: (
    harness: string,
    snapshot: PersistedQuotaSnapshot | null,
  ) => void;
  private readonly quotaReservePercent?: number | (() => number);
  private readonly log: (message: string) => void;

  constructor(options: HarnessFailoverOptions) {
    if (options.entries.length === 0) {
      throw new Error("HarnessFailover requires at least one chain entry");
    }
    this.entries = options.entries;
    this.now = options.now ?? Date.now;
    this.persistLimit = options.persistLimit;
    this.clearPersistedLimit = options.clearPersistedLimit;
    this.persistActive = options.persistActive;
    this.persistLimitState = options.persistLimitState;
    this.persistQuota = options.persistQuota;
    this.quotaReservePercent = options.quotaReservePercent;
    this.log = options.log ?? ((message: string) => console.log(message));
  }

  /** What is remembered about `harness`'s last usage limit. */
  limitState(harness: string): UsageLimitState | undefined {
    return this.limitStates.get(harness);
  }

  /** Remember (or with `null` forget) `harness`'s last usage limit. */
  setLimitState(harness: string, state: UsageLimitState | null): void {
    if (state) this.limitStates.set(harness, state);
    else if (!this.limitStates.delete(harness)) return;
    this.persistLimitState?.(harness, state);
  }

  /** Seed the remembered limit states from persistence after a restart. */
  restoreLimitStates(states: Record<string, UsageLimitState>): void {
    for (const [harness, state] of Object.entries(states)) this.limitStates.set(harness, state);
  }

  /** Configured quota reserve percentage (`0` disables quota-aware routing). */
  quotaReserve(): number {
    const configured =
      typeof this.quotaReservePercent === "function"
        ? this.quotaReservePercent()
        : this.quotaReservePercent;
    return normalizeQuotaReservePercent(configured);
  }

  /** Latest reported quota snapshot of `harness`, when one is known. */
  quotaSnapshot(harness: string): PersistedQuotaSnapshot | undefined {
    return this.quotaSnapshots.get(harness);
  }

  /** Latest reported quota snapshots, keyed by harness. */
  quotas(): Record<string, PersistedQuotaSnapshot> {
    return Object.fromEntries(this.quotaSnapshots);
  }

  /**
   * Record a harness's latest quota snapshot, keeping only a snapshot newer
   * than the one already known. The caller (the worker) may persist synchronously.
   */
  recordQuota(
    harness: string,
    snapshot: QuotaSnapshotInput,
    observedAtMs: number = this.now(),
    options: { persist?: boolean } = {},
  ): PersistedQuotaSnapshot {
    const record = toPersistedQuotaSnapshot(snapshot, observedAtMs);
    const existing = this.quotaSnapshots.get(harness);
    if (existing && existing.observedAtMs > record.observedAtMs) return existing;
    this.quotaSnapshots.set(harness, record);
    if (options.persist !== false) this.persistQuota?.(harness, record);
    return record;
  }

  /** Seed quota snapshots from persistence after a restart (no write-back). */
  restoreQuotas(snapshots: Record<string, PersistedQuotaSnapshot>): boolean {
    let changed = false;
    for (const [harness, snapshot] of Object.entries(snapshots)) {
      const existing = this.quotaSnapshots.get(harness);
      if (!existing || snapshot.observedAtMs >= existing.observedAtMs) {
        if (
          !existing ||
          existing.observedAtMs !== snapshot.observedAtMs ||
          JSON.stringify(existing.windows) !== JSON.stringify(snapshot.windows)
        ) {
          changed = true;
        }
        this.quotaSnapshots.set(harness, snapshot);
      }
    }
    return changed;
  }

  /** Forget a harness's quota snapshot (manual clear-limit override). */
  clearQuota(harness: string): void {
    if (!this.quotaSnapshots.delete(harness)) return;
    this.persistQuota?.(harness, null);
  }

  /** Epoch ms until which `harness` is held by its quota reserve, or null. */
  quotaBlockedUntil(harness: string, nowMs: number = this.now()): number | null {
    return quotaBlockedUntilMs(this.quotaSnapshots.get(harness), this.quotaReserve(), nowMs);
  }

  /** Epoch ms until which `harness` is blocked by a limit window or quota reserve, or null. */
  blockedUntil(harness: string, nowMs: number = this.now()): number | null {
    const until = this.limited.get(harness);
    const rate = until !== undefined && until > nowMs ? until : 0;
    const quota = this.quotaBlockedUntil(harness, nowMs) ?? 0;
    const blocked = Math.max(rate, quota);
    return blocked > nowMs ? blocked : null;
  }

  /** The currently active chain entry. */
  get active(): HarnessChainEntry {
    return this.entries[this.activeIndex]!;
  }

  /** Canonical name of the active harness. */
  get activeName(): string {
    return this.active.name;
  }

  /** Whether the active harness is the first (priority) entry. */
  get onPrimary(): boolean {
    return this.activeIndex === 0;
  }

  /** Ordered canonical names, for logging ("a → b → c"). */
  describeChain(): string {
    return this.entries.map((e) => e.name).join(" → ");
  }

  /**
   * Snapshot of the tracked per-harness limit windows (epoch ms).
   *
   * Entries whose window has already ended are left in place until
   * {@link windowElapsed} clears them, so a host timer can observe the
   * expiration and run the failback.
   */
  windows(): Record<string, number> {
    return Object.fromEntries(this.limited);
  }

  /**
   * Seed state from persisted per-harness windows (queue DB) after a restart.
   *
   * Future windows are restored for every harness, in the chain or not: a
   * repo's own chain or a pinned run may use one outside it. Expired windows
   * are dropped from persistence as stale state. Selection
   * afterwards is priority-driven: the highest-priority entry without an
   * open window becomes active, so a still-limited primary is never retried
   * and a fallback from before the restart is kept when it is the best
   * available entry.
   *
   * When the selected entry differs from the persisted active name, it is
   * written back through {@link HarnessFailoverOptions.persistActive}: a name
   * that left the chain (edited or shortened `AGENT_HARNESS`) is not seen
   * again on later restarts (the warning is one-time), and a fallback whose
   * higher-priority entry recovered while the worker was down does not stay
   * recorded as active (the dashboard reads that row). A persisted name that
   * matches the selection is left as is.
   *
   * @param windows - Persisted harness → limit-until (epoch ms) map
   * @param activeName - Persisted active harness name, when known
   * @returns Warning lines for stale state the caller should log.
   */
  restore(windows: Record<string, number>, activeName?: string | null): string[] {
    const warnings: string[] = [];
    const nowMs = this.now();
    const savedLeftChain = Boolean(activeName) && !this.entries.some((e) => e.name === activeName);

    for (const [harness, untilMs] of Object.entries(windows)) {
      if (untilMs > nowMs) {
        this.limited.set(harness, untilMs);
      } else {
        // Stale window (already elapsed while the worker was down) — clear it.
        this.clearPersistedLimit?.(harness);
      }
    }

    if (savedLeftChain) {
      warnings.push(
        `Persisted active harness "${activeName}" is not in the current AGENT_HARNESS chain; falling back to the highest-priority available entry.`,
      );
    }

    const target = this.selectAvailable();
    if (target) {
      this.activeIndex = this.entries.indexOf(target);
    } else {
      // Everything limited: park on the primary; the queue starts paused and
      // the resume path reselects when the earliest window elapses.
      this.activeIndex = 0;
    }

    if (activeName && activeName !== this.activeName) {
      // Store the entry we actually landed on (the best available one, or the
      // parked primary when everything is limited). Otherwise a saved name
      // that left the chain repeats the stale warning on every restart, and a
      // saved fallback stays recorded as active while the worker runs on the
      // recovered primary.
      this.persistActive?.(this.activeName);
    }

    return warnings;
  }

  /** Whether the named harness has an open usage-limit window (not quota hold). */
  isRateLimited(harness: string): boolean {
    const until = this.limited.get(harness);
    return until !== undefined && until > this.now();
  }

  /** Whether the named harness is blocked by a limit window or quota reserve. */
  isLimited(harness: string): boolean {
    const nowMs = this.now();
    const until = this.limited.get(harness);
    if (until !== undefined && until > nowMs) return true;
    return this.quotaBlockedUntil(harness, nowMs) !== null;
  }

  /** Whether the named harness is in a startup-failure cooldown. */
  isUnavailable(harness: string): boolean {
    const until = this.unavailable.get(harness);
    if (until === undefined) return false;
    if (until <= this.now()) {
      this.unavailable.delete(harness);
      return false;
    }
    return true;
  }

  /** Whether every chain entry is currently unavailable. */
  allUnavailable(): boolean {
    return this.entries.every((entry) => this.isUnavailable(entry.name));
  }

  /**
   * Move off an unavailable/limited active entry when a higher-priority entry
   * has become usable again (e.g. a startup-failure cooldown elapsed).
   *
   * @returns The entry that should be used for the next spawn.
   */
  ensureAvailableActive(): HarnessChainEntry {
    const target = this.selectAvailable();
    if (target && target.name !== this.activeName) {
      this.activeIndex = this.entries.indexOf(target);
      this.persistActive?.(this.activeName);
    }
    return this.active;
  }

  /**
   * Record a usage limit for the active harness and fail over when possible.
   *
   * Extends an existing window (keeps the furthest reset), then switches to
   * the highest-priority entry that is not limited. When every entry is
   * limited the outcome is `exhausted` and the caller must pause its queue
   * until {@link earliestResetMs}.
   *
   * Concurrent runs make the reporting harness and the active one differ: a
   * child spawned on the primary can hit the same limit after another run
   * already failed over. The window is charged to the harness the child ran
   * on, so a stale report never closes the fallback that is now active.
   *
   * @param resetUntilMs - Epoch ms when the reporting harness's window ends
   *   (already resolved from the reset hint or a fallback cooldown).
   * @param harness - Harness the limited child ran on (defaults to active).
   * @returns What the failover decided.
   */
  reportUsageLimit(resetUntilMs: number, harness: string = this.activeName): FailoverOutcome {
    const from = this.entries.find((entry) => entry.name === harness) ?? this.active;
    const previous = this.active;
    this.setWindow(from.name, resetUntilMs);

    const target = this.selectAvailable();
    if (!target) {
      const untilMs = this.availableAtMs() ?? resetUntilMs;
      this.log(this.describeExhausted(untilMs));
      return { kind: "exhausted", untilMs };
    }

    const toIndex = this.entries.indexOf(target);
    this.activeIndex = toIndex;
    if (target.name !== previous.name) this.persistActive?.(this.activeName);

    if (target.name !== previous.name) {
      const fallbackPosition =
        toIndex === 0 ? "primary" : `fallback ${toIndex + 1}/${this.entries.length}`;
      this.log(
        `🔁 ${from.name} hit a usage limit (until ${new Date(resetUntilMs).toISOString()}) — ` +
          `failing over to ${target.name} (${fallbackPosition} in the AGENT_HARNESS chain).`,
      );
      return { kind: "switched", from: from.name, to: target.name, untilMs: resetUntilMs };
    }

    return { kind: "stayed", entry: target.name, untilMs: resetUntilMs };
  }

  /** Whether the named harness is skipped because the provider refused the network. */
  isNetworkBlocked(harness: string): boolean {
    return this.isUnavailable(harness) && this.networkBlocked.has(harness);
  }

  /** Epoch ms when a network-blocked harness is tried again, else null. */
  networkBlockedUntil(harness: string): number | null {
    return this.isNetworkBlocked(harness) ? (this.unavailable.get(harness) ?? null) : null;
  }

  /**
   * Mark the active harness as unable to start under the sandbox and switch to
   * the next usable entry.
   *
   * The cooldown is in-memory only: a harness that cannot start is a
   * configuration problem, not an account-global limit, so it must not be
   * persisted as a usage window. When every entry is unavailable the outcome
   * is `exhausted` and the caller defers the task.
   *
   * @param untilMs - Epoch ms when the process may retry this entry.
   * @param harness - Harness the child tried to start (defaults to active).
   * @param cause - `network` when the provider refused the host's network.
   * @returns What the failover decided.
   */
  reportHarnessUnavailable(
    untilMs: number,
    harness: string = this.activeName,
    cause: "start" | "network" = "start",
  ): FailoverOutcome {
    if (cause === "network") this.networkBlocked.add(harness);
    else this.networkBlocked.delete(harness);
    const from = this.entries.find((entry) => entry.name === harness);
    const previous = this.active;
    const existing = this.unavailable.get(harness) ?? 0;
    this.unavailable.set(harness, Math.max(existing, untilMs));
    // A repo's own chain can name a harness outside this one: cool it down
    // without moving this chain.
    if (!from) return { kind: "stayed", entry: previous.name, untilMs };

    const target = this.selectAvailable();
    if (!target) {
      const resumeAt = this.availableAtMs() ?? untilMs;
      this.log(this.describeExhausted(resumeAt));
      return { kind: "exhausted", untilMs: resumeAt };
    }

    const toIndex = this.entries.indexOf(target);
    this.activeIndex = toIndex;
    if (target.name !== previous.name) this.persistActive?.(this.activeName);
    if (target.name !== previous.name) {
      const fallbackPosition =
        toIndex === 0 ? "primary" : `fallback ${toIndex + 1}/${this.entries.length}`;
      const why =
        cause === "network"
          ? "was refused by the provider for this network"
          : "could not start under the sandbox";
      this.log(
        `🛠️  ${from.name} ${why} — trying ${target.name} ` +
          `(${fallbackPosition} in the AGENT_HARNESS chain).`,
      );
      return { kind: "switched", from: from.name, to: target.name, untilMs };
    }

    return { kind: "stayed", entry: target.name, untilMs };
  }

  /**
   * Clear an elapsed limit window and fail back when that unlocks a
   * higher-priority harness.
   *
   * Called by the host timer when a persisted window ends. If the primary
   * (priority) harness becomes available again while a fallback is active,
   * the active harness returns to it — that is the failback.
   *
   * @param harness - Harness whose window elapsed.
   * @returns The harness now active, if a switch happened; otherwise null.
   */
  windowElapsed(harness: string): string | null {
    const hadWindow = this.limited.delete(harness);
    if (hadWindow) {
      this.clearPersistedLimit?.(harness);
    }

    const target = this.selectAvailable();
    if (!target || target.name === this.activeName) {
      return null;
    }

    const previous = this.active;
    this.activeIndex = this.entries.indexOf(target);
    this.persistActive?.(this.activeName);
    this.log(
      target.name === this.entries[0]!.name
        ? `⏪ ${harness} usage-limit window elapsed — failing back to primary harness ${target.name} (from ${previous.name}).`
        : `🔁 ${harness} usage-limit window elapsed — resuming on ${target.name} (from ${previous.name}).`,
    );
    return target.name;
  }

  /**
   * Epoch ms when the earliest open window of a chain entry ends (null when
   * none open): when the chain can run again, so the exhausted pause reports
   * it. Windows {@link recordWindow} keeps for harnesses outside the chain are
   * ignored; they say nothing about when the chain resumes.
   *
   * Always in the future when non-null; expired-but-uncleaned windows are
   * ignored.
   */
  earliestResetMs(): number | null {
    const nowMs = this.now();
    const open = this.entries
      .map((entry) => this.blockedUntil(entry.name, nowMs))
      .filter((until): until is number => until !== null);
    return open.length > 0 ? Math.min(...open) : null;
  }

  /**
   * Epoch ms when the earliest open window of any harness ends, including
   * harnesses outside the chain (null when none open). The host arms its
   * expiry timer here so out-of-chain windows are cleared when they end.
   */
  earliestWindowEndMs(): number | null {
    const nowMs = this.now();
    const open = [...this.limited.values()].filter((until) => until > nowMs);
    return open.length > 0 ? Math.min(...open) : null;
  }

  /** Epoch ms when the earliest quota-reserve hold ends (null when none). */
  earliestQuotaEndMs(): number | null {
    const nowMs = this.now();
    const open = [...this.quotaSnapshots.keys()]
      .map((harness) => this.quotaBlockedUntil(harness, nowMs))
      .filter((until): until is number => until !== null);
    return open.length > 0 ? Math.min(...open) : null;
  }

  /** Whether every chain entry currently has an open limit window. */
  allLimited(): boolean {
    return this.entries.every((e) => this.isLimited(e.name));
  }

  /**
   * Whether no chain entry can start a run right now: each one is either
   * usage-limited or in a startup-failure cooldown (any mix of the two).
   * Callers that must not spawn a child gate on this rather than on
   * {@link allLimited} or {@link allUnavailable}, which only cover a chain
   * blocked entirely by one kind of window.
   */
  noneAvailable(): boolean {
    return this.selectAvailable() === null;
  }

  /**
   * Epoch ms when the first chain entry becomes usable again, or null when
   * one is usable now. An entry that is both usage-limited and cooling down
   * becomes usable when the later of its two windows ends.
   */
  availableAtMs(): number | null {
    return this.usableAtMs(this.entries.map((entry) => entry.name));
  }

  /**
   * First of `names` that is neither limited nor unavailable. The names need
   * not be in this chain: windows and cooldowns are keyed by harness name.
   */
  selectFrom(names: readonly string[]): string | undefined {
    return names.find((name) => !this.isLimited(name) && !this.isUnavailable(name));
  }

  /** {@link availableAtMs} for any list of harness names. */
  usableAtMs(names: readonly string[]): number | null {
    if (this.selectFrom(names) !== undefined) return null;
    const nowMs = this.now();
    const usableAt = names.map((name) => {
      const limit = this.limited.get(name) ?? 0;
      const quota = this.quotaBlockedUntil(name, nowMs) ?? 0;
      const cooldown = this.unavailable.get(name) ?? 0;
      return Math.max(limit, quota, cooldown, nowMs);
    });
    return Math.min(...usableAt);
  }

  /**
   * Epoch ms when each chain entry's startup-failure cooldown ends, for
   * entries still cooling down. In-memory only, like the cooldowns.
   */
  startCooldowns(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const entry of this.entries) {
      if (this.isUnavailable(entry.name)) result[entry.name] = this.unavailable.get(entry.name)!;
    }
    return result;
  }

  /** Epoch ms when the earliest open startup-failure cooldown ends (null when none). */
  earliestCooldownEndMs(): number | null {
    const nowMs = this.now();
    const open = [...this.unavailable.values()].filter((until) => until > nowMs);
    return open.length > 0 ? Math.min(...open) : null;
  }

  /** Log line for a chain with no usable entry, worded for what blocks it. */
  private describeExhausted(untilMs: number): string {
    const at = new Date(untilMs).toISOString();
    if (this.entries.every((entry) => this.isNetworkBlocked(entry.name))) {
      return (
        `⛔ The AI provider refused this network for every harness in the chain ` +
        `(${this.describeChain()}); check your VPN, proxy or region. Deferring tasks until ${at}.`
      );
    }
    if (this.allLimited()) {
      return (
        `⛔ All harnesses in the chain are usage-limited (${this.describeChain()}); ` +
        `resuming when the earliest window ends at ${at}.`
      );
    }
    if (this.allUnavailable()) {
      return (
        `⛔ Every harness in the chain failed to start (${this.describeChain()}); ` +
        `deferring tasks until ${at}.`
      );
    }
    return (
      `⛔ No harness in the chain is usable (${this.describeChain()}): each is usage-limited ` +
      `or cooling down after failing to start; deferring tasks until ${at}.`
    );
  }

  /** Highest-priority entry that is neither limited nor unavailable. */
  private selectAvailable(): HarnessChainEntry | null {
    return this.entries.find((e) => !this.isLimited(e.name) && !this.isUnavailable(e.name)) ?? null;
  }

  /**
   * Record a usage-limit window for `harness` without failing over or
   * changing the active entry. For runs pinned to a harness outside the
   * failover decision (an automation's `harness`), so other jobs and later
   * pinned runs can see the limit.
   *
   * The window is persisted like {@link reportUsageLimit}'s, also for a
   * harness outside the chain, so a restart still sees it.
   *
   * @param harness - Harness the limited child ran on.
   * @param untilMs - Epoch ms when its window ends.
   * @returns The window now stored for `harness` (the furthest reset).
   */
  recordWindow(harness: string, untilMs: number): number {
    this.setWindow(harness, untilMs);
    return this.limited.get(harness) as number;
  }

  /** Set a window that replaces any open one, so an operator can also shorten it. */
  replaceWindow(harness: string, untilMs: number): void {
    this.limited.delete(harness);
    this.setWindow(harness, untilMs);
  }

  /** Store a window, keeping the furthest reset when one is already open. */
  private setWindow(harness: string, untilMs: number): void {
    const existing = this.limited.get(harness) ?? 0;
    const until = Math.max(existing, untilMs);
    this.limited.set(harness, until);
    this.persistLimit?.(harness, until);
  }
}
