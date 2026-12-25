/**
 * The same kind of failure across several tasks. Left out: usage limits, clean
 * worker stops, runs whose work succeeded later, and auto-merge holds (a
 * decision, not a failure; see `review-hold`).
 */

import { findingSubject, runEvidence, sampleNeeded } from "../check";
import type { AdvisorCheck } from "../check";
import { isSettled } from "../data";
import type { AdvisorRun } from "../data";
import { endedAtPlanApproval } from "../../task/plan-approval/outcome";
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

function countsAsFailure(run: AdvisorRun): boolean {
  return (
    run.status !== "succeeded" &&
    run.outcomeClass !== undefined &&
    run.failureStage !== undefined &&
    !endedAtPlanApproval(run) &&
    !(run.origin === "auto_merge" && run.outcomeClass === "review_hold") &&
    !USAGE_LIMIT.test(run.reason ?? "")
  );
}

export const recurringFailure: AdvisorCheck = {
  id: CHECK,
  nextStep: (finding) =>
    findingSubject(finding).startsWith("internal-")
      ? "Open one of the runs (`devintern worker runs show <id>`); if DevIntern itself is at fault, file it with `devintern report`."
      : "Open the runs (`devintern worker runs show <id>`) and fix the cause they share.",
  run(data) {
    data.requireColumns("runs", ["outcome_class", "failure_stage"]);
    const runs = data.runs(WINDOW_DAYS).filter(isSettled);
    if (runs.length < MIN_RUNS) {
      return { skipped: `${sampleNeeded(runs.length, MIN_RUNS)} in ${WINDOW_DAYS} days` };
    }
    const groups = new Map<string, { runs: AdvisorRun[]; tasks: Set<string> }>();
    const succeededLater = new Set<string>();
    // Newest first, so a success is seen before the failures it superseded.
    for (const run of runs) {
      const task = taskOf(run);
      if (!task) continue;
      const work = workOf(run, task);
      if (run.status === "succeeded") succeededLater.add(work);
      if (!countsAsFailure(run) || succeededLater.has(work)) continue;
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
      findings.push({
        key: `${CHECK}:${subject}`,
        check: CHECK,
        severity: "warning",
        title: `Runs keep ending at "${failureStage}"`,
        detail:
          `${group.runs.length} runs of ${group.tasks.size} tasks in ${WINDOW_DAYS} days ended ` +
          `at stage "${failureStage}" (${outcomeClass}).`,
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
