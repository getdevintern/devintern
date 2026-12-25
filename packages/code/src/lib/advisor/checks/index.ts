/** Every advisor check, in the order findings of one severity are listed. */

import type { AdvisorCheck } from "../check";
import { automationFailing } from "./automation-failing";
import { automationNoResult } from "./automation-no-result";
import { ciFixNoChange } from "./ci-fix-no-change";
import { recurringFailure } from "./recurring-failure";
import { reviewHold } from "./review-hold";
import { scheduleMissed } from "./schedule-missed";
import { verifyLoops } from "./verify-loops";

export const ADVISOR_CHECKS: readonly AdvisorCheck[] = [
  scheduleMissed,
  automationFailing,
  recurringFailure,
  ciFixNoChange,
  verifyLoops,
  automationNoResult,
  reviewHold,
];
