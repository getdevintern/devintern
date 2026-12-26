/**
 * How long a scheduler waits before re-checking a due occurrence that is held
 * back because the worker is not admitting new work. Lifting a hold emits no
 * event, and the past-due cursor would otherwise re-arm the timer at once.
 */
export const ADMISSION_HOLD_RECHECK_MS = 5_000;

/**
 * Tracks the due occurrences of one scheduler that wait out an admission hold
 * (restart / self-update hold, or a shutdown drain), so the reason is logged
 * once per schedule and hold instead of on every tick.
 */
export class AdmissionHold {
  private logged = new Set<string>();

  constructor(private admissionsBlocked: () => boolean) {}

  /** Whether admissions are blocked now. Seeing them open ends the logged hold. */
  blocked(): boolean {
    const blocked = this.admissionsBlocked();
    if (!blocked) this.logged.clear();
    return blocked;
  }

  /** Log that `label` (`kind:id`) is held back, unless this hold already said so. */
  report(label: string): void {
    if (this.logged.has(label)) return;
    this.logged.add(label);
    console.warn(
      `⏸️  [${label}] occurrence held: the worker is not starting new work ` +
        "(waiting to restart or shutting down); it stays due and runs once admissions reopen",
    );
  }

  /** When to wake for a schedule due at `dueAt`. */
  wakeAt(dueAt: number, now: number): number {
    return dueAt <= now && this.blocked() ? now + ADMISSION_HOLD_RECHECK_MS : dueAt;
  }
}
