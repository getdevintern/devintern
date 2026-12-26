/**
 * Evaluate, store, dismiss and reopen opportunities: the counterpart of
 * `evaluate.ts` for what a workspace could gain, rather than what goes wrong.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import type { HostActivity } from "./host-activity";
import { readHostActivity } from "./host-store";
import { withReadDb } from "./read-db";
import { mergeOpportunities, selectShown } from "./opportunity-state";
import {
  initOpportunitySchema,
  readStoredOpportunities,
  writeOpportunities,
} from "./opportunity-store";
import { packOpportunities, withAutomationIds } from "./pack-opportunities";
import type { PackEvaluation } from "./pack-opportunities";
import type { AdvisorOpportunity, AdvisorReport } from "./types";

export interface OpportunityTarget {
  dbPath: string;
  workspaceDir: string;
  /** Evaluation time (tests). */
  now?: number;
  /**
   * Checkout to read by repository name, instead of the worker's own. For
   * setup, which runs before the worker has cloned anything.
   */
  checkouts?: ReadonlyMap<string, string>;
}

/** One repository to judge alone. */
export interface OpportunityFocus {
  repo: string;
  /** Numbers just looked up; what they leave unknown is taken from the stored ones. */
  hostActivity?: HostActivity;
}

function withStored(live: HostActivity, stored: HostActivity | undefined): HostActivity {
  return {
    ci: live.ci ?? stored?.ci ?? null,
    passedOnRerun: live.passedOnRerun ?? stored?.passedOnRerun ?? null,
    reviews: live.reviews ?? stored?.reviews ?? null,
    cliReady: live.cliReady ?? stored?.cliReady ?? null,
  };
}

/** Judge the packs by the checkouts and the code host numbers. */
function evaluatePacks(
  { dbPath, workspaceDir, checkouts, now = Date.now() }: OpportunityTarget,
  focus?: OpportunityFocus,
) {
  const live = focus?.hostActivity;
  const options = { checkouts, repo: focus?.repo };
  if (!existsSync(dbPath)) return packOpportunities(workspaceDir, () => live, options);
  return withReadDb(dbPath, (db) => {
    const activityOf = (repo: { name: string; remote: string }) => {
      const stored = readHostActivity(db, repo, now);
      return live ? withStored(live, stored) : stored;
    };
    return packOpportunities(workspaceDir, activityOf, options);
  });
}

/**
 * The opportunity fields of the advisor's report. Works without a database and
 * never creates one. A failure leaves the fields out: it must not cost the findings.
 *
 * @param options.all - Include dismissed and resolved ones
 * @param options.focus - Judge and list one repository only
 */
export function readOpportunities(
  target: OpportunityTarget,
  options: { all?: boolean; focus?: OpportunityFocus } = {},
): Pick<AdvisorReport, "opportunities" | "moreOpportunities"> {
  try {
    const { focus } = options;
    const evaluation = evaluatePacks(target, focus);
    if (!evaluation) return {};
    const stored = (
      existsSync(target.dbPath) ? withReadDb(target.dbPath, readStoredOpportunities) : []
    ).filter(({ repo }) => focus === undefined || repo === focus.repo);
    const { drafts, unknownKeys } = evaluation;
    const merged = mergeOpportunities(drafts, stored, target.now ?? Date.now(), unknownKeys);
    const { shown, more } = selectShown(merged);
    const closed = (["dismissed", "resolved"] as const).flatMap((status) =>
      merged.filter((opportunity) => opportunity.status === status),
    );
    return {
      opportunities: withAutomationIds(
        options.all ? [...shown, ...closed] : shown,
        target.workspaceDir,
      ),
      moreOpportunities: more,
    };
  } catch {
    return {};
  }
}

/** Merge an evaluation into the stored state in one write transaction and return the result. */
function updateOpportunities(
  target: OpportunityTarget,
  { drafts, unknownKeys }: PackEvaluation,
  change: (opportunity: AdvisorOpportunity) => AdvisorOpportunity = (same) => same,
): AdvisorOpportunity[] {
  const now = target.now ?? Date.now();
  assertStateDbWritable(target.dbPath);
  const db = new Database(target.dbPath);
  try {
    configureSqliteConnection(db);
    initOpportunitySchema(db);
    return db
      .transaction(() => {
        const stored = readStoredOpportunities(db);
        const merged = mergeOpportunities(drafts, stored, now, unknownKeys).map(change);
        writeOpportunities(db, merged, now);
        return merged;
      })
      .immediate();
  } finally {
    db.close();
  }
}

/** Evaluate and store the opportunities (the worker's daily pass). */
export function storeOpportunities(target: OpportunityTarget): void {
  const evaluation = evaluatePacks(target);
  if (evaluation) updateOpportunities(target, evaluation);
}

export type OpportunityStatusChange =
  | { ok: true; opportunity: AdvisorOpportunity }
  | { ok: false; reason: "not_found" | "resolved" };

/**
 * Dismiss an opportunity for good, or reopen a dismissed one; it becomes
 * `resolved` when nothing suggests it any more.
 */
export function setOpportunityStatus(
  target: OpportunityTarget,
  key: string,
  action: { status: "dismissed"; reason?: string } | { status: "open" },
): OpportunityStatusChange {
  const evaluation = evaluatePacks(target);
  // An unreadable configuration must not resolve every stored opportunity.
  if (!evaluation) throw new Error("workspace.toml cannot be read");
  const stored = withReadDb(target.dbPath, readStoredOpportunities);
  const { drafts, unknownKeys } = evaluation;
  const current = mergeOpportunities(drafts, stored, 0, unknownKeys).find(
    (item) => item.key === key,
  );
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === "resolved") return { ok: false, reason: "resolved" };
  const suggested = unknownKeys.has(key) || drafts.some((draft) => draft.key === key);
  const updated = updateOpportunities(target, evaluation, (opportunity) => {
    if (opportunity.key !== key) return opportunity;
    const { dismissedReason: _reason, ...rest } = opportunity;
    if (action.status === "open") return { ...rest, status: suggested ? "open" : "resolved" };
    return {
      ...rest,
      status: "dismissed",
      ...(action.reason ? { dismissedReason: action.reason } : {}),
    };
  }).find((opportunity) => opportunity.key === key);
  return updated ? { ok: true, opportunity: updated } : { ok: false, reason: "not_found" };
}
