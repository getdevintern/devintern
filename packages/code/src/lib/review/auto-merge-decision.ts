/**
 * What an auto-merge gate works on and answers with: the context of one
 * evaluation, and the decision to merge or to stop (with what the status
 * comment should explain).
 */

import type { PullRequestInfo } from "../code-host/github/reviews-types";
import type { LeftOpenReason } from "./auto-merge-comment";
import type { AutoMergeGitHub, AutoMergeOptions, AutoMergeOutcome } from "./auto-merge-types";
import type { CiChecksProblem } from "./ci-checks";

/** Context shared by the gate helpers for one evaluation. */
export interface GateContext {
  options: AutoMergeOptions;
  github: AutoMergeGitHub;
  baseRepo: string;
  prNumber: number;
  pr: PullRequestInfo;
  /** Set when the review saw an operator-requested task (named in the status comment). */
  operatorTaskKey?: string;
}

/** Outcome of gates 1 and 2: merge (with why) or stop (with a result). */
export type MergeDecision =
  | { kind: "merge"; reason: string; viaReview: boolean; reviewed: boolean }
  | {
      kind: "stop";
      outcome: AutoMergeOutcome;
      message: string;
      reviewed: boolean;
      /** Set when the PR is left open: what its status comment explains. */
      leftOpen?: LeftOpenReason;
      /** Waiting on CI checks (see `AutoMergeResult.ciWait`). */
      ciWait?: boolean;
      /** With `ciWait`: the CI problem. */
      ciWaitProblem?: CiChecksProblem;
    };

export const stop = (
  outcome: AutoMergeOutcome,
  message: string,
  reviewed = false,
): MergeDecision => ({
  kind: "stop",
  outcome,
  message,
  reviewed,
});

export type StopDecision = Extract<MergeDecision, { kind: "stop" }>;

/** A rejection: the PR stays open, and its status comment says why. */
export const leaveOpen = (
  message: string,
  leftOpen: LeftOpenReason,
  reviewed = false,
): StopDecision => ({
  kind: "stop",
  outcome: "rejected",
  message,
  reviewed,
  leftOpen,
});
