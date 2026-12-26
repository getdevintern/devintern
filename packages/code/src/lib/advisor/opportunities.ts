/**
 * Evaluate, store, dismiss and reopen opportunities: the counterpart of
 * `evaluate.ts` for what a workspace could gain, rather than what goes wrong.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import type { RepoConfig } from "../workspace/config-types";
import { readHostActivity } from "./host-store";
import { withReadDb } from "./read-db";
import { mergeOpportunities, selectShown } from "./opportunity-state";
import {
  initOpportunitySchema,
  readStoredOpportunities,
  writeOpportunities,
} from "./opportunity-store";
import {
  packOpportunities,
  packRequirements,
  readPackWorkspace,
  withAutomationIds,
} from "./pack-opportunities";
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

/** Judge the packs by the checkouts and the stored code host numbers. */
function evaluatePacks({ dbPath, workspaceDir, checkouts, now = Date.now() }: OpportunityTarget) {
  if (!existsSync(dbPath)) return packOpportunities(workspaceDir, () => undefined, checkouts);
  return withReadDb(dbPath, (db) =>
    packOpportunities(workspaceDir, (repo) => readHostActivity(db, repo, now), checkouts),
  );
}

/**
 * The repositories packs can go to, with what a pack still needs there, as the
 * opportunities name it. Null when the workspace configuration cannot be read.
 */
export function packRepositories({
  dbPath,
  workspaceDir,
  now = Date.now(),
}: OpportunityTarget): { name: string; requires?: string[] }[] | null {
  const workspace = readPackWorkspace(workspaceDir);
  if (!workspace) return null;
  const cliReady = (repo: RepoConfig): boolean | null | undefined => {
    if (!existsSync(dbPath)) return undefined;
    try {
      return withReadDb(dbPath, (db) => readHostActivity(db, repo, now))?.cliReady;
    } catch {
      // An unreadable database: name the requirement.
      return undefined;
    }
  };
  return workspace.config.repos.map((repo) => {
    const requires = packRequirements(workspace, repo, cliReady(repo));
    return { name: repo.name, ...(requires ? { requires } : {}) };
  });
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
    const evaluation = evaluatePacks(target);
    if (!evaluation) return {};
    const stored = existsSync(target.dbPath)
      ? withReadDb(target.dbPath, readStoredOpportunities)
      : [];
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
