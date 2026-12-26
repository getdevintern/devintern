/**
 * An automation that spends agent time without leaving anything behind: no PR,
 * no delegated task or filed ticket, no suggestion. Only information, because a
 * maintenance job that finds nothing to do is healthy. Every settled run counts,
 * whatever its outcome: a failed or handed-back run spent its agent time too.
 */

import { findingSubject, runEvidence, sampleNeeded } from "../check";
import type { AdvisorCheck, UnjudgedSubject } from "../check";
import { ADVISOR_WINDOW_DAYS, isSettled } from "../data";
import type { FindingDraft } from "../types";

const CHECK = "automation-no-result";
const MIN_RUNS = 8;
const HOUR_MS = 60 * 60 * 1000;
const MIN_AGENT_HOURS = 2;

const hoursNeeded = (hours: number) =>
  sampleNeeded(Math.floor(hours * 10) / 10, MIN_AGENT_HOURS, "agent hours");

export const automationNoResult: AdvisorCheck = {
  id: CHECK,
  nextStep: (finding) =>
    `Read a recent report of "${findingSubject(finding)}" (\`devintern worker runs show <id>\`); ` +
    "if it has nothing left to do, run it less often. If it is meant to stay quiet, dismiss this.",
  countRuns: (data, id) => data.automationRuns().get(id)?.filter(isSettled).length ?? 0,
  run(data) {
    const byAutomation = data.automationRuns();
    if (byAutomation.size === 0) return { skipped: "no enabled automations" };
    const findings: FindingDraft[] = [];
    const unjudged: UnjudgedSubject[] = [];
    let largestSample = 0;
    let mostHours = 0;
    for (const [id, all] of byAutomation) {
      const key = `${CHECK}:${id}`;
      const runs = all.filter(isSettled);
      largestSample = Math.max(largestSample, runs.length);
      if (runs.length < MIN_RUNS) {
        unjudged.push({ key, reason: sampleNeeded(runs.length, MIN_RUNS) });
        continue;
      }
      const times = data.agentTimeMs(runs.map((run) => run.id));
      const agentMs = [...times.values()].reduce((sum, ms) => sum + ms, 0);
      mostHours = Math.max(mostHours, agentMs / HOUR_MS);
      if (agentMs < MIN_AGENT_HOURS * HOUR_MS) {
        unjudged.push({ key, reason: hoursNeeded(agentMs / HOUR_MS) });
        continue;
      }
      const withResult = data.runsWithFollowUpWork(all.map((run) => run.id));
      if (withResult.size > 0 || all.some((run) => run.hasPr)) continue;
      const hours = Math.round((agentMs / HOUR_MS) * 10) / 10;
      findings.push({
        key,
        check: CHECK,
        severity: "info",
        title: `Automation "${id}" has produced nothing to act on`,
        detail:
          `${runs.length} runs and ${hours} hours of agent time in ${ADVISOR_WINDOW_DAYS} days ` +
          "led to no PR, delegated task, or suggestion. A quiet maintenance job can be healthy.",
        metric: {
          name: "agentHoursWithoutResult",
          value: hours,
          count: runs.length,
          lowerIsBetter: true,
        },
        evidence: runEvidence(runs),
        docsPath: "/docs/code/automations#suggestions-from-automation-runs",
      });
    }
    if (largestSample < MIN_RUNS) {
      return { skipped: sampleNeeded(largestSample, MIN_RUNS) };
    }
    if (mostHours < MIN_AGENT_HOURS) {
      return { skipped: hoursNeeded(mostHours) };
    }
    return { findings, unjudged };
  },
};
