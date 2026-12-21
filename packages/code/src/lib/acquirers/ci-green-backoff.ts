/**
 * Poll backoff for watched PRs whose CI stays terminal green and unchanged:
 * each further unchanged-green observation waits longer (5, 15, then 30
 * minutes, never less than the workspace poll interval). Any other outcome
 * drops the PR back to the workspace cadence.
 */

/** Poll delays for PRs whose terminal-green CI remains unchanged. */
export const CI_GREEN_BACKOFF_SECONDS = [5 * 60, 15 * 60, 30 * 60] as const;

interface GreenPollSchedule {
  /** Index of the delay to use after the next unchanged-green observation. */
  nextBackoffIndex: number;
  nextPollAt: number;
}

/** Per-PR green backoff schedules, keyed by the watcher's PR key. */
export class GreenPollBackoff {
  private schedules = new Map<string, GreenPollSchedule>();

  constructor(private readonly now: () => number) {}

  /**
   * Backoff index to use if this poll is still unchanged green, or `null`
   * while the PR's backoff delay has not elapsed yet.
   */
  dueBackoffIndex(key: string): number | null {
    const schedule = this.schedules.get(key);
    if (schedule && schedule.nextPollAt > this.now()) {
      return null;
    }
    return schedule?.nextBackoffIndex ?? 0;
  }

  /**
   * Schedule the next observation for CI that is still terminal green.
   *
   * @returns Delay until the next poll, in seconds
   */
  scheduleGreen(key: string, backoffIndex: number, intervalSeconds: number): number {
    const boundedIndex = Math.min(backoffIndex, CI_GREEN_BACKOFF_SECONDS.length - 1);
    const delaySeconds = Math.max(intervalSeconds, CI_GREEN_BACKOFF_SECONDS[boundedIndex]);
    this.schedules.set(key, {
      nextBackoffIndex: Math.min(boundedIndex + 1, CI_GREEN_BACKOFF_SECONDS.length - 1),
      nextPollAt: this.now() + delaySeconds * 1000,
    });
    return delaySeconds;
  }

  /** Return one PR to the workspace cadence. */
  reset(key: string): void {
    this.schedules.delete(key);
  }

  /** Return every PR to the workspace cadence. */
  clear(): void {
    this.schedules.clear();
  }

  /** Drop schedules for PRs that are no longer watched. */
  retain(watchedKeys: Set<string>): void {
    for (const key of this.schedules.keys()) {
      if (!watchedKeys.has(key)) this.schedules.delete(key);
    }
  }
}
