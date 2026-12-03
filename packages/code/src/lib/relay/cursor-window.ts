/**
 * Commit window for relay envelopes that are dispatched concurrently.
 *
 * The relay acquirer keeps long-polling while runs started by earlier
 * envelopes are still going, so envelopes settle out of order. The durable
 * cursor may only move past an envelope once it and every envelope fetched
 * before it are settled (handled or acknowledged); otherwise a crash would
 * skip unfinished work. This window tracks fetched envelopes in fetch order
 * and reports how far the cursor may be committed.
 */

/** Lifecycle of one fetched envelope. */
export type RelayEnvelopeState = "running" | "retry" | "done";

/** Fetch-ordered envelope states and the committable cursor they allow. */
export class RelayCursorWindow {
  private entries: Array<{ seq: number; state: RelayEnvelopeState }> = [];

  /** State of a tracked envelope, or undefined when it is not in the window. */
  get(seq: number): RelayEnvelopeState | undefined {
    return this.entries.find((entry) => entry.seq === seq)?.state;
  }

  /**
   * Mark an envelope as running, adding it at the end of the window when it
   * is new (a redelivered `retry` envelope keeps its place).
   */
  start(seq: number): void {
    const existing = this.entries.find((entry) => entry.seq === seq);
    if (existing) {
      existing.state = "running";
      return;
    }
    this.entries.push({ seq, state: "running" });
  }

  /** Mark a running envelope as waiting for redelivery. */
  retry(seq: number): void {
    const existing = this.entries.find((entry) => entry.seq === seq);
    if (existing) existing.state = "retry";
  }

  /**
   * Mark an envelope settled and drop every settled envelope at the front of
   * the window.
   *
   * @returns The seq the durable cursor may now advance to, or undefined when
   *          the front of the window is still unsettled.
   */
  settle(seq: number): number | undefined {
    const existing = this.entries.find((entry) => entry.seq === seq);
    if (existing) existing.state = "done";
    let committed: number | undefined;
    while (this.entries[0]?.state === "done") {
      committed = this.entries.shift()?.seq;
    }
    return committed;
  }
}
