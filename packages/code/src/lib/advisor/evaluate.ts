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
import type { AdvisorCheck, CheckResult } from "./check";
import { ADVISOR_CHECKS } from "./checks/index";
import {
  ADVISOR_WINDOW_DAYS,
  AdvisorData,
  MissingAdvisorDataError,
  readAdvisorSchedules,
} from "./data";
import type { AdvisorSchedule } from "./data";
import { markOpened, mergeFindings } from "./finding-state";
import type { EvaluatedChecks, StoredFinding } from "./finding-state";
import { initAdvisorSchema, readStoredFindings, writeFindings } from "./finding-store";
import type { AdvisorFinding, AdvisorReport, FindingDraft, SkippedCheck } from "./types";

/** The workspace an evaluation reads. */
export interface AdvisorTarget {
  dbPath: string;
  workspaceDir: string;
  /** Evaluation time (tests). */
  now?: number;
  /** Checks to run (tests). */
  checks?: readonly AdvisorCheck[];
}

interface Evaluation extends EvaluatedChecks {
  drafts: FindingDraft[];
  unknownChecks: Set<string>;
  skippedChecks: Set<string>;
  unjudgedKeys: Set<string>;
  skipped: SkippedCheck[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
): Evaluation {
  const data = new AdvisorData(db, now, schedules);
  // Outside the per-check guard: unreadable run history is a failed evaluation.
  if (data.hasRuns) data.runs();
  const evaluation: Evaluation = {
    drafts: [],
    unknownChecks: new Set(),
    skippedChecks: new Set(),
    unjudgedKeys: new Set(),
    skipped: [],
  };
  for (const check of checks) {
    let result: CheckResult;
    try {
      result = check.run(data);
    } catch (error) {
      evaluation.unknownChecks.add(check.id);
      const reason =
        error instanceof MissingAdvisorDataError
          ? error.message
          : `could not be evaluated: ${errorText(error)}`;
      evaluation.skipped.push({ check: check.id, reason });
      continue;
    }
    if ("skipped" in result) {
      evaluation.skippedChecks.add(check.id);
      evaluation.skipped.push({ check: check.id, reason: result.skipped });
    } else {
      evaluation.drafts.push(...result.findings);
      for (const { key, reason } of result.unjudged ?? []) {
        evaluation.unjudgedKeys.add(key);
        evaluation.skipped.push({ check: check.id, key, reason });
      }
    }
  }
  return evaluation;
}

/** Run `read` on a read-only connection. */
function withReadDb<T>(dbPath: string, read: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    configureSqliteConnection(db, { readonly: true });
    return read(db);
  } finally {
    db.close();
  }
}

/** Merge `evaluation` into the stored state in one write transaction and return the result. */
function updateFindings(
  dbPath: string,
  evaluation: Evaluation,
  now: number,
  change: (findings: StoredFinding[]) => StoredFinding[] = (findings) => findings,
): StoredFinding[] {
  assertStateDbWritable(dbPath);
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    initAdvisorSchema(db);
    return db
      .transaction(() => {
        const merged = mergeFindings(evaluation, readStoredFindings(db), now);
        const findings = change(markOpened(merged, now));
        writeFindings(db, findings, now);
        return findings;
      })
      .immediate();
  } finally {
    db.close();
  }
}

function evaluate(target: AdvisorTarget, now: number) {
  const schedules = readAdvisorSchedules(target.workspaceDir);
  return withReadDb(target.dbPath, (db) => ({
    evaluation: runChecks(db, schedules, now, target.checks ?? ADVISOR_CHECKS),
    stored: readStoredFindings(db),
  }));
}

const STATUS_ORDER = { open: 0, dismissed: 1, resolved: 2 };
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
  return finding;
}

/**
 * Evaluate now, read-only, with the stored state merged in.
 *
 * @param options.all - Include dismissed and resolved findings
 * @throws When the database exists but cannot be read
 */
export function readAdvisor(target: AdvisorTarget, options: { all?: boolean } = {}): AdvisorReport {
  const now = target.now ?? Date.now();
  const checkCount = (target.checks ?? ADVISOR_CHECKS).length;
  const report = { evaluatedAt: now, windowDays: ADVISOR_WINDOW_DAYS, checkCount };
  if (!existsSync(target.dbPath)) {
    const reason = "no worker database yet";
    const skipped = ADVISOR_CHECKS.map((check) => ({ check: check.id, reason }));
    return { ...report, findings: [], skipped, notEvaluated: true };
  }
  const { evaluation, stored } = evaluate(target, now);
  const findings = sortFindings(mergeFindings(evaluation, stored, now))
    .filter((finding) => options.all || finding.status === "open")
    .map(toPublic);
  return { ...report, findings, skipped: evaluation.skipped };
}

/** Evaluate and store the findings with their state (the worker's daily pass). */
export function storeEvaluation(target: AdvisorTarget): void {
  const now = target.now ?? Date.now();
  updateFindings(target.dbPath, evaluate(target, now).evaluation, now);
}

/** Outcome of {@link setFindingStatus}. */
export type FindingStatusChange =
  | { ok: true; finding: AdvisorFinding }
  | { ok: false; reason: "not_found" | "resolved" };

/**
 * Dismiss or reopen one finding. Evaluates first, so a finding the worker has
 * not stored yet can be dismissed, and a reopened one is `resolved` at once when
 * its check no longer reports it.
 */
export function setFindingStatus(
  target: AdvisorTarget,
  key: string,
  action: { status: "dismissed"; reason?: string } | { status: "open" },
): FindingStatusChange {
  const now = target.now ?? Date.now();
  const { evaluation, stored } = evaluate(target, now);
  const current = mergeFindings(evaluation, stored, now).find((finding) => finding.key === key);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.status === "resolved") return { ok: false, reason: "resolved" };
  const reported = evaluation.drafts.some((draft) => draft.key === key);
  const decide = (finding: StoredFinding): StoredFinding => {
    if (finding.key !== key) return finding;
    const { dismissedValue: _value, dismissedReason: _reason, ...rest } = finding;
    if (action.status === "dismissed") {
      return {
        ...rest,
        status: "dismissed",
        dismissedValue: finding.metric.value,
        ...(action.reason ? { dismissedReason: action.reason } : {}),
      };
    }
    const resolved = !reported && !evaluation.unknownChecks.has(finding.check);
    if (!resolved) return { ...rest, status: "open" };
    const { openedAt: _openedAt, ...closed } = rest;
    return { ...closed, status: "resolved" };
  };
  const updated = updateFindings(target.dbPath, evaluation, now, (findings) =>
    findings.map(decide),
  ).find((finding) => finding.key === key);
  return updated ? { ok: true, finding: toPublic(updated) } : { ok: false, reason: "not_found" };
}
