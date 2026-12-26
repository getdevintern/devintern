/** A person's decision about anything the advisor lists: a finding or an opportunity. */

import { setFindingStatus } from "./evaluate";
import type { AdvisorTarget, FindingAction } from "./evaluate";
import { setOpportunityStatus } from "./opportunities";
import { OPPORTUNITY_CHECKS } from "./opportunity-checks/index";
import { opportunityCheckId } from "./opportunity-state";
import type { AdvisorFinding, AdvisorOpportunity } from "./types";

export type AdvisorStatusChange =
  | { ok: true; finding: AdvisorFinding }
  | { ok: true; opportunity: AdvisorOpportunity }
  /** `not_a_problem`: an opportunity cannot be marked as fixed. */
  | { ok: false; reason: "not_found" | "resolved" | "not_a_problem" };

/** Dismiss, mark as fixed, or reopen the finding or opportunity with this key. */
export function setAdvisorStatus(
  target: AdvisorTarget,
  key: string,
  action: FindingAction,
): AdvisorStatusChange {
  const finding = setFindingStatus(target, key, action);
  if (finding.ok || finding.reason !== "not_found" || !isOpportunityKey(key)) return finding;
  if (action.status === "fixed") return { ok: false, reason: "not_a_problem" };
  return setOpportunityStatus(target, key, action);
}

/** Whether `key` has the form of an opportunity's key. */
export function isOpportunityKey(key: string): boolean {
  const id = opportunityCheckId(key);
  return id === "pack" || OPPORTUNITY_CHECKS.some((check) => check.id === id);
}
