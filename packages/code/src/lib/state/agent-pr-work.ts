/** Why the work of agent PRs was done, judged by the run that opened each one. */

import type { Database } from "bun:sqlite";

import { delegationsOf, originatingRunsByUrl } from "./run-lineage";
import type { PrOpener, TaskDelegation } from "./run-lineage";

/**
 * - `error_fix`: a monitored error started it.
 * - `maintenance`: an automation did it, or queued it by itself.
 * - `requested`: everything else, including an automation's suggestion that a
 *   person chose to delegate.
 */
export type WorkKind = "requested" | "error_fix" | "maintenance";

/** What the run that opened a PR says about the work. */
export interface AgentPrWork {
  kind: WorkKind;
  /** Whether the run worked on a tracker's task; absent when its origin does not tell. */
  fromTracker?: boolean;
}

type RunSource = Pick<PrOpener, "origin" | "automationId">;

/** Actors of tasks queued from a terminal or by an agent; the dashboard names its caller instead. */
const COMMAND_ACTORS: ReadonlySet<string> = new Set(["local:add", "cli"]);

function isAutomationRun({ origin, automationId }: RunSource): boolean {
  return origin === "scheduled" || (origin === "manual" && Boolean(automationId));
}

/** Ids of the automation runs among these. */
function automationRunIds(db: Database, runIds: readonly number[]): Set<number> {
  try {
    const rows = db
      .query<RunSource & { id: number }, [string]>(
        `SELECT id, origin, automation_id AS automationId FROM runs
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(runIds));
    return new Set(rows.filter(isAutomationRun).map(({ id }) => id));
  } catch {
    // The database predates automations.
    return new Set();
  }
}

const suggestionKey = (runId: number, taskKey: string) => `${runId} ${taskKey}`;

/** Suggestions of these runs that became tasks, as {@link suggestionKey}s. */
function delegatedSuggestions(db: Database, runIds: readonly number[]): Set<string> {
  try {
    const rows = db
      .query<{ runId: number; taskKey: string }, [string]>(
        `SELECT run_id AS runId, task_key AS taskKey FROM run_suggestions
         WHERE status = 'delegated' AND task_key IS NOT NULL
           AND run_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(runIds));
    return new Set(rows.map(({ runId, taskKey }) => suggestionKey(runId, taskKey)));
  } catch {
    // The database predates suggestions.
    return new Set();
  }
}

/** Ids of the ad-hoc runs among `openers` whose task an automation run queued by itself. */
function selfDelegatedRunIds(db: Database, openers: readonly PrOpener[]): Set<number> {
  const runs = openers.flatMap(({ id, origin, taskKey, startedAt }) =>
    origin === "local" && taskKey ? [{ id, origin, taskKey, startedAt }] : [],
  );
  const delegations = delegationsOf({ runs: db, queue: db }, runs);
  if (delegations.size === 0) return new Set();
  const parentIds = [...new Set([...delegations.values()].map((task) => task.parentRunId))];
  const automations = automationRunIds(db, parentIds);
  const suggestions = delegatedSuggestions(db, parentIds);
  // A run's suggestions are stored when it ends, so only a person can delegate one as its child.
  const byItself = (taskKey: string, { parentRunId, actor }: TaskDelegation) =>
    automations.has(parentRunId) &&
    (actor === undefined || COMMAND_ACTORS.has(actor)) &&
    !suggestions.has(suggestionKey(parentRunId, taskKey));
  return new Set(
    runs.flatMap(({ id, taskKey }) => {
      const delegation = delegations.get(id);
      return delegation && byItself(taskKey, delegation) ? [id] : [];
    }),
  );
}

function workOf(opener: PrOpener, selfDelegated: ReadonlySet<number>): AgentPrWork {
  if (isAutomationRun(opener)) return { kind: "maintenance", fromTracker: false };
  switch (opener.origin) {
    case "error_monitor":
      return { kind: "error_fix", fromTracker: false };
    case "local":
      return {
        kind: selfDelegated.has(opener.id) ? "maintenance" : "requested",
        fromTracker: false,
      };
    case "task":
      return { kind: "requested", fromTracker: true };
    default:
      return { kind: "requested" };
  }
}

/**
 * Why the work of these PRs was done, by web URL. Later runs on a PR (CI
 * repairs, conflict resolutions, reviews) do not count, and a PR whose opening
 * run is not recorded has no entry. A fixed number of queries, however long
 * the list is.
 */
export function readAgentPrWork(db: Database, urls: readonly string[]): Map<string, AgentPrWork> {
  const openers = originatingRunsByUrl(db, urls);
  const selfDelegated = selfDelegatedRunIds(db, [...openers.values()]);
  return new Map([...openers].map(([url, opener]) => [url, workOf(opener, selfDelegated)]));
}
