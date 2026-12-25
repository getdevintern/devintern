/**
 * The advisor's public shapes: what `GET /api/advisor` and
 * `devintern worker advise --json` return. Later additions are optional fields
 * only, so consumers can rely on everything below.
 */

export type AdvisorSeverity = "info" | "warning";

export const ADVISOR_STATUSES = ["open", "dismissed", "resolved"] as const;
export type AdvisorStatus = (typeof ADVISOR_STATUSES)[number];

/** The number a finding is about. */
export interface AdvisorMetric {
  name: string;
  value: number;
  /** Items behind `value`, when it is a share or a count. */
  count?: number;
  /** Items considered. */
  total?: number;
  lowerIsBetter: boolean;
}

/** A run or a scheduled job (by its dashboard id) that shows the problem. */
export type AdvisorEvidence = { runId: number } | { automationId: string };

/** What a check reports, before the stored state is merged in. */
export interface FindingDraft {
  /** `<check>:<subject>`, stable between evaluations. */
  key: string;
  check: string;
  severity: AdvisorSeverity;
  title: string;
  detail: string;
  metric: AdvisorMetric;
  /** At most {@link MAX_EVIDENCE} items. */
  evidence: AdvisorEvidence[];
  docsPath?: string;
}

/** A finding with its state. Times are epoch milliseconds. */
export interface AdvisorFinding extends FindingDraft {
  status: AdvisorStatus;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Why it was dismissed, when the person gave a reason. */
  dismissedReason?: string;
}

/** A check that could not judge the workspace, and why. */
export interface SkippedCheck {
  check: string;
  reason: string;
}

/** Body of `GET /api/advisor`. */
export interface AdvisorReport {
  evaluatedAt: number;
  windowDays: number;
  findings: AdvisorFinding[];
  skipped: SkippedCheck[];
}

export const MAX_EVIDENCE = 5;
