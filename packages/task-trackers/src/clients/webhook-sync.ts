/** Outcome of making sure a tracker delivers its events to one target URL. */
export interface WebhookSync {
  /** Webhooks (or subscriptions) that now deliver to the target URL. */
  ids: string[];
  /**
   * `created`: the tracker had none for this URL. `unchanged`: it already had a
   * working one, which was kept. `repaired`: what it had was disabled or
   * incomplete, and works again.
   */
  status: "created" | "unchanged" | "repaired";
  /**
   * Other active webhooks for the same URL. They are left alone, so the caller
   * can tell the user about them.
   */
  duplicateIds: string[];
}
