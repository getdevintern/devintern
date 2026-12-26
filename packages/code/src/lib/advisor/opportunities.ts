/**
 * Evaluate, store, dismiss and reopen opportunities: the counterpart of
 * `evaluate.ts` for what a workspace could gain, rather than what goes wrong.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import type { HostActivity } from "./host-activity";
import type { RepoConfig } from "../workspace/config-types";
import { readHostActivity } from "./host-store";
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
  packRequirements,
  readPackWorkspace,
  withAutomationIds,
} from "./pack-opportunities";
import type { PackWorkspace } from "./pack-opportunities";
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

/** One repository to judge alone, for packs only: setup offers nothing else. */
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

interface Evaluation {
  /** Packs first, then the checks in their own order. */
  drafts: OpportunityDraft[];
  /** Whether a pack, or the check of another opportunity, could not be judged. */
  isUnknown: (key: string) => boolean;
  stored: AdvisorOpportunity[];
}

/** Evaluate the packs of one repository; stored opportunities of anything else are left out. */
function evaluateFocus(
  workspace: PackWorkspace,
  filesOf: OpportunityContext["filesOf"],
  { repo: only, hostActivity: live }: OpportunityFocus,
  now: number,
  db?: Database,
): Evaluation {
  const { config } = workspace;
  const focused = {
    ...workspace,
    config: { ...config, repos: config.repos.filter(({ name }) => name === only) },
  };
  const { drafts, unknownKeys } = packOpportunities(focused, filesOf, (repo) => {
    const stored = db ? readHostActivity(db, repo, now) : undefined;
    return live ? withStored(live, stored) : stored;
  });
  return {
    drafts,
    isUnknown: (key) => unknownKeys.has(key),
    stored: (db ? readStoredOpportunities(db) : []).filter(
      ({ key, repo }) => repo === only && opportunityCheckId(key) === "pack",
    ),
  };
}

/** Evaluate now, read-only; null when the workspace configuration cannot be read. */
function evaluateOpportunities(
  target: OpportunityTarget,
  focus?: OpportunityFocus,
): Evaluation | null {
  const workspace = readPackWorkspace(target.workspaceDir);
  if (!workspace) return null;
  const now = target.now ?? Date.now();
  const filesOf = (repo: string) => {
    const checkout = target.checkouts?.get(repo) ?? checkoutOf(target.workspaceDir, repo);
    return checkout === undefined ? undefined : new CheckoutFiles(checkout);
  };
  const evaluate = (db?: Database): Evaluation => {
    if (focus) return evaluateFocus(workspace, filesOf, focus, now, db);
    const stored = db ? readStoredOpportunities(db) : [];
    const dismissed = new Set(
      stored.filter(({ status }) => status === "dismissed").map(({ key }) => key),
    );
    const { drafts: packs, unknownKeys } = packOpportunities(workspace, filesOf, (repo) =>
      db ? readHostActivity(db, repo, now) : undefined,
    );
    // A pack that could not be judged is still suggested when it was before.
    const keptPacks = stored.filter(({ key, status }) => status === "open" && unknownKeys.has(key));
    const context: OpportunityContext = {
      workspace,
      filesOf,
      ...(db ? { history: { db, data: new AdvisorData(db, now, null) } } : {}),
      now,
      reposWithPack: new Set(
        [...packs, ...keptPacks].filter(({ key }) => !dismissed.has(key)).map(({ repo }) => repo),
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
    return {
      drafts: [...packs, ...others],
      isUnknown: (key) => unknownKeys.has(key) || unknownChecks.has(opportunityCheckId(key)),
      stored,
    };
  };
  return existsSync(target.dbPath) ? withReadDb(target.dbPath, evaluate) : evaluate();
}

/**
 * The opportunity fields of the advisor's report. Works without a database and
 * never creates one. A failure leaves the fields out: it must not cost the findings.
 *
 * @param options.all - Include dismissed and resolved ones
 * @param options.focus - Judge and list the packs of one repository only
 */
export function readOpportunities(
  target: OpportunityTarget,
  options: { all?: boolean; focus?: OpportunityFocus } = {},
): Pick<AdvisorReport, "opportunities" | "moreOpportunities"> {
  try {
    const evaluation = evaluateOpportunities(target, options.focus);
    if (!evaluation) return {};
    const { drafts, stored, isUnknown } = evaluation;
    const merged = mergeOpportunities(drafts, stored, target.now ?? Date.now(), isUnknown);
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
  { drafts, isUnknown }: Evaluation,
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
        const merged = mergeOpportunities(drafts, stored, now, isUnknown).map(change);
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
  const { drafts, stored, isUnknown } = evaluation;
  const current = mergeOpportunities(drafts, stored, 0, isUnknown).find((item) => item.key === key);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === "resolved") return { ok: false, reason: "resolved" };
  const suggested = drafts.some((draft) => draft.key === key) || isUnknown(key);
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
