/**
 * A scheduled job that does not run: an occurrence failed to start and nothing
 * succeeded since, or nothing started for more than two intervals. Usage-limit
 * deferrals and overlaps with a run still going are not misses.
 */

import { CronExpressionParser } from "cron-parser";

import type { CronOrIntervalSchedule } from "../../automation/config";
import { findingSubject, runEvidence } from "../check";
import type { AdvisorCheck } from "../check";
import { isStartFailure } from "../data";
import type { AdvisorData, AdvisorRun, AdvisorSchedule, ScheduleState } from "../data";
import { MAX_EVIDENCE } from "../types";
import type { FindingDraft } from "../types";

const CHECK = "schedule-missed";
/** Intervals a schedule must be known for, and may stay silent for. */
const INTERVALS = 2;

/** Start of the last {@link INTERVALS} whole intervals before `now`. */
function silenceLimit(schedule: CronOrIntervalSchedule, now: number): number {
  if (schedule.intervalMs) return now - INTERVALS * schedule.intervalMs;
  const cron = CronExpressionParser.parse(schedule.cron ?? "", { currentDate: new Date(now) });
  let at = now;
  for (let i = 0; i < INTERVALS; i++) at = cron.prev().getTime();
  return at;
}

const scheduleSpec = (schedule: CronOrIntervalSchedule) =>
  schedule.cron ? `cron:${schedule.cron}` : `interval:${schedule.interval}`;

/** Failed starts with no successful run since, newest first. */
function unrecoveredStartFailures(
  schedule: AdvisorSchedule,
  runs: readonly AdvisorRun[],
  state: ScheduleState,
): AdvisorRun[] {
  const lastSuccess = runs.findIndex((run) => run.status === "succeeded");
  const failures = runs.slice(0, lastSuccess < 0 ? undefined : lastSuccess).filter(isStartFailure);
  // A sweep with nothing to estimate records no run, so its start is the evidence.
  return schedule.kind === "estimation"
    ? failures.filter((run) => run.startedAt >= (state.lastStartedAt ?? 0))
    : failures;
}

/**
 * The run a queued catch-up stands in for: the latest one, if it belongs to the
 * last occurrence. An occurrence skipped for a usage limit records no run, so an
 * older failed start is not what its catch-up retries.
 */
function retriedRun(
  runs: readonly AdvisorRun[],
  state: ScheduleState,
  now: number,
): AdvisorRun | undefined {
  if (!state.catchUpPending || (state.nextDueAt ?? 0) <= now) return undefined;
  const latest = runs[0];
  return latest && latest.startedAt >= (state.lastScheduledAt ?? 0) ? latest : undefined;
}

/** When the schedule last showed life, or was legitimately held back. */
function lastActivity(
  runs: readonly AdvisorRun[],
  state: ScheduleState,
  knownSince: number,
): number {
  const latest = runs.reduce(
    (max, run) => Math.max(max, run.startedAt, run.finishedAt ?? 0),
    knownSince,
  );
  return Math.max(latest, state.lastStartedAt ?? 0, state.deferredUntil ?? 0);
}

/** Whether an occurrence is running right now. */
function isActive(runs: readonly AdvisorRun[], state: ScheduleState, now: number): boolean {
  return (state.leaseExpiresAt ?? 0) > now || runs.some((run) => run.status === "in_progress");
}

/** Build the finding from what was missed: failed starts, else silence since `quietSince`. */
function missedFinding(
  schedule: AdvisorSchedule,
  failures: readonly AdvisorRun[],
  silence: { since: number; occurrences: number } | null,
): FindingDraft {
  const label = `${schedule.kind === "estimation" ? "Estimation" : "Automation"} "${schedule.runKey}"`;
  const times = failures.length === 1 ? "1 occurrence" : `${failures.length} occurrences`;
  return {
    key: `${CHECK}:${schedule.id}`,
    check: CHECK,
    severity: "warning",
    title: `${label} is not running on schedule`,
    detail:
      failures.length > 0 || !silence
        ? `${times} failed to start, with no successful run since.`
        : `Nothing has started since ${new Date(silence.since).toISOString()}, more than ${INTERVALS} intervals ago.`,
    metric: {
      name: "missedOccurrences",
      value: Math.max(failures.length, silence?.occurrences ?? 0),
      lowerIsBetter: true,
    },
    evidence: [{ automationId: schedule.id }, ...runEvidence(failures)].slice(0, MAX_EVIDENCE),
    docsPath: "/docs/code/automations#troubleshooting",
  };
}

/** The finding for one schedule, null when it runs, undefined when too little is known. */
function judge(data: AdvisorData, schedule: AdvisorSchedule): FindingDraft | null | undefined {
  const { now } = data;
  const state = data.scheduleState(schedule.id);
  // No row, or a row for the previous schedule: the worker has not taken it up yet.
  if (!state || state.scheduleSpec !== scheduleSpec(schedule.schedule)) return undefined;
  const { runs, firstStartedAt } = data.scheduleHistory(schedule);
  const knownSince =
    state.registeredAt ?? Math.min(firstStartedAt ?? Infinity, state.lastScheduledAt ?? Infinity);
  const limit = silenceLimit(schedule.schedule, now);
  if (knownSince > limit) return undefined;

  const retrying = retriedRun(runs, state, now);
  const failures = unrecoveredStartFailures(schedule, runs, state).filter(
    (run) => run !== retrying,
  );
  // Before starts were recorded, a sweep that found nothing to estimate looks like a miss.
  const startsKnown = schedule.kind === "automation" || state.registeredAt !== undefined;
  const since = lastActivity(runs, state, knownSince);
  const silent = startsKnown && since < limit && !isActive(runs, state, now);
  if (failures.length === 0 && !silent) return startsKnown ? null : undefined;

  const intervalMs = (now - limit) / INTERVALS;
  const occurrences = Math.max(INTERVALS, Math.floor((now - since) / intervalMs));
  return missedFinding(schedule, failures, silent ? { since, occurrences } : null);
}

export const scheduleMissed: AdvisorCheck = {
  id: CHECK,
  nextStep: (finding) =>
    `Check that the worker is running (\`devintern worker status\`) and why "${findingSubject(finding)}" ` +
    "did not start (`devintern worker logs --level warn`).",
  run(data) {
    const schedules = data.schedules();
    if (schedules.length === 0) return { skipped: "no enabled automations or estimations" };
    const results = schedules.map((schedule) => judge(data, schedule));
    if (results.every((result) => result === undefined)) {
      return { skipped: `no schedule has been known for ${INTERVALS} of its intervals` };
    }
    return { findings: results.flatMap((result) => result ?? []) };
  },
};
