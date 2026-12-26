/** An automation whose latest runs all failed, or that fails half the time. */

import { findingSubject, runEvidence, sampleNeeded, share } from "../check";
import type { AdvisorCheck, UnjudgedSubject } from "../check";
import { ADVISOR_WINDOW_DAYS, isSettled } from "../data";
import type { FindingDraft } from "../types";

const CHECK = "automation-failing";
/** This many failures in a row are reported; also the minimum sample. */
const FAILED_IN_A_ROW = 3;
const MIN_RUNS_FOR_SHARE = 5;
const FAILED_SHARE = 0.5;

export const automationFailing: AdvisorCheck = {
  id: CHECK,
  nextStep: (finding) =>
    `Read why the runs failed: \`devintern worker runs --automation ${findingSubject(finding)} --status failed\`.`,
  countRuns: (data, id) => data.automationRuns().get(id)?.filter(isSettled).length ?? 0,
  run(data) {
    const byAutomation = data.automationRuns();
    if (byAutomation.size === 0) return { skipped: "no enabled automations" };
    const findings: FindingDraft[] = [];
    const unjudged: UnjudgedSubject[] = [];
    let largestSample = 0;
    for (const [id, all] of byAutomation) {
      const key = `${CHECK}:${id}`;
      const runs = all.filter(isSettled);
      largestSample = Math.max(largestSample, runs.length);
      if (runs.length < FAILED_IN_A_ROW) {
        unjudged.push({ key, reason: sampleNeeded(runs.length, FAILED_IN_A_ROW) });
        continue;
      }
      const failed = runs.filter((run) => run.status === "failed");
      const streak = runs.slice(0, FAILED_IN_A_ROW).every((run) => run.status === "failed");
      const often =
        runs.length >= MIN_RUNS_FOR_SHARE && failed.length / runs.length >= FAILED_SHARE;
      if (!streak && !often) continue;
      findings.push({
        key,
        check: CHECK,
        severity: "warning",
        title: `Automation "${id}" keeps failing`,
        detail:
          `${failed.length} of ${runs.length} runs in ${ADVISOR_WINDOW_DAYS} days failed` +
          (streak ? `, including the last ${FAILED_IN_A_ROW}.` : "."),
        metric: {
          name: "automationFailedShare",
          value: share(failed.length, runs.length),
          count: failed.length,
          total: runs.length,
          max: 1,
          lowerIsBetter: true,
        },
        evidence: runEvidence(failed),
        docsPath: "/docs/code/automations#troubleshooting",
      });
    }
    return largestSample < FAILED_IN_A_ROW
      ? { skipped: sampleNeeded(largestSample, FAILED_IN_A_ROW) }
      : { findings, unjudged };
  },
};
