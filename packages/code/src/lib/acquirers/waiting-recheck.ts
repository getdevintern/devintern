/**
 * Re-check backoff for tickets the dependency gate keeps holding back on their
 * blockers. Without it every waiting ticket would force a tracker search plus
 * one blocker read per tick. A new stamp (the ticket changed) re-checks at once.
 */

/** Longest gap between re-checks of a ticket its blockers keep holding back. */
export const WAITING_RECHECK_MAX_MS = 15 * 60_000;

/**
 * Delay before re-checking a ticket the gate held back `waits` times in a row
 * with the same update stamp: the next poll after the first wait, then one
 * interval, doubling up to {@link WAITING_RECHECK_MAX_MS}.
 */
export function waitingRecheckDelayMs(waits: number, intervalSeconds: number): number {
  if (waits <= 1) return 0;
  return Math.min(intervalSeconds * 1000 * 2 ** (waits - 2), WAITING_RECHECK_MAX_MS);
}

/** One held-back ticket: the stamp the gate saw and when to ask it again. */
interface WaitingTicket {
  externalId: string;
  /** Times in a row the gate held this stamp back. */
  waits: number;
  nextCheckAt: number;
}

/** Tickets the dependency gate held back on their last pickup. */
export class WaitingRechecks {
  private readonly tickets = new Map<string, WaitingTicket>();

  has(key: string): boolean {
    return this.tickets.has(key);
  }

  /** Record that the gate held this ticket back again. */
  recordWait(key: string, externalId: string, now: number, intervalSeconds: number): void {
    const previous = this.tickets.get(key);
    const waits = previous?.externalId === externalId ? previous.waits + 1 : 1;
    this.tickets.set(key, {
      externalId,
      waits,
      nextCheckAt: now + waitingRecheckDelayMs(waits, intervalSeconds),
    });
  }

  /** The gate no longer holds this ticket back. */
  clear(key: string): void {
    this.tickets.delete(key);
  }

  /** Drop every ticket `keep` rejects, so it starts afresh if it returns. */
  prune(keep: (key: string) => boolean): void {
    for (const key of Array.from(this.tickets.keys())) {
      if (!keep(key)) this.tickets.delete(key);
    }
  }

  /**
   * Whether a held-back key's re-check backoff has not elapsed yet. With an
   * `externalId`, a different stamp (the ticket changed) is always due.
   */
  notDue(key: string, externalId: string | undefined, now: number): boolean {
    const waiting = this.tickets.get(key);
    if (!waiting) return false;
    if (externalId !== undefined && waiting.externalId !== externalId) return false;
    return now < waiting.nextCheckAt;
  }
}
