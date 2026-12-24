/** What a poller logs around an admission hold. */
export interface AdmissionHoldMessages {
  /** Logged once per hold, when it first keeps the poller from starting work. */
  held: string;
  /** Logged once when a reported hold lifts; omit to resume silently. */
  resumed?: string;
}

/**
 * Tracks whether the worker is rejecting new jobs (a restart / self-update
 * hold, or a shutdown drain) for one poller, so it can leave ready work
 * unclaimed and log the reason once per hold instead of once per tick or item.
 */
export class AdmissionHoldNotice {
  private reported = false;

  constructor(
    private readonly admissionsBlocked: (() => boolean) | undefined,
    private readonly messages: AdmissionHoldMessages,
  ) {}

  /** Whether admissions are blocked now. Seeing them open ends the reported hold. */
  blocked(): boolean {
    if (this.admissionsBlocked?.()) return true;
    if (this.reported) {
      this.reported = false;
      if (this.messages.resumed) console.log(this.messages.resumed);
    }
    return false;
  }

  /** {@link blocked}, logging the hold the first time it is seen. */
  holds(): boolean {
    if (!this.blocked()) return false;
    if (!this.reported) {
      this.reported = true;
      console.log(this.messages.held);
    }
    return true;
  }
}
