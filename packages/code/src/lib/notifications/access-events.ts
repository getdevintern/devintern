/**
 * Worker access notices: the Worker Pilot is about to end, and the worker
 * stopped taking new work.
 *
 * The observer receives every automation access result (at startup and from
 * the access monitor) and emits or resolves. It changes no access rule, and it
 * never throws into the caller: every write runs inside {@link safely}.
 */

import { Database } from "bun:sqlite";

import { configureSqliteConnection } from "../state/sqlite";
import { assertStateDbWritable } from "../state/state-write-guard";
import type { WorkerState } from "../state/worker-state";
import type { AccessCheckResult } from "../worker/startup";
import { agentTimeSplit, formatRecapHours } from "./delivery/recap";
import { recapStatsReader } from "./delivery/recap-stats";
import type { RecapStatsReader } from "./delivery/recap-stats";
import { NotificationEmitter, safely } from "./emitter";

/** How close to its end an active Pilot gets before the notice. */
export const PILOT_NOTICE_WINDOW_MS = 72 * 60 * 60 * 1000;
/** Window of the totals in the Pilot notice: the Pilot's own length. */
const PILOT_STATS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const PILOT_GROUP = "worker_access:pilot";
const PAUSED_GROUP = "worker_access:paused";
/** `worker_meta` key prefix; the Pilot end date follows. */
const PILOT_SENT_PREFIX = "worker_access_pilot_notice:";
const PRICING_URL = "https://devintern.com/pricing";

export interface AccessEventsOptions {
  /** Workspace database holding the notification tables and run stats. */
  dbPath: string;
  /** Remembers which Pilot end date already got its notice. */
  meta: Pick<WorkerState, "getMeta" | "setMeta">;
  /** Zone for the end time, read per notice so config reloads apply. */
  timeZone: () => string;
  now?: () => number;
  /** Overrides the stats source (tests). */
  readStats?: RecapStatsReader;
}

/** `Dec 30, 14:00` in `timeZone`. */
function formatEnd(end: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(end);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("month")} ${part("day")}, ${part("hour")}:${part("minute")}`;
}

/** `3 days`, or hours under a day. */
function formatRemaining(ms: number): string {
  const [count, unit] =
    ms < DAY_MS ? [Math.ceil(ms / HOUR_MS), "hour"] : [Math.ceil(ms / DAY_MS), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** The Pilot totals sentence; empty when there is nothing to report or stats cannot be read. */
function pilotTotals(readStats: RecapStatsReader, timeZone: string): string {
  let totals = "";
  safely("worker-access-stats", () => {
    const stats = readStats(PILOT_STATS_WINDOW_MS, timeZone);
    const merged = stats.shipped?.mergedPrs ?? stats.mergedPrs;
    const agentMs = agentTimeSplit(stats.activity).totalMs;
    const parts: string[] = [];
    if (merged > 0)
      parts.push(`${merged.toLocaleString("en-US")} ${merged === 1 ? "PR" : "PRs"} merged`);
    if (Math.round(agentMs / 60_000) > 0) parts.push(`${formatRecapHours(agentMs)} of agent time`);
    if (parts.length > 0) totals = `In the last 14 days: ${parts.join(" and ")}. `;
  });
  return totals;
}

/**
 * Build the observer for one worker process.
 *
 * @returns Call with each access result; `undefined` is ignored
 */
export function createAccessEvents(
  options: AccessEventsOptions,
): (result: AccessCheckResult | undefined) => void {
  const { dbPath, meta, timeZone } = options;
  const now = options.now ?? Date.now;
  const readStats = options.readStats ?? recapStatsReader(dbPath);
  let denied = false;
  let pauseNotified = false;
  let pilotEndsAt: number | undefined;

  const withEmitter = (work: (emitter: NotificationEmitter) => void): void => {
    assertStateDbWritable(dbPath);
    const db = new Database(dbPath);
    try {
      configureSqliteConnection(db);
      work(new NotificationEmitter(db, now));
    } finally {
      db.close();
    }
  };

  const resolve = (groupKey: string): void => {
    withEmitter((emitter) => emitter.resolve({ kinds: ["worker_access"], groupKey }));
  };

  const observePilot = (result: AccessCheckResult): void => {
    // Not started yet: the activation result that follows carries the end date.
    if (result.trialAvailable) return;
    const end = result.source === "trial" ? Date.parse(result.trialEndsAt ?? "") : Number.NaN;
    pilotEndsAt = Number.isFinite(end) ? end : undefined;
    const remaining = end - now();
    // Paid, on the public-repository tier, or a Pilot that is not near its end.
    if (pilotEndsAt === undefined || remaining > PILOT_NOTICE_WINDOW_MS) {
      resolve(PILOT_GROUP);
      return;
    }
    const sentKey = `${PILOT_SENT_PREFIX}${new Date(end).toISOString()}`;
    if (remaining <= 0 || meta.getMeta(sentKey) !== null) return;
    const zone = timeZone();
    withEmitter((emitter) => {
      emitter.emit({
        kind: "worker_access",
        severity: "high",
        groupKey: PILOT_GROUP,
        subject: "worker:pilot",
        title: `Your Worker Pilot ends in ${formatRemaining(remaining)} (${formatEnd(end, zone)})`,
        // One line: Slack and desktop channels send only the first.
        body:
          `${pilotTotals(readStats, zone)}After the Pilot, private repositories need a Solo or ` +
          "Team license; running jobs finish first. Public repositories can stay on the free " +
          `tier. Add a license: ${PRICING_URL}, then set LICENSE_KEY in the workspace .env.`,
        links: [{ label: "Add a license", url: PRICING_URL }],
      });
      meta.setMeta(sentKey, new Date(now()).toISOString());
    });
  };

  const observeDenial = (result: AccessCheckResult): void => {
    const confirmed = denied || !result.retryable;
    denied = true;
    if (!confirmed) return;
    // A Pilot with time left may come back, so only an ended one drops its notice.
    if (pilotEndsAt === undefined || pilotEndsAt <= now()) resolve(PILOT_GROUP);
    if (pauseNotified) return;
    const message = result.message.trim().replace(/[.!?]?$/, (end) => end || ".");
    withEmitter((emitter) => {
      emitter.emit({
        kind: "worker_access",
        severity: "high",
        groupKey: PAUSED_GROUP,
        subject: "worker:paused",
        title: "The worker is not taking new work",
        body: `${message} Running jobs may finish. Work resumes on its own once access is back.`,
      });
      pauseNotified = true;
    });
  };

  return (result) => {
    if (!result) return;
    safely("worker-access", () => {
      if (!result.valid) {
        observeDenial(result);
        return;
      }
      denied = false;
      pauseNotified = false;
      resolve(PAUSED_GROUP);
      observePilot(result);
    });
  };
}
