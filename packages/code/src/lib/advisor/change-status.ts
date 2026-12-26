/** A person's decision about anything the advisor lists: a finding, an opportunity or a result. */

import { isResultKey, setResultStatus } from "./automation-results";
import { setFindingStatus } from "./evaluate";
import type { AdvisorTarget, FindingAction } from "./evaluate";
import { setOpportunityStatus } from "./opportunities";
import { OPPORTUNITY_CHECKS } from "./opportunity-checks/index";
import { opportunityCheckId } from "./opportunity-state";
import type { AdvisorFinding, AdvisorOpportunity, AutomationResult } from "./types";

export type AdvisorStatusChange =
  | { ok: true; finding: AdvisorFinding }
  | { ok: true; opportunity: AdvisorOpportunity }
  | { ok: true; result: AutomationResult }
  /** `not_a_problem`: only a finding can be marked as fixed. */
  | { ok: false; reason: "not_found" | "resolved" | "not_a_problem" };

/** What a key names, for messages. */
export function advisorNoun(key: string): "finding" | "opportunity" | "result" {
  if (isResultKey(key)) return "result";
  return isOpportunityKey(key) ? "opportunity" : "finding";
}

/** Dismiss, mark as fixed, or reopen the finding, opportunity or result with this key. */
export function setAdvisorStatus(
  target: AdvisorTarget,
  key: string,
  action: FindingAction,
): AdvisorStatusChange {
  if (isResultKey(key)) {
    if (action.status === "fixed") return { ok: false, reason: "not_a_problem" };
    return setResultStatus(target, key, action);
  }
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
