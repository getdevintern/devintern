/**
 * The weekly recap: last week's totals in one plain sentence, with a link to
 * the dashboard share card.
 *
 * Totals only. No repository, ticket, or team name ever reaches a recap, the
 * same privacy promise the share card makes, so a recap is safe to forward.
 * The numbers come from the dashboard's own `readStats` for a 7-day window,
 * so they match what the share card shows.
 */

import type { DashboardStats } from "../../observability/dashboard-stats";
import type { RunActivity } from "../../state/run-activity";

/** Recap window: the last 7 days. */
export const RECAP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Default local send time on Monday when the channel has no `digest_time` (09:00). */
export const DEFAULT_RECAP_MINUTES = 9 * 60;
/** Below this much agent time (and nothing shipped) a week is not worth a recap. */
const MIN_AGENT_MS = 60 * 60 * 1000;
/** Offline share that makes the agent-time card the stronger one (as on the dashboard). */
const OFFLINE_HIGHLIGHT_SHARE = 0.5;
/**
 * Working hours for the offline split: Monday to Friday, 09:00 to 18:00 in the
 * notifications timezone. The dashboard's own default; the worker has no
 * working-hours setting of its own.
 */
const WORKING_START_HOUR = 9;
const WORKING_END_HOUR = 18;
/** `RunActivityCell.weekday` of Friday (0 = Monday). */
const LAST_WORKING_WEEKDAY = 4;

/** Share card the recap links to (the dashboard's `#/stats?share=` values). */
export type RecapShareCard = "shipped" | "agent-time";

/** Last week's totals as a channel renders them. */
export interface WeeklyRecapMessage {
  type: "weekly_recap";
  /** Window covered (epoch ms). */
  since: number;
  until: number;
  /** Agent PRs merged in the window. */
  mergedPrs: number;
  /** Of `mergedPrs`, merged by DevIntern's auto-merge. */
  autoMerged: number;
  /** Teammates' PRs DevIntern's auto-merge merged (structured payloads only). */
  teamPrsAutoMerged: number;
  /** Automation runs that produced no PR. */
  automationRuns: number;
  /** Agent time spent running. */
  agentTimeMs: number;
  /** Of `agentTimeMs`, outside Mon–Fri 09–18 local time. */
  offlineTimeMs: number;
  /** `offlineTimeMs / agentTimeMs`, 0–1; 0 without agent time. */
  offlineShare: number;
  /** The recap sentence(s). */
  text: string;
  /** Card the link opens. */
  shareCard: RecapShareCard;
  /** Dashboard deep link that opens the share dialog on that card for 7 days. */
  shareUrl: string;
}

function isWorkingHour(weekday: number, hour: number): boolean {
  return weekday <= LAST_WORKING_WEEKDAY && hour >= WORKING_START_HOUR && hour < WORKING_END_HOUR;
}

/** Agent time and the part of it outside working hours, from activity cells. */
export function agentTimeSplit(activity: RunActivity | undefined): {
  totalMs: number;
  offlineMs: number;
} {
  let totalMs = 0;
  let offlineMs = 0;
  for (const cell of activity?.cells ?? []) {
    if (!(cell.busyMs > 0)) continue;
    totalMs += cell.busyMs;
    if (!isWorkingHour(cell.weekday, cell.hour)) offlineMs += cell.busyMs;
  }
  return { totalMs, offlineMs };
}

/** `40h`, or `45m` under an hour (the share card's format). */
export function formatRecapHours(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60).toLocaleString("en-US")}h`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/**
 * The recap sentence, leaving out every zero part. Example: "Last week your
 * AI intern got 31 PRs merged (18 it merged itself) and ran 12 automations.
 * 40h of agent time, 63% of it while you were offline."
 */
export function recapText(
  totals: Pick<
    WeeklyRecapMessage,
    "mergedPrs" | "autoMerged" | "automationRuns" | "agentTimeMs" | "offlineShare"
  >,
): string {
  const work: string[] = [];
  if (totals.mergedPrs > 0) {
    const self = totals.autoMerged > 0 ? ` (${totals.autoMerged} it merged itself)` : "";
    work.push(`got ${plural(totals.mergedPrs, "PR")} merged${self}`);
  }
  if (totals.automationRuns > 0) work.push(`ran ${plural(totals.automationRuns, "automation")}`);

  const minutes = Math.round(totals.agentTimeMs / 60_000);
  const offlinePercent = Math.round(totals.offlineShare * 100);
  const offline = offlinePercent > 0 ? `, ${offlinePercent}% of it while you were offline` : "";
  const hours = minutes > 0 ? formatRecapHours(totals.agentTimeMs) : "";

  if (work.length === 0) {
    return hours ? `Last week your AI intern put in ${hours} of agent time${offline}.` : "";
  }
  const lead = `Last week your AI intern ${work.join(" and ")}.`;
  return hours ? `${lead} ${hours} of agent time${offline}.` : lead;
}

/**
 * Build the recap from 7-day stats; null for a quiet week (no merged PRs, no
 * automation runs, and under an hour of agent time).
 *
 * @param stats - `readStats` for the last 7 days, activity in the recap timezone
 * @param window - Period covered
 * @param dashboardBase - Link base (no trailing slash)
 */
export function buildWeeklyRecap(
  stats: DashboardStats,
  window: { since: number; until: number },
  dashboardBase: string,
): WeeklyRecapMessage | null {
  const shipped = stats.shipped;
  const mergedPrs = shipped?.mergedPrs ?? stats.mergedPrs;
  const autoMerged = shipped?.autoMerged ?? 0;
  const teamPrsAutoMerged = shipped?.teamPrsAutoMerged ?? 0;
  const automationRuns = shipped?.automationRuns ?? 0;
  const { totalMs, offlineMs } = agentTimeSplit(stats.activity);
  if (mergedPrs === 0 && automationRuns === 0 && totalMs < MIN_AGENT_MS) return null;

  const offlineShare = totalMs > 0 ? offlineMs / totalMs : 0;
  const shippedTotal = shipped?.total ?? mergedPrs;
  const shareCard: RecapShareCard =
    totalMs > 0 && (offlineShare > OFFLINE_HIGHLIGHT_SHARE || shippedTotal === 0)
      ? "agent-time"
      : "shipped";
  const totals = { mergedPrs, autoMerged, automationRuns, agentTimeMs: totalMs, offlineShare };
  return {
    type: "weekly_recap",
    since: window.since,
    until: window.until,
    mergedPrs,
    autoMerged,
    teamPrsAutoMerged,
    automationRuns,
    agentTimeMs: totalMs,
    offlineTimeMs: offlineMs,
    offlineShare,
    text: recapText(totals),
    shareCard,
    shareUrl: `${dashboardBase}/#/stats?share=${shareCard}&window=7d`,
  };
}

/** Plain-text recap headline. */
export function recapHeadline(): string {
  return "DevIntern weekly recap";
}
