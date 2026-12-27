/**
 * The same kind of failure across several tasks. Left out: usage limits, clean
 * worker stops, runs whose work succeeded later, auto-merge holds (a decision,
 * not a failure; see `review-hold`), runs the agent reported as blocked whose
 * PR merged anyway, and CI repairs that changed nothing (`ci-fix-no-change`
 * measures those). A group of only CI repairs is named as
 * such, because they record the stage of the `address-review` command they reuse.
 */

import { isBlockedOutcomeReason } from "../../agent/implementation-outcome";
import { CI_FIX_NO_CHANGES_REASON } from "../../review/ci-fix-no-changes-error";
import { findingSubject, runEvidence, sampleNeeded } from "../check";
import type { AdvisorCheck } from "../check";
import { isSettled } from "../data";
import type { AdvisorData, AdvisorRun } from "../data";
import { commonCause } from "../failure-cause";
import type { FindingDraft } from "../types";

const CHECK = "recurring-failure";
const WINDOW_DAYS = 14;
const MIN_RUNS = 5;
const MIN_TASKS = 3;

/** Deferred runs carry no class; this catches a limit that ended a run for good. */
const USAGE_LIMIT = /\busage[ -]limit/i;

function repoName(repo: string | undefined): string {
  return repo?.split("/").pop()?.toLowerCase() ?? "";
}

/**
 * The work a run belongs to. All occurrences of one automation are one task:
 * their run keys differ, but the job is the same. Undefined when the run names
 * nothing, so it cannot count as a different task.
 */
function taskOf(run: AdvisorRun): string | undefined {
  if (run.automationId) {
    return `${run.origin === "estimate" ? "estimation" : "automation"}:${run.automationId}`;
  }
  if (run.taskKey) return `task:${repoName(run.repo)}:${run.taskKey}`;
  if (run.prNumber !== undefined) return `pr:${repoName(run.repo)}:${run.prNumber}`;
  return undefined;
}

/** A PR's CI fix does not settle its failed review reply, so follow-ups match by origin. */
function workOf(run: AdvisorRun, task: string): string {
  return task.startsWith("pr:") ? `${run.origin}:${task}` : task;
}

/** The recorded reason can carry a `<stage>: ` prefix. */
function isNoChangeCiRepair(run: AdvisorRun): boolean {
  return run.origin === "ci_fix" && (run.reason?.includes(CI_FIX_NO_CHANGES_REASON) ?? false);
}

function countsAsFailure(run: AdvisorRun): boolean {
  return (
    run.status !== "succeeded" &&
    run.outcomeClass !== undefined &&
    run.failureStage !== undefined &&
    !(run.origin === "auto_merge" && run.outcomeClass === "review_hold") &&
    !isNoChangeCiRepair(run) &&
    !USAGE_LIMIT.test(run.reason ?? "")
  );
}

function reportedBlocked(run: AdvisorRun): boolean {
  return run.status === "escalated" && isBlockedOutcomeReason(run.reason);
}

const settledRuns = (data: AdvisorData) => data.runs(WINDOW_DAYS).filter(isSettled);

export const recurringFailure: AdvisorCheck = {
  id: CHECK,
  nextStep: (finding) =>
    findingSubject(finding).startsWith("internal-")
      ? "Open one of the runs (`devintern worker runs show <id>`); if DevIntern itself is at fault, file it with `devintern report`."
      : "Open the runs (`devintern worker runs show <id>`) and fix the cause they share.",
  countRuns: (data) => settledRuns(data).length,
  run(data) {
    data.requireColumns("runs", ["outcome_class", "failure_stage"]);
    const runs = settledRuns(data);
    if (runs.length < MIN_RUNS) {
      return { skipped: `${sampleNeeded(runs.length, MIN_RUNS)} in ${WINDOW_DAYS} days` };
    }
    const groups = new Map<string, { runs: AdvisorRun[]; tasks: Set<string> }>();
    const succeededLater = new Set<string>();
    const mergedPrs = data.mergedPrUrls(runs.filter(reportedBlocked));
    // Newest first, so a success is seen before the failures it superseded.
    for (const run of runs) {
      const task = taskOf(run);
      if (!task) continue;
      const work = workOf(run, task);
      if (run.status === "succeeded") succeededLater.add(work);
      if (!countsAsFailure(run) || succeededLater.has(work)) continue;
      if (reportedBlocked(run) && run.prUrl && mergedPrs.has(run.prUrl)) continue;
      const subject = `${run.outcomeClass}-${run.failureStage}`;
      const group = groups.get(subject) ?? { runs: [], tasks: new Set() };
      group.runs.push(run);
      group.tasks.add(task);
      groups.set(subject, group);
    }
    const findings: FindingDraft[] = [];
    for (const [subject, group] of groups) {
      if (group.runs.length < MIN_RUNS || group.tasks.size < MIN_TASKS) continue;
      const { outcomeClass, failureStage } = group.runs[0];
      const cause = commonCause(group.runs);
      const ciRepairsOnly = group.runs.every((run) => run.origin === "ci_fix");
      findings.push({
        key: `${CHECK}:${subject}`,
        check: CHECK,
        severity: "warning",
        title: ciRepairsOnly ? "CI repairs keep failing" : `Runs keep ending at "${failureStage}"`,
        detail:
          `${group.runs.length} ${ciRepairsOnly ? "CI repair runs" : "runs"} of ` +
          `${group.tasks.size} tasks in ${WINDOW_DAYS} days ended at stage "${failureStage}" (${outcomeClass}).` +
          (cause ? ` ${cause}${/[.!?…]$/.test(cause) ? "" : "."}` : ""),
        metric: {
          name: "recurringFailureRuns",
          value: group.runs.length,
          count: group.runs.length,
          total: runs.length,
          lowerIsBetter: true,
        },
        evidence: runEvidence(group.runs),
        docsPath: "/docs/code/dashboard#why-a-run-did-not-succeed",
      });
    }
    return { findings };
  },
};
