/**
 * The advisor's public shapes: what `GET /api/advisor` and
 * `devintern worker advise --json` return. Later additions are optional fields
 * only, so consumers can rely on everything below.
 */

import type { RunStatus } from "../state/run-types";

export type AdvisorSeverity = "info" | "warning";

export const ADVISOR_STATUSES = ["open", "dismissed", "fixed", "resolved"] as const;
/** `fixed`: marked as fixed, with too few later runs to tell. */
export type AdvisorStatus = (typeof ADVISOR_STATUSES)[number];

/** The number a finding is about. */
export interface AdvisorMetric {
  name: string;
  value: number;
  /** Items behind `value`, when it is a share or a count. */
  count?: number;
  /** Items considered. */
  total?: number;
  /** Largest value possible, for a metric that has one (1 for a share). */
  max?: number;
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
  /** First sighting ever, kept when a resolved finding returns. */
  firstSeenAt: number;
  /**
   * Start of the current occurrence: when it was stored as new, or as returned
   * after being resolved. Kept through a dismissal, since the problem continues.
   * Absent while resolved, and fixed, and until a new opening is stored: a read-only
   * evaluation cannot tell how long that has lasted.
   */
  openedAt?: number;
  lastSeenAt: number;
  /** Why it was dismissed, when the person gave a reason. */
  dismissedReason?: string;
  /**
   * When a person marked it as fixed. Whatever its status since, only runs that
   * started later count for it. Reopening clears it.
   */
  fixedAt?: number;
  /** Runs since `fixedAt` its check can judge by; only while the status is `fixed`. */
  laterRuns?: number;
}

/** A check that could not judge the workspace, or one subject of it, and why. */
export interface SkippedCheck {
  check: string;
  /** Key the finding would have, when the check judged others but not this one. */
  key?: string;
  reason: string;
}

export const OPPORTUNITY_STATUSES = ["open", "dismissed", "resolved"] as const;
/** `resolved`: what it suggests is in place, or its evidence is gone. */
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];

/** What a person can do about an opportunity. Consumers show an unknown kind without a button. */
export type OpportunityAction =
  | {
      kind: "add_pack";
      packId: string;
      /** Id to install the pack under, when its own is taken in this workspace. */
      automationId?: string;
    }
  | { kind: "open_docs" }
  | {
      /** A change of `workspace.toml`; see `config-change.ts`. */
      kind: "config_change";
      /** Where the lines go: `[workspace]`, or `[[repos]] "<name>"`. */
      section: string;
      /** `key = value`, as they stand in the file afterwards. */
      lines: string[];
      /** Every repository the change affects. */
      repos: string[];
    };

/** Something a repository could gain from, before the stored state is merged in. */
export interface OpportunityDraft {
  /** `pack:<packId>:<repo>` for a pack, `feature:<name>` for a worker feature, else `<check>:<subject>`; stable between evaluations. */
  key: string;
  /** The first one, when `action.repos` names more. */
  repo: string;
  title: string;
  /** Names the evidence: files of the repository, or recorded runs and tasks. */
  detail: string;
  action: OpportunityAction;
  /** What the worker host needs for it. */
  requires?: string[];
  docsPath?: string;
}

/** An opportunity with its state. Not a problem: it has no severity and raises no notice. */
export interface AdvisorOpportunity extends OpportunityDraft {
  status: OpportunityStatus;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Why it was dismissed, when the person gave a reason. */
  dismissedReason?: string;
  /** Latest trial of the suggested pack in this repository. Not stored. */
  latestTrial?: { runId: number; status: RunStatus; startedAt: number };
}

/**
 * What an automation added from a pack delivered since then. Counts only, by
 * the rules of the Statistics page. Neither a problem nor a suggestion.
 */
export interface AutomationResult {
  /** `automation-result:<automationId>`. */
  key: string;
  status: "open" | "dismissed";
  automationId: string;
  packId: string;
  repo?: string;
  /** `Docs drift on web-app`. */
  title: string;
  /** `3 PRs merged, 1 open`. */
  detail: string;
  /** Install time; earlier runs do not count. */
  addedAt: number;
  runs: number;
  /** Of `runs`, those that ended. */
  finishedRuns: number;
  failed: number;
  /** Distinct PRs of the runs; some can be neither merged nor open. */
  prs: number;
  mergedPrs: number;
  openPrs: number;
  /** Ad-hoc tasks the runs delegated. */
  tasks: number;
  /** Why it was dismissed, when the person gave a reason. */
  dismissedReason?: string;
}

/** Body of `GET /api/advisor`. */
export interface AdvisorReport {
  evaluatedAt: number;
  windowDays: number;
  findings: AdvisorFinding[];
  skipped: SkippedCheck[];
  /** Checks there are, so "every check was skipped" differs from "nothing found". */
  checkCount?: number;
  /** Set when there is no worker database yet, so no check was evaluated. */
  notEvaluated?: true;
  /**
   * At most {@link MAX_SHOWN_OPPORTUNITIES} open ones; absent when they could
   * not be evaluated.
   */
  opportunities?: AdvisorOpportunity[];
  /** Open opportunities over that limit. */
  moreOpportunities?: number;
  /**
   * At most {@link MAX_SHOWN_RESULTS} open ones, newest install first; absent
   * when they could not be counted.
   */
  results?: AutomationResult[];
}

export const MAX_EVIDENCE = 5;
export const MAX_SHOWN_OPPORTUNITIES = 3;
export const MAX_SHOWN_RESULTS = 3;
