/**
 * Local facts for a tracker ticket's blockers, read with the team scope the
 * tracker's keys need.
 *
 * GitHub and GitLab issues are keyed by their bare number, and markdown tasks
 * by their file name, unique only within the team's repository, project, or
 * tasks folder: another team's `12` is a different ticket, so only this team's
 * runs count as handling a blocker locally. Jira, Linear, Azure DevOps, Asana,
 * and Trello keys are workspace-wide, so a blocker another team implemented
 * still counts.
 */

import type { Database } from "bun:sqlite";

import type { TaskBlocker } from "../trackers/client";
import type { DependencyFacts } from "./gate";
import { readLocalDependencyFacts } from "./local-facts";
import type { LocalFactsScope } from "./local-facts";

/** Trackers whose task keys are unique only within one team's source. */
const TEAM_SCOPED_KEY_TRACKERS = new Set(["github", "gitlab", "markdown"]);

/** Prefix of generated ad-hoc task keys (`worker add`), unique per workspace. */
const AD_HOC_KEY_PREFIX = "local-";

/** The polled source a ticket came from. */
export interface TrackerSource {
  /** Tracker type (`jira`, `linear`, `github`, …). */
  tracker: string;
  /** Team of the source (multi-team workspaces). */
  team?: string;
}

/** A blocker the tracker could not find: reported with no done state. */
export function isUnresolvedBlocker(blocker: TaskBlocker): boolean {
  return blocker.status === "not found" && blocker.done === undefined;
}

function localScope({ tracker, team }: TrackerSource): LocalFactsScope | undefined {
  return TEAM_SCOPED_KEY_TRACKERS.has(tracker) && team !== undefined ? { team } : undefined;
}

/**
 * Read local facts for the blockers. Ad-hoc `local-…` keys are generated
 * unique per workspace (see deriveInjectedTaskKey) and their runs usually
 * carry no team, so they are always read unscoped (which also consults
 * `injected_tasks`). So is a key this tracker cannot find (`not found`, no
 * done state): it is not one of this team's own tickets, but may be another
 * tracker's key (a markdown ticket naming `PROJ-12`) whose only runs belong
 * to the team that owns it. Only keys this tracker resolved are team-scoped.
 */
export function readBlockerLocalFacts(
  db: Database,
  source: TrackerSource,
  blockers: readonly TaskBlocker[],
): DependencyFacts[] {
  const keys = [...new Set(blockers.map((blocker) => blocker.key))];
  const scope = localScope(source);
  if (!scope) return readLocalDependencyFacts(db, keys, undefined);
  const unresolved = new Set(blockers.filter(isUnresolvedBlocker).map((blocker) => blocker.key));
  const unscoped = keys.filter((key) => key.startsWith(AD_HOC_KEY_PREFIX) || unresolved.has(key));
  const scoped = keys.filter((key) => !unscoped.includes(key));
  return [
    ...readLocalDependencyFacts(db, unscoped, undefined),
    ...readLocalDependencyFacts(db, scoped, scope),
  ];
}
