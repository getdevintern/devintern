/** Advisor findings and reports for the Overview and inbox tests. */

import type { AdvisorFinding, AdvisorResponse } from "@/lib/api-advisor";

export const NOW = 1_800_000_000_000;
export const DAY = 86_400_000;

export function finding(overrides: Partial<AdvisorFinding> = {}): AdvisorFinding {
  return {
    key: "ci-fix-no-change:all",
    check: "ci-fix-no-change",
    severity: "warning",
    status: "open",
    title: "CI repair often changes nothing",
    detail: "19 of 75 CI repair runs in 30 days made no changes.",
    evidence: [{ runId: 3194 }, { runId: 3101 }],
    docsPath: "/docs/code/pr-follow-up",
    firstSeenAt: NOW - 60 * DAY,
    openedAt: NOW - 6 * DAY,
    lastSeenAt: NOW,
    ...overrides,
  };
}

export const SCHEDULE_FINDING = finding({
  key: "schedule-missed:docs-drift",
  check: "schedule-missed",
  title: 'Automation "docs-drift" is not running on schedule',
  detail: "2 occurrences failed to start, with no successful run since.",
  evidence: [{ automationId: "docs-drift" }],
});

export const INFO_FINDING = finding({
  key: "automation-no-result:retro",
  check: "automation-no-result",
  severity: "info",
  title: 'Automation "retro" has produced nothing to act on',
});

export const DISMISSED_FINDING = finding({
  key: "automation-no-result:weekly-audit",
  check: "automation-no-result",
  severity: "info",
  status: "dismissed",
  title: 'Automation "weekly-audit" has produced nothing to act on',
  dismissedReason: "Quiet by design",
});

export const FIXED_FINDING = finding({
  key: "recurring-failure:internal-push",
  check: "recurring-failure",
  status: "fixed",
  title: 'Runs keep ending at "push"',
  openedAt: undefined,
  fixedAt: NOW - 2 * DAY,
  laterRuns: 3,
});

export const RESOLVED_FINDING = finding({
  key: "verify-loops:all",
  check: "verify-loops",
  status: "resolved",
  title: "Tasks often need many verify rounds",
});

export function report(overrides: Partial<AdvisorResponse> = {}): AdvisorResponse {
  return {
    evaluatedAt: NOW,
    windowDays: 30,
    checkCount: 7,
    findings: [],
    skipped: [],
    ...overrides,
  };
}
