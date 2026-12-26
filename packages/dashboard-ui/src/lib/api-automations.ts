/** Automation activity and usage-limit deferral types served on `GET /api/automations`. */

/** An occurrence or run that a harness usage limit deferred. */
export interface AutomationDeferral {
  until: number;
  harness?: string;
}

/**
 * What an occurrence is doing before (or while) its run record exists. A run
 * waiting for a free slot has no run row yet, so this is its only trace.
 */
export interface AutomationActivity {
  /** `waiting`: not admitted yet. `running`: the run's process has started. */
  state: "waiting" | "running";
  /** When the occurrence entered this state (epoch ms). */
  since: number;
  trigger: "scheduled" | "manual" | "trial";
  /** Why a waiting occurrence has not started yet. */
  reason?: string;
}
