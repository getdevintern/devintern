/**
 * Tool descriptions whose pointer to follow-up detail differs by profile. Each
 * tool passes the `full` pointer; `profiles.ts` passes the `delegate` one.
 */

export function overviewDescription(detail: string): string {
  return [
    "How is the worker doing? Start here: returns capacity, harness chain health, config status,",
    "and tracker poll freshness in one call.",
    detail,
  ].join(" ");
}

export function proposalDescription(findRun: string): string {
  return (
    "One proposal with its kind, status, timestamps, and outcome: outcome.state is pending, " +
    "applying, applied, discarded, failed (pending after a failed apply; outcome.error says " +
    "why, e.g. a baseHash conflict) or stale (an interrupted apply). Applied task proposals " +
    "carry outcome.taskKey, config changes outcome.configHash and outcome.reload. A started " +
    "automation run is reported as applied with its summary; the run id is not known when " +
    `the run is triggered, so find it with ${findRun}. Read-only; a person applies or discards.`
  );
}
