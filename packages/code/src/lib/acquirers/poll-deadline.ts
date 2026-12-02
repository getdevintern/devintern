/**
 * Upper bound for one tracker phase of a poll tick (change detection, the
 * task search, or the actioned check). The tracker clients send plain
 * `fetch` requests without a timeout, so a connection that never answers
 * would otherwise hold the tick, and with it every later tick, forever,
 * without a log line. Generous enough for a tracker that honours a
 * `Retry-After` rate-limit wait inside one request.
 */
export const POLL_PHASE_TIMEOUT_MS = 120_000;

/** A tracker phase of a poll tick that did not settle within its deadline. */
export class PollPhaseTimeoutError extends Error {
  constructor(phase: string, ms: number) {
    super(
      `the tracker did not answer the ${phase} within ${ms / 1000}s; ` +
        "abandoned this poll (nothing was picked up), the next poll retries",
    );
    this.name = "PollPhaseTimeoutError";
  }
}

/**
 * Settle with `promise`, or reject with {@link PollPhaseTimeoutError} after
 * `ms`. The abandoned promise keeps running; its late result is ignored and
 * a late rejection stays handled.
 *
 * @param promise - The tracker phase in flight
 * @param ms - Deadline in milliseconds
 * @param phase - What the phase does, for the log line ("task search")
 */
export async function withPollDeadline<T>(
  promise: Promise<T>,
  ms: number,
  phase: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- a timer-driven rejection has no promise API.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PollPhaseTimeoutError(phase, ms)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
