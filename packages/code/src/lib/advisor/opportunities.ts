/**
 * Evaluate, store, dismiss and reopen opportunities: the counterpart of
 * `evaluate.ts` for what a workspace could gain, rather than what goes wrong.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import { withLatestTrials } from "./latest-trials";
import { withReadDb } from "./read-db";
import { mergeOpportunities, selectShown } from "./opportunity-state";
import {
  initOpportunitySchema,
  readStoredOpportunities,
  writeOpportunities,
} from "./opportunity-store";
import { packOpportunities, withAutomationIds } from "./pack-opportunities";
import type { AdvisorOpportunity, AdvisorReport, OpportunityDraft } from "./types";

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

/**
 * The opportunity fields of the advisor's report. Works without a database and
 * never creates one. A failure leaves the fields out: it must not cost the findings.
 *
 * @param options.all - Include dismissed and resolved ones
 */
export function readOpportunities(
  target: OpportunityTarget,
  options: { all?: boolean } = {},
): Pick<AdvisorReport, "opportunities" | "moreOpportunities"> {
  try {
    const drafts = packOpportunities(target.workspaceDir, target.checkouts);
    if (!drafts) return {};
    const stored = existsSync(target.dbPath)
      ? withReadDb(target.dbPath, readStoredOpportunities)
      : [];
    const merged = mergeOpportunities(drafts, stored, target.now ?? Date.now());
    const { shown, more } = selectShown(merged);
    const closed = (["dismissed", "resolved"] as const).flatMap((status) =>
      merged.filter((opportunity) => opportunity.status === status),
    );
    const listed = options.all ? [...shown, ...closed] : shown;
    return {
      opportunities: withLatestTrials(
        withAutomationIds(listed, target.workspaceDir),
        target.dbPath,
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
  drafts: readonly OpportunityDraft[],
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
        const merged = mergeOpportunities(drafts, readStoredOpportunities(db), now).map(change);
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
  const drafts = packOpportunities(target.workspaceDir, target.checkouts);
  if (drafts) updateOpportunities(target, drafts);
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
  const drafts = packOpportunities(target.workspaceDir, target.checkouts);
  // An unreadable configuration must not resolve every stored opportunity.
  if (!drafts) throw new Error("workspace.toml cannot be read");
  const stored = withReadDb(target.dbPath, readStoredOpportunities);
  const current = mergeOpportunities(drafts, stored, 0).find((item) => item.key === key);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === "resolved") return { ok: false, reason: "resolved" };
  const suggested = drafts.some((draft) => draft.key === key);
  const updated = updateOpportunities(target, drafts, (opportunity) => {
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
