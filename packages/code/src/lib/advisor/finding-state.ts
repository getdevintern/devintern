/** How a finding's state moves from one evaluation to the next. Pure. */

import type { AdvisorFinding, AdvisorMetric, FindingDraft } from "./types";

/** A dismissed finding opens again once its value is this many times worse. */
const REOPEN_FACTOR = 1.5;
/** Shares are rounded, so exactly 1.5 times must not fail on a float's last digit. */
const EPSILON = 1e-9;

/** A finding as stored, with the value it had when it was dismissed. */
export interface StoredFinding extends AdvisorFinding {
  dismissedValue?: number;
}

export interface EvaluatedChecks {
  drafts: readonly FindingDraft[];
  /** Checks whose data could not be read: their findings keep their state. */
  unknownChecks: ReadonlySet<string>;
  /** Checks with too little data to judge: their dismissed findings stay dismissed. */
  skippedChecks: ReadonlySet<string>;
  /** The same for single findings, when their check could judge others. */
  unjudgedKeys: ReadonlySet<string>;
  /** Findings judged only by runs after they were marked as fixed, by key. */
  judgedAfter: ReadonlyMap<string, LaterRuns>;
}

/** What a finding marked as fixed was judged by. */
export interface LaterRuns {
  /** The `fixedAt` the evaluation used. */
  fixedAt: number;
  laterRuns: number;
}

/** The finding as if it had never been marked as fixed. */
export function withoutFix(finding: StoredFinding): StoredFinding {
  const { fixedAt: _fixedAt, laterRuns: _laterRuns, ...rest } = finding;
  return rest;
}

/** The finding a person marks as fixed at `now`. Its return will be a new occurrence. */
export function markFixed(finding: StoredFinding, now: number): StoredFinding {
  const { dismissedValue: _value, dismissedReason: _reason, openedAt: _opened, ...rest } = finding;
  return { ...rest, status: "fixed", fixedAt: now, laterRuns: 0 };
}

function isMuchWorse(metric: AdvisorMetric, dismissedValue: number | undefined): boolean {
  if (dismissedValue === undefined || metric.value === dismissedValue) return false;
  // A share cannot grow past 1, so its highest value counts as much worse too.
  return metric.lowerIsBetter
    ? metric.value >= Math.min(dismissedValue * REOPEN_FACTOR, metric.max ?? Infinity) - EPSILON
    : metric.value <= dismissedValue / REOPEN_FACTOR + EPSILON;
}

function seenAgain(draft: FindingDraft, prior: StoredFinding, now: number): StoredFinding {
  const seen = {
    ...draft,
    firstSeenAt: prior.firstSeenAt,
    ...(prior.openedAt === undefined ? {} : { openedAt: prior.openedAt }),
    lastSeenAt: now,
    ...(prior.fixedAt === undefined ? {} : { fixedAt: prior.fixedAt }),
  };
  if (prior.status === "dismissed" && !isMuchWorse(draft.metric, prior.dismissedValue)) {
    return {
      ...seen,
      status: "dismissed",
      dismissedValue: prior.dismissedValue,
      ...(prior.dismissedReason ? { dismissedReason: prior.dismissedReason } : {}),
    };
  }
  return { ...seen, status: "open" };
}

/**
 * A finding its check did not report: resolved, unless the check could not tell.
 * That ends a dismissal too, so the problem opens again if it comes back.
 */
function notSeen(prior: StoredFinding, evaluated: EvaluatedChecks): StoredFinding {
  if (evaluated.unknownChecks.has(prior.check)) return prior;
  const tooLittleData =
    evaluated.skippedChecks.has(prior.check) || evaluated.unjudgedKeys.has(prior.key);
  if (prior.status === "dismissed" && tooLittleData) return prior;
  if (prior.status === "fixed" && tooLittleData) {
    return { ...prior, laterRuns: evaluated.judgedAfter.get(prior.key)?.laterRuns ?? 0 };
  }
  const {
    dismissedValue: _value,
    dismissedReason: _reason,
    openedAt: _opened,
    laterRuns: _laterRuns,
    ...finding
  } = prior;
  return { ...finding, status: "resolved" };
}

/**
 * Merge an evaluation into the stored findings: a reported finding is open
 * unless it stays dismissed, and one its check no longer reports is resolved.
 * One marked as fixed or reopened while the evaluation ran was judged by the
 * wrong runs, so it keeps its state until the next one.
 * One that just opened has no `openedAt`; {@link markOpened} sets it on storing.
 */
export function mergeFindings(
  evaluated: EvaluatedChecks,
  stored: readonly StoredFinding[],
  now: number,
): StoredFinding[] {
  const priorByKey = new Map(stored.map((finding) => [finding.key, finding]));
  const judgedByOtherRuns = ({ key, fixedAt }: StoredFinding) =>
    fixedAt !== evaluated.judgedAfter.get(key)?.fixedAt;
  const merged = evaluated.drafts.map((draft): StoredFinding => {
    const prior = priorByKey.get(draft.key);
    if (prior && judgedByOtherRuns(prior)) return prior;
    return prior
      ? seenAgain(draft, prior, now)
      : { ...draft, status: "open", firstSeenAt: now, lastSeenAt: now };
  });
  const reported = new Set(evaluated.drafts.map((draft) => draft.key));
  for (const finding of stored) {
    if (reported.has(finding.key)) continue;
    merged.push(judgedByOtherRuns(finding) ? finding : notSeen(finding, evaluated));
  }
  return merged;
}

/** Date the findings that opened with this evaluation. Only for ones being stored. */
export function markOpened(findings: readonly StoredFinding[], now: number): StoredFinding[] {
  return findings.map((finding) =>
    finding.status === "open" && finding.openedAt === undefined
      ? { ...finding, openedAt: now }
      : finding,
  );
}
