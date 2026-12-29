/**
 * What one task-polling evaluation did with the tasks its query matched, and
 * the always-on skip/stamp diagnosis logged from it. Silent skips made "ticket
 * matches query but was never picked up" undebuggable from the worker log.
 */

/** Task keys of one evaluation, grouped by why they were not picked up. */
export interface TaskPollEvaluation {
  /** Tasks the query returned. */
  matched: number;
  /** Tasks claimed and started. */
  pickedUp: number;
  /** Already processed at this update stamp. */
  skipped: string[];
  /** A PR exists and the ticket has not changed since. */
  actionedSkips: string[];
  /** Owned by another acquirer (a scheduled dashboard retry). */
  heldSkips: string[];
  /** Returned without an update stamp, whatever else happened to them. */
  missingStamp: string[];
}

/** Log why matched tasks were not picked up. `name` is the acquirer's name. */
export function logTaskPollEvaluation(
  name: string,
  evaluation: TaskPollEvaluation,
  verbose?: boolean,
): void {
  const { matched, pickedUp, skipped, actionedSkips, heldSkips, missingStamp } = evaluation;
  if (verbose) {
    const skipNote = skipped.length > 0 ? ` (${skipped.length} already processed)` : "";
    console.log(`   [${name}] change detected; ${matched} task(s) match query${skipNote}`);
  }

  // Always log when every match was skipped — that is the "why didn't it
  // pick up KEY?" case. Mixed pickup/skip stays verbose-only to avoid noise.
  if (skipped.length > 0 && (pickedUp === 0 || verbose)) {
    console.log(`⏭️  [${name}] skipping ${skipped.join(", ")} (already processed at this update)`);
  }

  // An actioned-but-unchanged ticket still matching the query is the exact
  // duplicate-PR hazard this gate prevents; always say why it was skipped.
  if (actionedSkips.length > 0) {
    console.log(
      `⏭️  [${name}] skipping ${actionedSkips.join(", ")} (already actioned; no change since the PR)`,
    );
  }

  // A held ticket is owned by a scheduled dashboard retry; starting it here
  // would be a duplicate run of the same ticket.
  if (heldSkips.length > 0) {
    console.log(
      `⏭️  [${name}] skipping ${heldSkips.join(", ")} (another run or a scheduled retry owns it; re-checking once it settles)`,
    );
  }

  if (missingStamp.length > 0) {
    const names = missingStamp.join(", ");
    const singular = missingStamp.length === 1;
    console.warn(
      `⚠️  [${name}] ${names} ${singular ? "has" : "have"} no update stamp from the tracker. ` +
        `Editing ${singular ? "that ticket" : "those tickets"} will not retrigger polling until search returns \`updated\`.`,
    );
  }
}
