/**
 * Evaluate the advisor's checks over a workspace database.
 *
 * {@link readAdvisor} is read-only and needs no worker: it runs the checks live
 * and merges the stored state in memory. {@link storeEvaluation} is the
 * worker's daily pass, and {@link setFindingStatus} a person's decision.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import { readResults } from "./automation-results";
import { findingSubject } from "./check";
import type { AdvisorCheck, CheckResult } from "./check";
import { ADVISOR_CHECKS } from "./checks/index";
import {
  ADVISOR_WINDOW_DAYS,
  AdvisorData,
  MissingAdvisorDataError,
  readAdvisorSchedules,
} from "./data";
import type { AdvisorSchedule } from "./data";
import { markFixed, markOpened, mergeFindings, withoutFix } from "./finding-state";
import type { EvaluatedChecks, LaterRuns, StoredFinding } from "./finding-state";
import { initAdvisorSchema, readStoredFindings, writeFindings } from "./finding-store";
import { recordHistory } from "./history-store";
import { readOpportunities, storeOpportunities } from "./opportunities";
import type { OpportunityTarget } from "./opportunities";
import { readPackWorkspace } from "./pack-opportunities";
import { withReadDb } from "./read-db";
import type { AdvisorFinding, AdvisorReport, FindingDraft, SkippedCheck } from "./types";

/** The workspace an evaluation reads. */
export interface AdvisorTarget extends OpportunityTarget {
  /** Checks to run (tests). */
  checks?: readonly AdvisorCheck[];
}

interface Evaluation extends EvaluatedChecks {
  drafts: FindingDraft[];
  unknownChecks: Set<string>;
  skippedChecks: Set<string>;
  unjudgedKeys: Set<string>;
  judgedAfter: Map<string, LaterRuns>;
  skipped: SkippedCheck[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One check's result, with its findings marked as fixed judged by later runs only. */
interface CheckOutcome {
  result: CheckResult;
  /** Fixed findings the later runs still report. */
  returned: FindingDraft[];
  /** Fixed findings with too few later runs. */
  tooFewLater: string[];
  judgedAfter: Map<string, LaterRuns>;
}

function runCheck(
  check: AdvisorCheck,
  data: AdvisorData,
  stored: readonly StoredFinding[],
): CheckOutcome {
  const outcome: CheckOutcome = {
    result: check.run(data),
    returned: [],
    tooFewLater: [],
    judgedAfter: new Map(),
  };
  for (const finding of stored) {
    const { key, fixedAt } = finding;
    if (finding.check !== check.id || fixedAt === undefined) continue;
    const later = data.startedAfter(fixedAt);
    outcome.judgedAfter.set(key, {
      fixedAt,
      laterRuns: check.countRuns(later, findingSubject(finding)),
    });
    const result = check.run(later);
    if ("skipped" in result) {
      outcome.tooFewLater.push(key);
      continue;
    }
    outcome.returned.push(...result.findings.filter((draft) => draft.key === key));
    if (result.unjudged?.some((subject) => subject.key === key)) outcome.tooFewLater.push(key);
  }
  return outcome;
}

/**
 * Run every check. One that throws is reported as skipped and its findings keep
 * their state; a database that cannot be read at all throws.
 */
function runChecks(
  db: Database,
  schedules: AdvisorSchedule[] | null,
  now: number,
  checks: readonly AdvisorCheck[],
  stored: readonly StoredFinding[],
): Evaluation {
  const data = new AdvisorData(db, now, schedules);
  // Outside the per-check guard: unreadable run history is a failed evaluation.
  if (data.hasRuns) data.runs();
  const evaluation: Evaluation = {
    drafts: [],
    unknownChecks: new Set(),
    skippedChecks: new Set(),
    unjudgedKeys: new Set(),
    judgedAfter: new Map(
      stored.flatMap(({ key, fixedAt }) =>
        fixedAt === undefined ? [] : [[key, { fixedAt, laterRuns: 0 }]],
      ),
    ),
    skipped: [],
  };
  for (const check of checks) {
    let outcome: CheckOutcome;
    try {
      outcome = runCheck(check, data, stored);
    } catch (error) {
      evaluation.unknownChecks.add(check.id);
      const reason =
        error instanceof MissingAdvisorDataError
          ? error.message
          : `could not be evaluated: ${errorText(error)}`;
      evaluation.skipped.push({ check: check.id, reason });
      continue;
    }
    const { result, judgedAfter } = outcome;
    for (const [key, later] of judgedAfter) evaluation.judgedAfter.set(key, later);
    for (const key of outcome.tooFewLater) evaluation.unjudgedKeys.add(key);
    evaluation.drafts.push(...outcome.returned);
    if ("skipped" in result) {
      evaluation.skippedChecks.add(check.id);
      evaluation.skipped.push({ check: check.id, reason: result.skipped });
    } else {
      evaluation.drafts.push(...result.findings.filter(({ key }) => !judgedAfter.has(key)));
      for (const { key, reason } of result.unjudged ?? []) {
        evaluation.unjudgedKeys.add(key);
        evaluation.skipped.push({ check: check.id, key, reason });
      }
    }
  }
  return evaluation;
}

interface FindingChange {
  /** Applied to the stored findings, before the evaluation is merged in. */
  before?: (finding: StoredFinding) => StoredFinding;
  /** Applied to the merged findings. */
  after?: (finding: StoredFinding) => StoredFinding;
}

const unchanged = (finding: StoredFinding) => finding;

/** Merge `evaluation` into the stored state in one write transaction and return the result. */
function updateFindings(
  dbPath: string,
  evaluation: Evaluation,
  now: number,
  { before = unchanged, after = unchanged }: FindingChange = {},
): StoredFinding[] {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    initAdvisorSchema(db);
    return db
      .transaction(() => {
        const merged = mergeFindings(evaluation, readStoredFindings(db).map(before), now);
        const findings = markOpened(merged, now).map(after);
        writeFindings(db, findings, now);
        return findings;
      })
      .immediate();
  } finally {
    db.close();
  }
}

/** @param before - Change to the stored findings to evaluate them with */
function evaluate(target: AdvisorTarget, now: number, before = unchanged) {
  const schedules = readAdvisorSchedules(target.workspaceDir);
  return withReadDb(target.dbPath, (db) => {
    const stored = readStoredFindings(db).map(before);
    const checks = target.checks ?? ADVISOR_CHECKS;
    return { evaluation: runChecks(db, schedules, now, checks, stored), stored };
  });
}

const STATUS_ORDER = { open: 0, dismissed: 1, fixed: 2, resolved: 3 };
const SEVERITY_ORDER = { warning: 0, info: 1 };

/** Open findings first, warnings before information, then registry order. */
function sortFindings(findings: readonly StoredFinding[]): StoredFinding[] {
  const checkOrder = new Map(ADVISOR_CHECKS.map((check, index) => [check.id, index]));
  const rank = (finding: StoredFinding) => checkOrder.get(finding.check) ?? ADVISOR_CHECKS.length;
  return [...findings].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      rank(a) - rank(b) ||
      a.key.localeCompare(b.key),
  );
}

function toPublic({ dismissedValue: _dismissedValue, ...finding }: StoredFinding): AdvisorFinding {
  if (finding.status !== "open" || finding.fixedAt === undefined) return finding;
  const date = new Date(finding.fixedAt).toISOString().slice(0, 10);
  return {
    ...finding,
    detail: `${finding.detail} It came back after being marked as fixed on ${date}; only later runs count.`,
  };
}

/**
 * Evaluate now, read-only, with the stored state merged in. Without a worker
 * database only the opportunities are evaluated: they need no run history.
 *
 * @param options.all - Include dismissed, fixed and resolved findings, opportunities and results
 * @throws When the database exists but cannot be read
 */
export function readAdvisor(target: AdvisorTarget, options: { all?: boolean } = {}): AdvisorReport {
  const now = target.now ?? Date.now();
  const checkCount = (target.checks ?? ADVISOR_CHECKS).length;
  const report = { evaluatedAt: now, windowDays: ADVISOR_WINDOW_DAYS, checkCount };
  if (!existsSync(target.dbPath)) {
    const reason = "no worker database yet";
    const skipped = ADVISOR_CHECKS.map((check) => ({ check: check.id, reason }));
    const opportunities = readOpportunities({ ...target, now }, options);
    return { ...report, findings: [], skipped, notEvaluated: true, ...opportunities };
  }
  const { evaluation, stored } = evaluate(target, now);
  const findings = sortFindings(mergeFindings(evaluation, stored, now))
    .filter((finding) => options.all || finding.status === "open")
    .map(toPublic);
  const opportunities = readOpportunities({ ...target, now }, options);
  const results = readResults({ ...target, now }, options);
  return { ...report, findings, skipped: evaluation.skipped, ...opportunities, ...results };
}

/**
 * The worker's daily pass: evaluate and store findings and opportunities with
 * their state, and note what later passes need to know about today.
 */
export function storeEvaluation(target: AdvisorTarget): void {
  const now = target.now ?? Date.now();
  updateFindings(target.dbPath, evaluate(target, now).evaluation, now);
  storeOpportunities({ ...target, now });
  // Last, so a failure costs neither; every read evaluates again with it.
  const workspace = readPackWorkspace(target.workspaceDir);
  if (workspace) {
    recordHistory(
      target.dbPath,
      workspace.config.repos.map((repo) => repo.name),
      now,
    );
  }
}

/** Outcome of {@link setFindingStatus}. */
export type FindingStatusChange =
  | { ok: true; finding: AdvisorFinding }
  | { ok: false; reason: "not_found" | "resolved" };

export type FindingAction =
  | { status: "dismissed"; reason?: string }
  | { status: "fixed" }
  | { status: "open" };

/**
 * Dismiss, mark as fixed, or reopen one finding. Evaluates first, so a finding
 * the worker has not stored yet can be changed. Reopening forgets that it was
 * marked as fixed, also when it is resolved by now, and leaves it `resolved`
 * when its check does not report it from all runs either.
 */
export function setFindingStatus(
  target: AdvisorTarget,
  key: string,
  action: FindingAction,
): FindingStatusChange {
  const now = target.now ?? Date.now();
  const first = evaluate(target, now);
  const current = mergeFindings(first.evaluation, first.stored, now).find(
    (finding) => finding.key === key,
  );
  if (!current) return { ok: false, reason: "not_found" };
  const forgetsFix = action.status === "open" && current.fixedAt !== undefined;
  if (current.status === "resolved" && !forgetsFix) return { ok: false, reason: "resolved" };
  const before = (finding: StoredFinding) =>
    forgetsFix && finding.key === key ? withoutFix(finding) : finding;
  const evaluation = forgetsFix ? evaluate(target, now, before).evaluation : first.evaluation;
  const reported = evaluation.drafts.some((draft) => draft.key === key);
  const after = (finding: StoredFinding): StoredFinding => {
    if (finding.key !== key) return finding;
    if (action.status === "fixed") return markFixed(finding, now);
    const {
      dismissedValue: _value,
      dismissedReason: _reason,
      laterRuns: _later,
      ...rest
    } = finding;
    if (action.status === "dismissed") {
      return {
        ...rest,
        status: "dismissed",
        dismissedValue: finding.metric.value,
        ...(action.reason ? { dismissedReason: action.reason } : {}),
      };
    }
    const unknown = evaluation.unknownChecks.has(finding.check) && finding.status !== "resolved";
    if (reported || unknown) return { ...rest, status: "open", openedAt: rest.openedAt ?? now };
    const { openedAt: _openedAt, ...closed } = rest;
    return { ...closed, status: "resolved" };
  };
  const updated = updateFindings(target.dbPath, evaluation, now, { before, after }).find(
    (finding) => finding.key === key,
  );
  return updated ? { ok: true, finding: toPublic(updated) } : { ok: false, reason: "not_found" };
}
