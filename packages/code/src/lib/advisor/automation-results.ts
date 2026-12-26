/**
 * What each automation added from a pack delivered since it was added. The
 * counting is the Statistics page's (`readAutomationWork` and
 * `computeAutomationStats`, which decide what a run is), over the runs since
 * the install.
 */

import type { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { validateCatalog } from "../automation/catalog";
import { computeAutomationStats } from "../observability/dashboard-automation-stats";
import type { AutomationStats } from "../observability/dashboard-automation-stats";
import { mergedUrls, prOutcomesByUrl } from "../state/agent-pr-stats";
import type { AgentPrOutcome } from "../state/agent-pr-stats";
import { readAutomationWork } from "../state/run-automation-work";
import type { AutomationRun } from "../state/run-automation-work";
import { DAY_MS } from "./data";
import type { OpportunityTarget } from "./opportunities";
import { readPackWorkspace } from "./pack-opportunities";
import type { PackWorkspace } from "./pack-opportunities";
import { withReadDb } from "./read-db";
import { readResultDismissals, writeResultDismissal } from "./result-store";
import { MAX_SHOWN_RESULTS } from "./types";
import type { AdvisorReport, AutomationResult } from "./types";

/** How long after its install an automation is listed. */
const RESULT_DAYS = 60;
const MIN_FINISHED_RUNS = 2;

const KEY_PREFIX = "automation-result:";

/** Whether `key` has the form of a result's key. */
export function isResultKey(key: string): boolean {
  return key.startsWith(KEY_PREFIX);
}

/** An installed automation whose install time is known. */
interface AddedAutomation {
  automationId: string;
  packId: string;
  addedAt: number;
  repo?: string;
}

/** Automations added from a pack in the last {@link RESULT_DAYS} days, newest first. */
function recentlyAdded({ config, installedFrom }: PackWorkspace, now: number): AddedAutomation[] {
  const onlyRepo = config.repos.length === 1 ? config.repos[0]?.name : undefined;
  return config.automations
    .flatMap(({ id, repo = onlyRepo }): AddedAutomation[] => {
      const install = installedFrom.get(id);
      if (install?.addedAt === undefined || install.addedAt < now - RESULT_DAYS * DAY_MS) return [];
      const { packId, addedAt } = install;
      return [{ automationId: id, packId, addedAt, ...(repo ? { repo } : {}) }];
    })
    .sort((a, b) => b.addedAt - a.addedAt || a.automationId.localeCompare(b.automationId));
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** `3 PRs merged, 1 open, 2 tasks delegated`; the runs when they led to neither. */
function describeCounts(
  { runs, failed, prs, tasks }: AutomationStats,
  outcomes: Record<AgentPrOutcome, number>,
): string {
  const { merged, open, closed } = outcomes;
  const states: [number, string][] = [
    [merged, "merged"],
    [open, "open"],
    [closed, "closed without merging"],
    // Closed for an unrecorded reason, or a PR the worker does not track.
    [prs - merged - open - closed, "in an unknown state"],
  ];
  const parts = states
    .filter(([count]) => count > 0)
    .map(([count, state], index) => `${index === 0 ? plural(count, "PR") : count} ${state}`);
  if (tasks > 0) parts.push(`${plural(tasks, "task")} delegated`);
  if (parts.length > 0) return parts.join(", ");
  return [
    plural(runs, "run"),
    ...(failed > 0 ? [`${failed} failed`] : []),
    "no PRs or delegated tasks",
  ].join(", ");
}

function countOutcomes(
  runs: readonly AutomationRun[],
  outcomes: ReadonlyMap<string, AgentPrOutcome>,
): Record<AgentPrOutcome, number> {
  const counts = { merged: 0, open: 0, closed: 0, unknown: 0 };
  for (const url of new Set(runs.map(({ prUrl }) => prUrl))) {
    if (url) counts[outcomes.get(url) ?? "unknown"]++;
  }
  return counts;
}

/** Every result, dismissed ones included. */
function countResults(db: Database, workspace: PackWorkspace, now: number): AutomationResult[] {
  const added = recentlyAdded(workspace, now);
  if (added.length === 0) return [];
  const addedAt = new Map(added.map((entry) => [entry.automationId, entry.addedAt]));
  const work = readAutomationWork(db, Math.min(...addedAt.values()));
  const runs = work.runs.filter(
    (run) => run.startedAt >= (addedAt.get(run.automationId) ?? Infinity),
  );
  const outcomes = prOutcomesByUrl(
    db,
    runs.flatMap(({ prUrl }) => prUrl ?? []),
  );
  const merged = mergedUrls(outcomes);
  const stats = new Map(
    computeAutomationStats({ runs, tasks: work.tasks }, () => merged).map((row) => [row.id, row]),
  );
  const names = new Map(validateCatalog().packs.map(({ id, name }) => [id, name]));
  const dismissals = readResultDismissals(db);
  return added.flatMap((entry): AutomationResult[] => {
    const row = stats.get(entry.automationId);
    const own = runs.filter(({ automationId }) => automationId === entry.automationId);
    const finishedRuns = own.filter(({ finishedAt }) => finishedAt !== undefined).length;
    if (!row || finishedRuns < MIN_FINISHED_RUNS) return [];
    const key = `${KEY_PREFIX}${entry.automationId}`;
    const dismissal = dismissals.find((item) => item.key === key && item.addedAt === entry.addedAt);
    const counts = countOutcomes(own, outcomes);
    const name = names.get(entry.packId) ?? entry.packId;
    return [
      {
        key,
        status: dismissal ? "dismissed" : "open",
        ...entry,
        title: entry.repo ? `${name} on ${entry.repo}` : name,
        detail: describeCounts(row, counts),
        runs: row.runs,
        finishedRuns,
        failed: row.failed,
        prs: row.prs,
        mergedPrs: row.mergedPrs,
        openPrs: counts.open,
        tasks: row.tasks,
        ...(dismissal?.reason ? { dismissedReason: dismissal.reason } : {}),
      },
    ];
  });
}

/**
 * The `results` field of the advisor's report, read-only. A failure leaves the
 * field out: it must not cost the findings.
 *
 * @param options.all - Include dismissed ones
 */
export function readResults(
  { dbPath, workspaceDir, now = Date.now() }: OpportunityTarget,
  options: { all?: boolean } = {},
): Pick<AdvisorReport, "results"> {
  try {
    const workspace = readPackWorkspace(workspaceDir);
    if (!workspace || !existsSync(dbPath)) return {};
    const results = withReadDb(dbPath, (db) => countResults(db, workspace, now));
    const shown = results.filter(({ status }) => status === "open").slice(0, MAX_SHOWN_RESULTS);
    const dismissed = results.filter(({ status }) => status === "dismissed");
    return { results: options.all ? [...shown, ...dismissed] : shown };
  } catch {
    return {};
  }
}

export type ResultStatusChange =
  | { ok: true; result: AutomationResult }
  | { ok: false; reason: "not_found" };

/** Dismiss a result for good, or show a dismissed one again. */
export function setResultStatus(
  { dbPath, workspaceDir, now = Date.now() }: OpportunityTarget,
  key: string,
  action: { status: "dismissed"; reason?: string } | { status: "open" },
): ResultStatusChange {
  const workspace = readPackWorkspace(workspaceDir);
  if (!workspace) throw new Error("workspace.toml cannot be read");
  const find = () =>
    withReadDb(dbPath, (db) => countResults(db, workspace, now)).find((item) => item.key === key);
  const current = find();
  if (!current) return { ok: false, reason: "not_found" };
  const dismissed = action.status === "dismissed";
  const reason = dismissed ? action.reason : undefined;
  writeResultDismissal(dbPath, { key, addedAt: current.addedAt, reason }, dismissed, now);
  const result = find();
  return result ? { ok: true, result } : { ok: false, reason: "not_found" };
}
