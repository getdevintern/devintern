import { randomUUID } from "crypto";

import type { Acquirer } from "../../worker";
import type { AutomationConfig } from "./config";
import type { AgentSelection } from "../agent/selection";
import { nextScheduleOccurrence } from "./config";
import { AdmissionHold } from "./admission-hold";
import type { AutomationAcquirerOptions } from "./acquirer-options";
import { AutomationStateStore } from "./state";
import type { AutomationDeferral, AutomationScheduleState } from "./state";
import { JobNotStartedError } from "../worker/supervisor";
import { RepoHeldError } from "../worker/repo-access";
import { defaultSpawnRun, resolveAutomationRunArgs, spawnManualAutomationRun } from "./spawn-run";
import type { AutomationRunContext } from "./spawn-run";
import { trialRunEnv } from "./trial";
import type { TrialRequest, TrialResolution } from "./trial";
import type { SpawnedAutomationRun } from "./automation-process";
import {
  automationDeferralMessage,
  defaultHarnessBlockedUntil,
  usageLimitNextDue,
} from "./usage-limit-catch-up";
import { isStartRetry, queueStartRetry, recordStartFailureRun } from "./start-failure";
import { pickAgentSelection } from "../agent/selection";
import { resolveWorkspaceDir } from "../workspace/paths";
import { automationPromptView, loadAutomationPrompt } from "./prompt";
import type { RunOrigin } from "../state/run-recorder";
import { runCompletionMessage } from "../worker/run-outcome-protocol";
import { harnessBlockedReason } from "../worker/harness-block";

export type { AutomationAcquirerOptions };

export { spawnAutomationProcess } from "./automation-process";
export {
  AUTOMATION_ID_ENV,
  AUTOMATION_ORIGIN_ENV,
  automationRunEnv,
  MANUAL_ORIGIN_ENV_VALUE,
  resolveAutomationRunArgs,
} from "./spawn-run";
export type { AutomationRunContext } from "./spawn-run";
export type { SpawnedAutomationRun } from "./automation-process";
export {
  automationDeferralMessage,
  catchUpJitterMs,
  defaultHarnessBlockedUntil,
} from "./usage-limit-catch-up";

const LEASE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Result of a dashboard "Run now" trigger for one automation. */
export type ManualTriggerOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Scheduled job types the dashboard lists side by side: prompt automations,
 * story-point estimation sweeps, and the scheduled conflict-resolution window.
 */
export type ScheduledJobKind = "automation" | "estimation" | "conflict_resolution" | "auto_merge";

/** Which recorded runs belong to one scheduled job (see `RunFilter`). */
export interface ScheduledJobRunFilter {
  automationId?: string;
  origin?: RunOrigin;
}

/** What started a run: its schedule, "Run now", or a trial (publishes nothing). */
export type AutomationTrigger = "scheduled" | "manual" | "trial";

/**
 * What an occurrence is doing before its run record exists. The task
 * subprocess creates the run row, so without this a run that is waiting for a
 * free slot (the repo's base checkout or a worker slot) or still starting up
 * is invisible on the dashboard.
 */
export interface AutomationActivity {
  /** `waiting`: holding the lease, not yet admitted. `running`: subprocess spawned. */
  state: "waiting" | "running";
  /** When the occurrence entered this state (epoch ms). */
  since: number;
  /** What started the occurrence. */
  trigger: AutomationTrigger;
  /** Who started a manual occurrence or trial (`dashboard:<login>`), when known. */
  actor?: string;
  /** Why a waiting occurrence has not started yet. */
  reason?: string;
}

/** One configured schedule as exposed to the dashboard, with its agent override. */
export interface AutomationScheduleStatus extends AgentSelection {
  id: string;
  /** In-flight occurrence held by this worker; absent when idle. */
  activity?: AutomationActivity;
  /** Job type; absent means a prompt automation. */
  kind?: ScheduledJobKind;
  /** Display name when it differs from `id` (namespaced estimation / conflict ids). */
  title?: string;
  enabled: boolean;
  cron?: string;
  interval?: string;
  repo?: string;
  /** Prompt text; for a `prompt_file` entry, the file's current contents. */
  prompt: string;
  /** `prompt_file` as configured, when the prompt lives in a file. */
  promptFile?: string;
  /** Why the `prompt_file` could not be read; `prompt` is empty then. */
  promptError?: string;
  /** Whether occurrences open a pull request (opt-in; default off). */
  openPr?: boolean;
  /** Durable next occurrence (epoch ms); absent before first registration. */
  nextDueAt?: number;
  /**
   * Usage-limit deferral not yet followed by a started run, while its reset
   * time is still ahead: the reset time and the harness, when known.
   */
  deferral?: { until: number; harness?: string };
  /** Estimation sweeps: tracker query selecting the tickets to estimate. */
  query?: string;
  /** Estimation sweeps: `[[teams]]` name whose tracker the sweep uses. */
  team?: string;
  /** Recorded runs attributed to this job; defaults to `{ automationId: id }`. */
  runFilter?: ScheduledJobRunFilter;
}

/**
 * What the dashboard needs to list and trigger automations. The workspace
 * worker supplies it from its in-process {@linkcode AutomationAcquirer}; a
 * standalone dashboard falls back to the project-config spawn path
 * (`lib/automation-manual.ts`).
 */
export interface DashboardAutomationActions {
  list(): AutomationScheduleStatus[];
  trigger(automationId: string, options?: ManualTriggerOptions): Promise<ManualTriggerOutcome>;
  /** Start one trial of an automation or bundled pack: a run that publishes nothing. */
  tryOut?(request: TrialRequest, options?: ManualTriggerOptions): Promise<ManualTriggerOutcome>;
}

/** Audit context for a manual ("Run now") trigger. */
export interface ManualTriggerOptions {
  /** Who asked for the run (`dashboard:<login>`); shown on the queued item. */
  actor?: string;
}

/** An entry that can start now and its runnable copy, or why it cannot. */
type OnDemandTarget =
  | { ok: true; automation: AutomationConfig; runnable: AutomationConfig }
  | { ok: false; reason: string };

/** Which run this is and what started it. */
interface TrackedRun {
  automation: AutomationConfig;
  /** Key in the acquirer's run maps. */
  key: string;
  stateId: string;
  trigger: AutomationTrigger;
  actor?: string;
}

/** A run someone asked for, once its checks passed and its lease is held. */
interface OnDemandRun extends TrackedRun {
  runnable: AutomationConfig;
  trigger: "manual" | "trial";
  /** Renew the lease; false once it was lost. */
  renew(): boolean;
}

interface ActiveAutomationRun {
  run: SpawnedAutomationRun;
  lifecycle: Promise<void>;
  startedAt: number;
  trigger: AutomationTrigger;
  actor?: string;
}

/** Calculate the first future occurrence after `afterMs` (cron uses host timezone). */
export function nextAutomationDue(automation: AutomationConfig, afterMs: number): number {
  if (!automation.intervalMs && !automation.cron) {
    throw new Error(`Automation "${automation.id}" has no schedule`);
  }
  return nextScheduleOccurrence(automation, afterMs);
}

/** One-timer scheduler with durable UTC cursors and per-automation leases. */
export class AutomationAcquirer implements Acquirer {
  readonly name: string;
  private options: AutomationAcquirerOptions;
  private store: AutomationStateStore;
  private owner = `${process.pid}:${randomUUID()}`;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = new Map<string, ActiveAutomationRun>();
  /** Occurrences holding the lease while `resolveContext` waits for a slot. */
  private waiting = new Map<
    string,
    { since: number; trigger: AutomationTrigger; actor?: string }
  >();
  private tickPromise: Promise<void> | null = null;
  private stopped = true;
  private paused = false;
  private hold: AdmissionHold;

  constructor(options: AutomationAcquirerOptions) {
    this.options = options;
    this.hold = new AdmissionHold(() => options.admissionsBlocked?.() ?? false);
    this.name = options.name ?? "scheduled-automations";
    this.store = new AutomationStateStore(options.dbPath);
  }

  async start(): Promise<void> {
    this.stopped = false;
    const now = this.now();
    for (const automation of this.options.automations.filter((item) => item.enabled)) {
      this.store.register(
        automation,
        nextAutomationDue(automation, now),
        this.stateId(automation),
        now,
      );
    }
    console.log(
      `⏰ Scheduling ${this.options.automations.filter((item) => item.enabled).length} enabled ${this.jobKind()}(s)`,
    );
    await this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) (this.options.clearTimer ?? clearTimeout)(this.timer);
    this.timer = null;
    await this.tickPromise;
    for (const active of this.active.values()) active.run.terminate();
    await Promise.allSettled([...this.active.values()].map((active) => active.lifecycle));
    this.store.close();
  }

  /** Suspend new scheduled and manual runs while active runs keep their leases. */
  pause(): void {
    this.paused = true;
  }

  /** Resume acquisition after automation access has been restored. */
  async resume(): Promise<void> {
    this.paused = false;
    await this.tick();
  }

  /** Public for deterministic tests; production calls it through one setTimeout. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.tickPromise) return this.tickPromise;
    const tickPromise = this.runTick();
    this.tickPromise = tickPromise;
    try {
      await tickPromise;
    } finally {
      if (this.tickPromise === tickPromise) this.tickPromise = null;
    }
  }

  /**
   * Replace the automation set at runtime (live workspace.toml reload).
   *
   * Reconciles durable schedule state without interrupting active work:
   *
   * - Newly added or rescheduled entries register (a changed schedule resets
   *   the cursor; an unchanged one retains the prior interval anchor).
   * - Entries removed from the config retire: removed-but-active runs finish
   *   their current occurrence naturally, then their schedule state is
   *   dropped. Fully removed inactive entries are unregistered immediately.
   * - Entries merely disabled keep their schedule rows so re-enabling later
   *   keeps the anchor, matching restart semantics.
   */
  applyAutomations(next: AutomationConfig[]): void {
    const previous = this.options.automations;
    this.options.automations = next;

    const now = this.now();
    for (const automation of next.filter((item) => item.enabled)) {
      try {
        this.store.register(
          automation,
          nextAutomationDue(automation, now),
          this.stateId(automation),
          now,
        );
      } catch (error) {
        console.error(
          `❌ [${this.jobKind()}:${automation.id}] invalid schedule after reload: ` +
            `${(error as Error).message}`,
        );
      }
    }

    for (const retired of previous.filter((item) => !next.some((n) => n.id === item.id))) {
      const active = this.active.get(retired.id);
      if (active) {
        // Let the in-flight occurrence run to completion; drop its state only
        // after it ends and only if the id was not re-added in the meantime.
        void active.lifecycle
          .catch(() => undefined)
          .then(() => {
            if (!this.options.automations.some((item) => item.id === retired.id)) {
              this.store.unregister(this.stateId(retired));
            }
          });
      } else {
        this.store.unregister(this.stateId(retired));
      }
    }

    this.scheduleNext();
  }

  private async runTick(): Promise<void> {
    const leaseMs = this.options.leaseMs ?? LEASE_MS;
    const kind = this.jobKind();
    for (const automation of this.options.automations.filter((item) => item.enabled)) {
      const stateId = this.stateId(automation);
      // Awaited only for a live run: an idle entry claims without yielding first.
      if (this.active.has(automation.id)) await this.heartbeatActive(automation, stateId);
      this.renewWaitingTrial(automation.id, stateId);
      const state = this.store.get(stateId);
      if (!state) continue;
      // After the heartbeat, so a run already in flight keeps its lease.
      if (this.options.isHeld?.(automation)) continue;
      if (this.paused || state.nextDueAt > this.now()) continue;
      // Before the usage-limit gate, which advances the cursor. An occurrence
      // overlapping a live run is still coalesced below.
      if (this.hold.blocked() && !this.hasLiveLease(state)) {
        this.hold.report(`${kind}:${automation.id}`);
        continue;
      }

      const blockedUntil = this.harnessBlockedUntil(automation);
      if (blockedUntil !== null) {
        const skipNow = this.now();
        // Missed occurrences collapse: each skip replaces the cursor, so at
        // most one catch-up run follows the reset.
        const next = usageLimitNextDue(
          automation,
          stateId,
          nextAutomationDue(automation, skipNow),
          blockedUntil,
          skipNow,
        );
        const deferral = { untilMs: blockedUntil, harness: automation.harness };
        if (this.store.skipDue(stateId, skipNow, next.nextDueAt, deferral, next.catchUp)) {
          console.warn(
            next.catchUp
              ? `⏳ [${kind}:${automation.id}] occurrence deferred: ` +
                  `${harnessBlockedReason(blockedUntil)}; catching up at ` +
                  new Date(next.nextDueAt).toISOString()
              : `⏭️  [${kind}:${automation.id}] occurrence skipped: ` +
                  `${harnessBlockedReason(blockedUntil)}; next occurrence ` +
                  new Date(next.nextDueAt).toISOString(),
          );
        }
        continue;
      }

      if (this.hasLiveLease(state)) {
        const skipNow = this.now();
        const nextDue = nextAutomationDue(automation, skipNow);
        if (this.store.skipOverlap(stateId, skipNow, nextDue)) {
          console.warn(`⏭️  [${kind}:${automation.id}] occurrence skipped: previous run is active`);
        }
        continue;
      }
      const claimNow = this.now();
      const nextDue = nextAutomationDue(automation, claimNow);
      const unclaimed = this.store.get(stateId);
      if (!unclaimed) continue;
      if (!this.store.claim(stateId, this.owner, claimNow, nextDue, leaseMs)) continue;

      let context: AutomationRunContext | null = null;
      try {
        let ownsClaim = true;
        const heartbeatMs = Math.min(this.options.heartbeatMs ?? HEARTBEAT_MS, leaseMs / 2);
        const setHeartbeatInterval = this.options.setInterval ?? setInterval;
        const clearHeartbeatInterval = this.options.clearInterval ?? clearInterval;
        const preparationHeartbeat = setHeartbeatInterval(
          () => {
            if (!this.store.heartbeat(stateId, this.owner, this.now(), leaseMs)) {
              ownsClaim = false;
            }
          },
          Math.max(1, heartbeatMs),
        );
        (preparationHeartbeat as { unref?: () => void }).unref?.();
        this.waiting.set(automation.id, { since: this.now(), trigger: "scheduled" });
        try {
          context = await this.options.resolveContext(automation, "scheduled");
        } finally {
          clearHeartbeatInterval(preparationHeartbeat);
          this.waiting.delete(automation.id);
        }
        if (!context) {
          console.warn(
            `⏭️  [${kind}:${automation.id}] occurrence skipped: ${this.busySkipReason()}`,
          );
          this.store.release(stateId, this.owner);
          continue;
        }
        if (this.stopped || this.paused) {
          if (this.stopped) this.store.unclaimOrRelease(this.owner, unclaimed);
          else this.store.release(stateId, this.owner);
          await context.release();
          continue;
        }
        ownsClaim &&= this.store.heartbeat(stateId, this.owner, this.now(), leaseMs);
        if (!ownsClaim) {
          console.warn(`⏭️  [${kind}:${automation.id}] occurrence skipped: lease was lost`);
          await context.release();
          continue;
        }
        console.log(`\n⏰ [${kind}:${automation.id}] starting scheduled run`);
        const runnable = this.withPromptText(automation);
        const run = this.options.spawnRun
          ? this.options.spawnRun(runnable, context)
          : defaultSpawnRun(
              runnable,
              context,
              this.resolveAutomationArgs(automation),
              "scheduled",
              this.options.terminationGraceMs,
            );
        this.trackActiveRun(
          { automation, key: automation.id, stateId, trigger: "scheduled" },
          context,
          run,
        );
      } catch (error) {
        await this.settleStartFailure(automation, unclaimed, context, error);
      }
    }
    this.scheduleNext();
  }

  /** Renew the lease of an in-flight run; terminate the run when the lease was lost. */
  private async heartbeatActive(automation: AutomationConfig, stateId: string): Promise<void> {
    const active = this.active.get(automation.id);
    if (!active || !this.store.get(stateId)) return;
    if (this.store.heartbeat(stateId, this.owner, this.now(), this.options.leaseMs ?? LEASE_MS)) {
      return;
    }
    if (active.trigger === "trial" && this.holdTrialLease(stateId)) return;
    console.warn(`⏭️  [${this.jobKind()}:${automation.id}] terminating: lease was lost`);
    active.run.terminate();
    await active.lifecycle;
  }

  /**
   * Hold a trial's lease on the schedule row, if there is one. A disabled
   * automation has none until someone enables it, which can happen mid-trial.
   */
  private holdTrialLease(stateId: string): boolean {
    const leaseMs = this.options.leaseMs ?? LEASE_MS;
    return this.store.acquireTrial(stateId, this.owner, this.now(), leaseMs);
  }

  /** An automation enabled while its trial waits for a slot: hold the new row's lease too. */
  private renewWaitingTrial(automationId: string, stateId: string): void {
    if (this.waiting.get(automationId)?.trigger === "trial") this.holdTrialLease(stateId);
  }

  private hasLiveLease(state: AutomationScheduleState): boolean {
    return Boolean(state.leaseOwner) && (state.leaseExpiresAt ?? 0) > this.now();
  }

  /** Give back a claimed occurrence whose run could not be started. */
  private async settleStartFailure(
    automation: AutomationConfig,
    unclaimed: AutomationScheduleState,
    context: AutomationRunContext | null,
    error: unknown,
  ): Promise<void> {
    const label = `${this.jobKind()}:${automation.id}`;
    if (context === null && error instanceof JobNotStartedError) {
      // The hold (or drain) began after the claim: nothing ran.
      if (this.store.unclaimOrRelease(this.owner, unclaimed)) this.hold.report(label);
      return;
    }
    // The claim consumed the occurrence: record it and queue one catch-up.
    const retryAt = this.stopped
      ? null
      : queueStartRetry(this.store, this.owner, unclaimed, this.now());
    if (retryAt === null) this.store.release(unclaimed.automationId, this.owner);
    try {
      await context?.release();
    } finally {
      const origin = this.options.runOrigin ?? "scheduled";
      recordStartFailureRun(
        this.options.dbPath,
        automation,
        origin,
        error,
        isStartRetry(unclaimed),
      );
      const outcome =
        retryAt === null
          ? "not retried until the next scheduled occurrence"
          : `retrying at ${new Date(retryAt).toISOString()}`;
      console.error(`❌ [${label}] ${(error as Error).message}; ${outcome}`);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Track a spawned run until it settles: heartbeat-driven ticks observe it,
   * `stop()` terminates it, and its cleanup releases the schedule lease plus
   * the run context (repo lock, coordinator slot) exactly once.
   */
  private trackActiveRun(
    { automation, key, stateId, trigger, actor }: TrackedRun,
    context: AutomationRunContext,
    run: SpawnedAutomationRun,
  ): void {
    const kind = this.jobKind();
    const active: ActiveAutomationRun = {
      run,
      lifecycle: Promise.resolve(),
      startedAt: this.now(),
      trigger,
      ...(actor ? { actor } : {}),
    };
    active.lifecycle = run.completion
      .then((ok) => {
        const deferral = ok ? undefined : run.deferral?.();
        if (deferral) {
          if (trigger === "trial") {
            const until = new Date(deferral.untilMs).toISOString();
            console.warn(`⏳ [${kind}:${automation.id}] trial stopped: no agent until ${until}`);
          } else this.settleDeferral(automation, stateId, deferral, trigger);
          return;
        }
        console.log(
          runCompletionMessage(
            `${kind}:${automation.id}`,
            ok,
            ok ? run.outcome?.() : undefined,
            { scheduled: "", manual: "manual run ", trial: "trial " }[trigger],
          ),
        );
      })
      .catch((error) => console.error(`❌ [${kind}:${automation.id}] ${(error as Error).message}`))
      .finally(async () => {
        try {
          this.store.release(stateId, this.owner);
          await context.release();
        } finally {
          if (this.active.get(key) === active) this.active.delete(key);
          this.scheduleNext();
        }
      });
    this.active.set(key, active);
    if (trigger !== "trial") this.store.markStarted(stateId, active.startedAt);
  }

  /**
   * Record a run that ended deferred on a usage limit. A scheduled run moves
   * the cursor up to one catch-up run after the reset (unless the job opted
   * out); a manual run is never re-queued.
   */
  private settleDeferral(
    automation: AutomationConfig,
    stateId: string,
    deferral: AutomationDeferral,
    trigger: "scheduled" | "manual",
  ): void {
    const label = `${this.jobKind()}:${automation.id}`;
    const subject = trigger === "manual" ? "manual run " : "";
    const current = this.store.get(stateId)?.nextDueAt;
    let next: { nextDueAt?: number; catchUp: boolean } = { nextDueAt: current, catchUp: false };
    if (trigger === "scheduled" && current !== undefined) {
      next = usageLimitNextDue(automation, stateId, current, deferral.untilMs, this.now());
    }
    const nextDueAt = this.store.recordDeferral(
      stateId,
      deferral,
      next.catchUp ? next.nextDueAt : undefined,
    );
    console.warn(
      automationDeferralMessage(
        label,
        deferral,
        { catchUp: next.catchUp, nextDueAt: nextDueAt ?? undefined },
        subject,
      ),
    );
  }

  /**
   * Why "Run now" cannot start this automation, or the entry and its runnable
   * copy (prompt file read now) when it can.
   */
  private manualRunTarget(automationId: string): OnDemandTarget {
    const automation = this.options.automations.find((item) => item.id === automationId);
    if (!automation) {
      return { ok: false, reason: `automation "${automationId}" is not configured` };
    }
    if (!automation.enabled) {
      return {
        ok: false,
        reason: `automation "${automationId}" is disabled; enable it in the config first`,
      };
    }
    return this.onDemandTarget(automation, automationId);
  }

  /** The checks "Run now" and trials share before they take a lease. */
  private onDemandTarget(automation: AutomationConfig, key: string): OnDemandTarget {
    if (this.stopped) {
      return { ok: false, reason: "the worker is shutting down; try again after it restarts" };
    }
    if (this.paused) {
      return { ok: false, reason: "automation access is paused; try again after it is restored" };
    }
    if (this.active.has(key) || this.waiting.has(key)) {
      return { ok: false, reason: `automation "${automation.id}" is already running` };
    }
    const blockedUntil = this.harnessBlockedUntil(automation);
    if (blockedUntil !== null) {
      return { ok: false, reason: harnessBlockedReason(blockedUntil) };
    }
    try {
      return { ok: true, automation, runnable: this.withPromptText(automation) };
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  /**
   * Dashboard "Run now": execute one automation occurrence immediately through
   * the same pipeline a scheduled run uses (context resolution, task-file
   * materialization, CLI subprocess), attributed with the `manual` origin so
   * run history distinguishes it from scheduled runs.
   *
   * The manual run holds the automation's overlap lease while active, so a
   * scheduled occurrence coming due mid-run is coalesced (skipped) instead of
   * running concurrently, and a second manual trigger is rejected while one
   * is in flight.
   */
  async triggerManual(
    automationId: string,
    options: ManualTriggerOptions = {},
  ): Promise<ManualTriggerOutcome> {
    const target = this.manualRunTarget(automationId);
    if (!target.ok) return target;
    const { automation, runnable } = target;

    const stateId = this.stateId(automation);
    const state = this.store.get(stateId);
    if (!state) {
      return {
        ok: false,
        reason: `automation "${automationId}" is not registered yet; wait for the config reload and try again`,
      };
    }
    const leaseMs = this.options.leaseMs ?? LEASE_MS;
    const now = this.now();
    if (state.leaseOwner && (state.leaseExpiresAt ?? 0) > now) {
      return { ok: false, reason: `automation "${automationId}" is already running` };
    }
    const acquireNow = this.now();
    if (
      !this.store.acquireManual(
        stateId,
        this.owner,
        acquireNow,
        leaseMs,
        nextAutomationDue(automation, acquireNow),
      )
    ) {
      return {
        ok: false,
        reason: `could not acquire the run slot for "${automationId}"; try again`,
      };
    }

    return this.startOnDemand({
      automation,
      runnable,
      key: automation.id,
      stateId,
      trigger: "manual",
      renew: () => this.store.heartbeat(stateId, this.owner, this.now(), leaseMs),
      ...(options.actor ? { actor: options.actor } : {}),
    });
  }

  /**
   * Run an automation or bundled pack once without publishing anything
   * (`trial-env.ts`). Admission is "Run now"'s, except that a disabled or
   * uninstalled one can be tried. Like any run it holds the overlap lease, but
   * the schedule's cursor, deferral and last start stay as they are.
   */
  async triggerTrial(
    request: TrialRequest,
    options: ManualTriggerOptions = {},
  ): Promise<ManualTriggerOutcome> {
    const { automations } = this.options;
    const configured = automations.find((item) => item.id === request.id);
    const resolved: TrialResolution = this.options.resolveTrial
      ? this.options.resolveTrial(request, automations)
      : configured
        ? { ok: true, automation: configured, key: configured.id }
        : { ok: false, reason: `automation "${request.id}" is not configured` };
    if (!resolved.ok) return resolved;
    const { key } = resolved;
    const target = this.onDemandTarget(resolved.automation, key);
    if (!target.ok) return target;

    // Without a schedule row nothing can come due, so the run maps suffice.
    const stateId = key === target.automation.id ? this.stateId(target.automation) : key;
    const renew = () => this.store.get(stateId) === null || this.holdTrialLease(stateId);
    const state = this.store.get(stateId);
    if (state && (this.hasLiveLease(state) || !renew())) {
      return { ok: false, reason: `automation "${request.id}" is already running` };
    }
    return this.startOnDemand({
      ...target,
      key,
      stateId,
      trigger: "trial",
      renew,
      ...(options.actor ? { actor: options.actor } : {}),
    });
  }

  /** Wait for a free slot, then start and track a run whose lease is held. */
  private async startOnDemand(run: OnDemandRun): Promise<ManualTriggerOutcome> {
    const { automation, runnable, key, stateId, trigger, actor } = run;
    let context: AutomationRunContext | null = null;
    const leaseMs = this.options.leaseMs ?? LEASE_MS;
    const heartbeatMs = Math.min(this.options.heartbeatMs ?? HEARTBEAT_MS, leaseMs / 2);
    const setHeartbeatInterval = this.options.setInterval ?? setInterval;
    const clearHeartbeatInterval = this.options.clearInterval ?? clearInterval;
    const preparationHeartbeat = setHeartbeatInterval(
      () => {
        run.renew();
      },
      Math.max(1, heartbeatMs),
    );
    (preparationHeartbeat as { unref?: () => void }).unref?.();
    this.waiting.set(key, {
      since: this.now(),
      trigger,
      ...(actor ? { actor } : {}),
    });
    try {
      context = await this.options.resolveContext(automation, trigger);
    } catch (error) {
      return {
        ok: false,
        reason:
          error instanceof JobNotStartedError && !(error instanceof RepoHeldError)
            ? "the worker is waiting to restart or shutting down; try again after it restarts"
            : (error as Error).message,
      };
    } finally {
      clearHeartbeatInterval(preparationHeartbeat);
      this.waiting.delete(key);
      if (context === null) {
        // Declined (busy repo) or rejected — give the lease back so the
        // scheduler can proceed with the next occurrence.
        this.store.release(stateId, this.owner);
      }
    }
    if (!context) {
      return {
        ok: false,
        reason:
          this.options.jobKind === undefined
            ? `the repository for "${automation.id}" is busy with another run; try again shortly`
            : `the worker is busy with another run; try again shortly`,
      };
    }
    if (this.stopped || this.paused) {
      this.store.release(stateId, this.owner);
      await context.release();
      return {
        ok: false,
        reason: this.stopped
          ? "the worker is shutting down; try again after it restarts"
          : "automation access is paused; try again after it is restored",
      };
    }
    if (!run.renew()) {
      await context.release();
      return { ok: false, reason: `the run slot for "${automation.id}" was lost; try again` };
    }

    console.log(
      `\n⏰ [${this.jobKind()}:${automation.id}] starting ${trigger === "trial" ? "trial" : "manual run"} (${actor ?? "dashboard"})`,
    );
    let spawned: SpawnedAutomationRun;
    try {
      const override =
        trigger === "trial" ? this.options.spawnTrialRun : this.options.spawnManualRun;
      spawned = override
        ? override(runnable, context)
        : spawnManualAutomationRun(
            runnable,
            trigger === "trial" ? { ...context, env: trialRunEnv(context.env, runnable) } : context,
            this.resolveAutomationArgs(automation),
            this.options.terminationGraceMs,
          );
    } catch (error) {
      this.store.release(stateId, this.owner);
      try {
        await context.release();
      } catch (releaseError) {
        console.error(
          `❌ [${this.jobKind()}:${automation.id}] cleanup failed: ${(releaseError as Error).message}`,
        );
      }
      throw error;
    }
    this.trackActiveRun(run, context, spawned);
    return { ok: true };
  }

  /** Dashboard catalog: every configured schedule with its durable next-due state. */
  listSchedules(): AutomationScheduleStatus[] {
    const now = this.now();
    return this.options.automations.map((automation) => {
      const state = this.store.get(this.stateId(automation));
      const activity = this.activityOf(automation);
      return {
        id: automation.id,
        ...(activity ? { activity } : {}),
        enabled: automation.enabled,
        cron: automation.cron,
        interval: automation.interval,
        repo: automation.repo,
        ...automationPromptView(automation, this.workspaceDir()),
        openPr: automation.openPr === true,
        ...pickAgentSelection(automation),
        nextDueAt: state?.nextDueAt,
        // A deferral is only news until its limit resets: past that the row
        // keeps it (only a started run clears it), but it is no longer true.
        ...(state?.deferredUntil !== undefined && state.deferredUntil > now
          ? {
              deferral: {
                until: state.deferredUntil,
                ...(state.deferredHarness ? { harness: state.deferredHarness } : {}),
              },
            }
          : {}),
      };
    });
  }

  private workspaceDir(): string {
    return this.options.workspaceDir ?? resolveWorkspaceDir();
  }

  /**
   * The entry with its prompt text inline. A `prompt_file` is read now, so an
   * edit applies to the next occurrence without a reload.
   *
   * @throws When the prompt file is missing, unreadable, or empty
   */
  private withPromptText(automation: AutomationConfig): AutomationConfig {
    if (automation.promptFile === undefined) return automation;
    const loaded = loadAutomationPrompt(automation, this.workspaceDir());
    if (!loaded.ok) throw new Error(`cannot start: ${loaded.problem}`);
    const { promptFile: _promptFile, ...inline } = automation;
    return { ...inline, prompt: loaded.text };
  }

  /** Per-run CLI args: per-automation policy first, then the shared defaults. */
  private resolveAutomationArgs(automation: AutomationConfig): string[] {
    return resolveAutomationRunArgs(automation, this.options);
  }

  private harnessBlockedUntil(automation: AutomationConfig): number | null {
    return (this.options.harnessBlockedUntil ?? defaultHarnessBlockedUntil)(automation);
  }

  private jobKind(): string {
    return this.options.jobKind ?? "automation";
  }

  /** In-flight occurrence of one automation, for the dashboard. */
  private activityOf(automation: AutomationConfig): AutomationActivity | undefined {
    const active = this.active.get(automation.id);
    if (active) {
      return {
        state: "running",
        since: active.startedAt,
        trigger: active.trigger,
        ...(active.actor ? { actor: active.actor } : {}),
      };
    }
    const waiting = this.waiting.get(automation.id);
    if (!waiting) return undefined;
    return { state: "waiting", ...waiting, reason: this.waitingReason(automation) };
  }

  /** Why an admitted-but-not-started occurrence is still waiting. */
  private waitingReason(automation: AutomationConfig): string {
    if (this.options.jobKind !== undefined || !automation.repo) {
      return "waiting for a free worker slot";
    }
    return `waiting for the ${automation.repo} checkout, which another run is using`;
  }

  /** Reason logged when `resolveContext` declines a due occurrence. */
  private busySkipReason(): string {
    return this.options.jobKind === undefined ? "repository is busy" : "worker is busy";
  }

  private stateId(automation: AutomationConfig): string {
    return this.options.stateId?.(automation) ?? automation.id;
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    if (this.timer) (this.options.clearTimer ?? clearTimeout)(this.timer);
    const now = this.now();
    const scheduled = this.options.automations.filter((item) => item.enabled && !this.paused);
    // A held entry stays due, so its past cursor would re-arm the timer at
    // once. Lifting a hold emits no event: re-check on the heartbeat cadence.
    const runnable = scheduled.filter((item) => !this.options.isHeld?.(item));
    const dueTimes = runnable
      .map((item) => this.store.get(this.stateId(item))?.nextDueAt)
      .filter((value): value is number => value !== undefined)
      .map((value) => this.hold.wakeAt(value, now));
    const heartbeatAt =
      this.active.size > 0 || runnable.length < scheduled.length
        ? now + (this.options.heartbeatMs ?? HEARTBEAT_MS)
        : Infinity;
    const wakeAt = Math.min(heartbeatAt, ...dueTimes);
    if (!Number.isFinite(wakeAt)) return;
    this.timer = (this.options.setTimer ?? setTimeout)(
      () => void this.tick(),
      Math.min(MAX_TIMER_DELAY_MS, Math.max(0, wakeAt - now)),
    );
  }
}
