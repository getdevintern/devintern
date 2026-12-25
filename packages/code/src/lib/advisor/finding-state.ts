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
}

function isMuchWorse(metric: AdvisorMetric, dismissedValue: number | undefined): boolean {
  if (dismissedValue === undefined || metric.value === dismissedValue) return false;
  return metric.lowerIsBetter
    ? metric.value >= dismissedValue * REOPEN_FACTOR - EPSILON
    : metric.value <= dismissedValue / REOPEN_FACTOR + EPSILON;
}

function seenAgain(draft: FindingDraft, prior: StoredFinding, now: number): StoredFinding {
  const seen = { ...draft, firstSeenAt: prior.firstSeenAt, lastSeenAt: now };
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
 * Merge an evaluation into the stored findings: a reported finding is open
 * unless it stays dismissed, and an open one its check no longer reports is
 * resolved.
 */
export function mergeFindings(
  evaluated: EvaluatedChecks,
  stored: readonly StoredFinding[],
  now: number,
): StoredFinding[] {
  const priorByKey = new Map(stored.map((finding) => [finding.key, finding]));
  const merged = evaluated.drafts.map((draft): StoredFinding => {
    const prior = priorByKey.get(draft.key);
    return prior
      ? seenAgain(draft, prior, now)
      : { ...draft, status: "open", firstSeenAt: now, lastSeenAt: now };
  });
  const reported = new Set(evaluated.drafts.map((draft) => draft.key));
  for (const finding of stored) {
    if (reported.has(finding.key)) continue;
    const resolves = finding.status === "open" && !evaluated.unknownChecks.has(finding.check);
    merged.push(resolves ? { ...finding, status: "resolved" } : finding);
  }
  return merged;
}
