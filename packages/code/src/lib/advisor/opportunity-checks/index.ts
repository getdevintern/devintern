/**
 * Every opportunity check, in the order they are listed after the packs.
 *
 * There is none for a tracker query that matches nothing: the worker stores
 * when a query last ran, but neither how many tickets matched nor whether later
 * polls failed, so "nothing to do" and "cannot poll" look the same.
 */

import { autoMerge } from "./auto-merge";
import type { OpportunityCheck } from "./check";
import { ciRepair } from "./ci-repair";
import { prLimit } from "./pr-limit";
import { quietRepo } from "./quiet-repo";
import { repeatedTask } from "./repeated-task";
import { sentryUnmonitored } from "./sentry-unmonitored";

export const OPPORTUNITY_CHECKS: readonly OpportunityCheck[] = [
  prLimit,
  ciRepair,
  autoMerge,
  sentryUnmonitored,
  repeatedTask,
  quietRepo,
];
