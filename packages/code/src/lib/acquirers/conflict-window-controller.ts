/**
 * Runtime owner of the scheduled conflict-resolution window
 * (`[workspace].conflict_resolution = "scheduled"`) for the PR review poller:
 * loads and persists the durable window cursor, opens a window when a
 * scheduled occurrence arrives or the dashboard asks for one, keeps it open
 * while conflict work drains, and reports its status. The persisted shape
 * and pure transitions live in `./conflict-window`.
 */

import { nextScheduleOccurrence } from "../automation/config";
import type { CronOrIntervalSchedule } from "../automation/config";
import type { WorkerState } from "../state/worker-state";
import type { ConflictResolutionMode } from "../workspace/config";
import type { BaseSyncWindow, ResolveConflicts } from "./base-sync";
import {
  CONFLICT_WINDOW_SOURCE,
  extendConflictWindow,
  isConflictWindowOpen,
  openConflictWindow,
  parseConflictWindowState,
  resolveConflictWindowGraceMs,
} from "./conflict-window";
import type {
  ConflictWindowState,
  ConflictWindowStatus,
  ConflictWindowTriggerOutcome,
} from "./conflict-window";

/**
 * Poller settings the window reads on every use, so live reloads apply. The
 * poller passes its own options object; see `ReviewPollingAcquirerOptions`
 * for what each field means.
 */
export interface ConflictWindowSettings {
  workerState: Pick<WorkerState, "getCursor" | "setCursor">;
  resolveConflicts?: ResolveConflicts;
  conflictResolution?: ConflictResolutionMode;
  conflictSchedule?: CronOrIntervalSchedule;
  conflictWindowGraceMs?: number;
  now?: () => number;
}

/** Scheduled conflict-resolution window state for one review poller. */
export class ConflictWindowController implements BaseSyncWindow {
  /** Cached window state; `undefined` = not loaded from the cursor yet. */
  private state: ConflictWindowState | null | undefined;

  /**
   * @param name - Poller name used as the log prefix
   * @param settings - Live poller settings
   * @param onWindowOpened - Called whenever a window opens, so each window
   *   gets a fresh base-sync defer budget
   */
  constructor(
    private readonly name: string,
    private readonly settings: ConflictWindowSettings,
    private readonly onWindowOpened: () => void,
  ) {}

  private now(): number {
    return (this.settings.now ?? Date.now)();
  }

  /** Drop the cached state after a mode or schedule change. */
  reset(): void {
    this.state = null;
  }

  /**
   * Advance the durable scheduled-window state for this tick. Auto mode
   * (no schedule) is a no-op. The first tick after enabling scheduled mode
   * only schedules the next occurrence — conflicts detected from now on
   * queue for it instead of running. When an occurrence arrives, a grace
   * window opens so pending conflicts resolve on the following ticks.
   */
  sync(): void {
    if (this.settings.conflictResolution === "disabled") return;
    const schedule = this.settings.conflictSchedule;
    if (!schedule) return;
    const now = this.now();
    if (this.state === undefined) {
      // Corrupt or missing state re-initializes below.
      this.state = parseConflictWindowState(
        this.settings.workerState.getCursor(CONFLICT_WINDOW_SOURCE)?.cursorValue,
      );
    }

    let state = this.state;
    if (!state) {
      state = {
        nextWindowAt: nextScheduleOccurrence(schedule, now),
        windowOpenUntil: 0,
        windowCapAt: 0,
      };
      this.save(state);
      return;
    }
    if (now >= state.nextWindowAt) {
      // Fresh window: each window gets its own defer budget, and anything
      // still pending (including from a missed window while the worker was
      // down) resolves now.
      this.onWindowOpened();
      state = openConflictWindow(nextScheduleOccurrence(schedule, now), now, this.graceMs());
      this.save(state);
      console.log(
        `⏰ [${this.name}] conflict-resolution window open until ${new Date(
          state.windowOpenUntil,
        ).toISOString()}; queued conflicts will resolve now`,
      );
    }
  }

  /**
   * Scheduled mode only: the configured window and its durable state, or
   * `null` when conflicts resolve immediately (`auto`) or never (`disabled`).
   */
  status(): ConflictWindowStatus | null {
    const schedule = this.settings.conflictSchedule;
    if (this.settings.conflictResolution === "disabled" || !schedule) return null;
    if (!this.settings.resolveConflicts) return null;
    const state = this.state ?? undefined;
    const now = this.now();
    return {
      schedule,
      nextWindowAt: state?.nextWindowAt,
      openUntil: state && now <= state.windowOpenUntil ? state.windowOpenUntil : undefined,
    };
  }

  /**
   * Open the window immediately (for the usual grace period) instead of
   * waiting for the next occurrence. The next scheduled occurrence is
   * unchanged.
   */
  openNow(): ConflictWindowTriggerOutcome {
    if (this.settings.conflictResolution === "disabled") {
      return { ok: false, reason: "conflict resolution is disabled in workspace.toml" };
    }
    if (!this.settings.conflictSchedule) {
      return {
        ok: false,
        reason: "conflict resolution runs automatically as soon as a conflict is detected",
      };
    }
    if (!this.settings.resolveConflicts) {
      return { ok: false, reason: "conflict resolution is not available on this worker" };
    }
    // Load (or initialize) the durable cursor so the next occurrence is kept.
    this.sync();
    const now = this.now();
    const nextWindowAt =
      this.state?.nextWindowAt ?? nextScheduleOccurrence(this.settings.conflictSchedule, now);
    this.onWindowOpened();
    this.save(openConflictWindow(nextWindowAt, now, this.graceMs()));
    console.log(
      `⏰ [${this.name}] conflict-resolution window opened on demand (dashboard) until ${new Date(
        now + this.graceMs(),
      ).toISOString()}`,
    );
    return { ok: true };
  }

  /** Scheduled mode: are resolution attempts currently allowed? */
  isOpen(now: number): boolean {
    return isConflictWindowOpen(this.state, now);
  }

  /**
   * Scheduled mode: keep the window open for the drain grace past `now`, up
   * to its hard cap. Only called for work begun inside an open window, so a
   * late event after an idle close never reopens it.
   */
  extendForDrain(now: number): void {
    if (!this.settings.conflictSchedule) return;
    const state = this.state;
    const extended = state ? extendConflictWindow(state, now) : null;
    if (!extended) return;
    this.save(extended);
    const until = new Date(extended.windowOpenUntil).toISOString();
    console.log(`⏰ [${this.name}] conflict window kept open until ${until} while work drains`);
  }

  /** Surface the active conflict-resolution mode (startup and reloads). */
  logMode(): void {
    const mode =
      this.settings.conflictResolution ?? (this.settings.conflictSchedule ? "scheduled" : "auto");
    if (mode === "disabled") {
      console.log(
        `⏸️  [${this.name}] conflict resolution: disabled (conflicts stay for manual resolution)`,
      );
      return;
    }
    if (!this.settings.conflictSchedule) {
      console.log(
        `🔀 [${this.name}] conflict resolution: auto (immediately when a conflict is detected)`,
      );
      return;
    }
    const nextWindowAt = this.state?.nextWindowAt;
    console.log(
      `⏰ [${this.name}] conflict resolution: scheduled (${this.scheduleLabel()})` +
        (nextWindowAt ? `; next window ${new Date(nextWindowAt).toISOString()}` : ""),
    );
  }

  private save(state: ConflictWindowState): void {
    this.state = state;
    this.settings.workerState.setCursor(CONFLICT_WINDOW_SOURCE, JSON.stringify(state));
  }

  private graceMs(): number {
    return resolveConflictWindowGraceMs(this.settings.conflictWindowGraceMs);
  }

  private scheduleLabel(): string {
    const schedule = this.settings.conflictSchedule;
    if (!schedule) return "auto";
    return schedule.cron ? `cron "${schedule.cron}"` : `interval ${schedule.interval}`;
  }
}
