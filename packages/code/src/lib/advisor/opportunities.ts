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
import { CheckoutFiles } from "./checkout-files";
import { AdvisorData } from "./data";
import type { OpportunityContext } from "./opportunity-checks/check";
import { OPPORTUNITY_CHECKS } from "./opportunity-checks/index";
import { mergeOpportunities, opportunityCheckId, selectShown } from "./opportunity-state";
import {
  initOpportunitySchema,
  readStoredOpportunities,
  writeOpportunities,
} from "./opportunity-store";
import {
  checkoutOf,
  packOpportunities,
  readPackWorkspace,
  withAutomationIds,
} from "./pack-opportunities";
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

interface Evaluation {
  /** Packs first, then the checks in their own order. */
  drafts: OpportunityDraft[];
  /** Checks that could not tell. */
  unknownChecks: Set<string>;
  stored: AdvisorOpportunity[];
}

/** Evaluate now, read-only; null when the workspace configuration cannot be read. */
function evaluateOpportunities(target: OpportunityTarget): Evaluation | null {
  const workspace = readPackWorkspace(target.workspaceDir);
  if (!workspace) return null;
  const now = target.now ?? Date.now();
  const filesOf = (repo: string) => {
    const checkout = target.checkouts?.get(repo) ?? checkoutOf(target.workspaceDir, repo);
    return checkout === undefined ? undefined : new CheckoutFiles(checkout);
  };
  const evaluate = (db?: Database): Evaluation => {
    const stored = db ? readStoredOpportunities(db) : [];
    const dismissed = new Set(
      stored.filter(({ status }) => status === "dismissed").map(({ key }) => key),
    );
    const packs = packOpportunities(workspace, filesOf);
    const context: OpportunityContext = {
      workspace,
      filesOf,
      ...(db ? { history: { db, data: new AdvisorData(db, now, null) } } : {}),
      now,
      reposWithPack: new Set(
        packs.filter(({ key }) => !dismissed.has(key)).map(({ repo }) => repo),
      ),
    };
    const unknownChecks = new Set<string>();
    const others = OPPORTUNITY_CHECKS.flatMap((check) => {
      try {
        return check.run(context);
      } catch {
        unknownChecks.add(check.id);
        return [];
      }
    });
    return { drafts: [...packs, ...others], unknownChecks, stored };
  };
  return existsSync(target.dbPath) ? withReadDb(target.dbPath, evaluate) : evaluate();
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
    const evaluation = evaluateOpportunities(target);
    if (!evaluation) return {};
    const { drafts, stored, unknownChecks } = evaluation;
    const merged = mergeOpportunities(drafts, stored, target.now ?? Date.now(), unknownChecks);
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
  { drafts, unknownChecks }: Evaluation,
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
        const merged = mergeOpportunities(drafts, stored, now, unknownChecks).map(change);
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
  const evaluation = evaluateOpportunities(target);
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
  const evaluation = evaluateOpportunities(target);
  // An unreadable configuration must not resolve every stored opportunity.
  if (!evaluation) throw new Error("workspace.toml cannot be read");
  const { drafts, stored, unknownChecks } = evaluation;
  const current = mergeOpportunities(drafts, stored, 0, unknownChecks).find(
    (item) => item.key === key,
  );
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === "resolved") return { ok: false, reason: "resolved" };
  const suggested =
    drafts.some((draft) => draft.key === key) || unknownChecks.has(opportunityCheckId(key));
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
