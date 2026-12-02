/**
 * Notification when an operator clears (or manually sets) a harness
 * usage-limit window, so the action is auditable in the dashboard after the
 * CLI/dashboard response is gone.
 */

import type { Database } from "bun:sqlite";

import { NotificationEmitter, safely } from "./emitter";

export interface HarnessLimitEvent {
  harness: string;
  /** Who performed the action (`cli` or `dashboard`). */
  actor: string;
  /** Epoch ms of the window that was set instead of clearing. */
  untilMs?: number;
  /** Active harness after the change, when known. */
  activeHarness?: string;
}

/**
 * Record the action in the notification center. A real limit will simply be
 * hit again, so the body says that rather than implying the quota changed.
 */
export function notifyHarnessLimitChanged(
  db: Database,
  event: HarnessLimitEvent,
  now: () => number = Date.now,
): void {
  safely("harness-limit-cleared", () => {
    const emitter = new NotificationEmitter(db, now);
    const set = event.untilMs !== undefined;
    emitter.emit({
      kind: "harness_limit_cleared",
      severity: "normal",
      groupKey: `harness-limit:${event.harness}`,
      subject: `harness:${event.harness}`,
      title: set
        ? `Usage limit set for ${event.harness}`
        : `Cleared the usage limit for ${event.harness}`,
      body: set
        ? `${event.actor} set a usage-limit window until ${new Date(event.untilMs!).toISOString()}. ` +
          "New agent work waits for that time."
        : `${event.actor} cleared the recorded usage limit. Selection follows the AGENT_HARNESS ` +
          `priority again${event.activeHarness ? ` (active: ${event.activeHarness})` : ""}. ` +
          "If the account is still limited, the next agent run will record a new window.",
      links: [{ label: "Open the overview" }],
    });
  });
}
