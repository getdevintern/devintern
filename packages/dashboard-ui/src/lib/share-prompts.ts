/**
 * When the Overview nudges the user to share a card: a weekly "Your week"
 * card, and one-time prompts for milestones, a best week, or a week the agent
 * mostly worked while the user was offline. Pure, so the thresholds, the
 * once-only rule, and the priority order are unit-tested; the Overview panel
 * only renders the pick.
 */

import type { StatsResponse } from "@/lib/api";
import { agentTimeSplit, defaultKind, formatCardHours, shippedSummary } from "@/lib/share-card";
import type { ShareCardKind, ShareWindow, WorkingHours } from "@/lib/share-card";

type Stats = NonNullable<StatsResponse["stats"]>;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** The weekly card shows once the last 7 days merged at least this many agent PRs… */
export const WEEKLY_CARD_MIN_MERGED_PRS = 5;
/** …or logged at least this many agent hours. */
export const WEEKLY_CARD_MIN_AGENT_HOURS = 10;

/** All-time merged agent PRs that earn a prompt. */
export const MERGED_PR_MILESTONES = [10, 50, 100, 250, 500, 1000] as const;
/** All-time agent hours that earn a prompt. */
export const AGENT_HOUR_MILESTONES = [100, 500, 1000] as const;

/** Earlier weeks of history a best week needs before it counts. */
export const BEST_WEEK_MIN_HISTORY_WEEKS = 4;

/** Share of the week's agent time outside working hours that earns a prompt… */
export const OFFLINE_WEEK_MIN_SHARE = 0.6;
/** …given at least this many agent hours that week. */
export const OFFLINE_WEEK_MIN_AGENT_HOURS = 10;

export type SharePromptKind = "milestone-prs" | "milestone-hours" | "best-week" | "offline-week";

/** What the Overview slot can show, highest priority first. */
export interface SharePrompt {
  /** Stable id, remembered so each prompt fires once. */
  id: string;
  kind: SharePromptKind | "weekly";
  message: string;
  card: ShareCardKind;
  window: ShareWindow;
}

/** Remembered in `localStorage` between visits. */
export interface SharePromptState {
  /** ISO week the user dismissed the slot in; nothing shows again that week. */
  dismissedWeek: string | null;
  /** Prompt ids that have been shown, so none fires twice. */
  seen: string[];
  /** The prompt shown this week, kept until the week ends or it is dismissed. */
  active: { week: string; id: string } | null;
}

export const EMPTY_PROMPT_STATE: SharePromptState = { dismissedWeek: null, seen: [], active: null };

/** ISO 8601 week of a local date, e.g. "2026-W49". */
export function isoWeekKey(now: number): string {
  const local = new Date(now);
  // Thursday of this week decides the ISO year.
  const date = new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()));
  const weekday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - weekday + 3);
  const year = date.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstWeekday = (new Date(firstThursday).getUTCDay() + 6) % 7;
  const week =
    1 + Math.round((date.getTime() - (firstThursday - (firstWeekday - 3) * DAY_MS)) / WEEK_MS);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Merged agent PRs, from `shipped` or the older top-level count. */
function mergedPrs(stats: Stats): number {
  return stats.shipped?.mergedPrs ?? stats.mergedPrs ?? 0;
}

function agentMs(stats: Stats): number {
  let total = 0;
  for (const cell of stats.activity?.cells ?? []) {
    if (cell.busyMs > 0) total += cell.busyMs;
  }
  return total;
}

/** Highest milestone in `steps` crossed by going from `before` to `after`. */
function crossedMilestone(steps: readonly number[], before: number, after: number): number | null {
  let hit: number | null = null;
  for (const step of steps) {
    if (before < step && after >= step) hit = step;
  }
  return hit;
}

function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n.toLocaleString("en-US")}${suffix}`;
}

/** Monday 00:00 UTC of the week holding `time`, matching the worker's week buckets. */
function utcWeekStart(time: number): number {
  const date = new Date(time);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return day - ((date.getUTCDay() + 6) % 7) * DAY_MS;
}

function parseWeek(weekStart: string): number {
  return Date.parse(`${weekStart}T00:00:00Z`);
}

/**
 * Merged PRs of the last full week when it beats every earlier week, given
 * enough history; null otherwise. Weeks without merges may be missing from
 * the list, so history is measured from the first week on record.
 */
export function bestWeek(
  stats: Stats,
  now: number,
): { weekStart: string; mergedPrs: number } | null {
  const weeks = stats.shipped
    ? stats.shipped.perWeek.map((week) => ({ weekStart: week.weekStart, count: week.mergedPrs }))
    : (stats.mergedPrsPerWeek ?? []);
  const lastFull = utcWeekStart(now) - WEEK_MS;
  const first = weeks.reduce(
    (min, week) => Math.min(min, parseWeek(week.weekStart)),
    Number.POSITIVE_INFINITY,
  );
  if (
    !Number.isFinite(first) ||
    Math.round((lastFull - first) / WEEK_MS) < BEST_WEEK_MIN_HISTORY_WEEKS
  ) {
    return null;
  }
  let last = 0;
  let earlierMax = 0;
  for (const week of weeks) {
    const start = parseWeek(week.weekStart);
    if (start === lastFull) last += week.count;
    else if (start < lastFull) earlierMax = Math.max(earlierMax, week.count);
  }
  if (last <= 0 || last <= earlierMax) return null;
  return { weekStart: new Date(lastFull).toISOString().slice(0, 10), mergedPrs: last };
}

export interface SharePromptInput {
  /** `/api/stats?window=7d` in the viewer's timezone. */
  week: Stats | null;
  /** `/api/stats?window=all`. */
  allTime: Stats | null;
  workingHours: WorkingHours;
  now: number;
}

/**
 * Every prompt the data supports right now, highest priority first. A
 * milestone counts only when the last 7 days crossed it, so "just got its
 * 100th PR merged" stays true for users who passed it long ago.
 */
export function sharePromptCandidates({
  week,
  allTime,
  workingHours,
  now,
}: SharePromptInput): SharePrompt[] {
  const prompts: SharePrompt[] = [];
  const weekKey = isoWeekKey(now);

  if (week && allTime) {
    const prsAll = mergedPrs(allTime);
    const prs = crossedMilestone(MERGED_PR_MILESTONES, prsAll - mergedPrs(week), prsAll);
    if (prs !== null) {
      prompts.push({
        id: `milestone-prs:${prs}`,
        kind: "milestone-prs",
        message: `Your AI intern just got its ${ordinal(prs)} PR merged.`,
        card: "shipped",
        window: "all",
      });
    }
    const hoursAll = agentMs(allTime) / HOUR_MS;
    const hours = crossedMilestone(
      AGENT_HOUR_MILESTONES,
      hoursAll - agentMs(week) / HOUR_MS,
      hoursAll,
    );
    if (hours !== null) {
      prompts.push({
        id: `milestone-hours:${hours}`,
        kind: "milestone-hours",
        message: `Your AI intern just passed ${hours.toLocaleString("en-US")} hours of work.`,
        card: "agent-time",
        window: "all",
      });
    }
  }

  // The card opens on the rolling last 7 days, not the calendar week `bestWeek`
  // scores, so offer it only while those 7 days still hold at least the best
  // week's merges, and quote the count the card will show.
  const best = allTime ? bestWeek(allTime, now) : null;
  const weekPrs = week ? mergedPrs(week) : 0;
  if (best && weekPrs >= best.mergedPrs) {
    prompts.push({
      id: `best-week:${best.weekStart}`,
      kind: "best-week",
      message: `Best week yet: ${weekPrs.toLocaleString("en-US")} PRs merged.`,
      card: "shipped",
      window: "7d",
    });
  }

  if (week?.activity) {
    const split = agentTimeSplit(week.activity, workingHours);
    if (
      split.offlineShare > OFFLINE_WEEK_MIN_SHARE &&
      split.totalMs >= OFFLINE_WEEK_MIN_AGENT_HOURS * HOUR_MS
    ) {
      prompts.push({
        id: `offline-week:${weekKey}`,
        kind: "offline-week",
        message: `It worked ${formatCardHours(split.offlineMs)} while you were offline this week.`,
        card: "agent-time",
        window: "7d",
      });
    }
  }

  if (week && weeklyCardEligible(week)) {
    const split = week.activity ? agentTimeSplit(week.activity, workingHours) : null;
    prompts.push({
      id: `weekly:${weekKey}`,
      kind: "weekly",
      message: "Your week",
      // The same card the share dialog would open on.
      card: defaultKind(shippedSummary(week), split) ?? "shipped",
      window: "7d",
    });
  }
  return prompts;
}

/** Whether the last 7 days have enough to put on a weekly card. */
export function weeklyCardEligible(week: Stats): boolean {
  return (
    mergedPrs(week) >= WEEKLY_CARD_MIN_MERGED_PRS ||
    agentMs(week) >= WEEKLY_CARD_MIN_AGENT_HOURS * HOUR_MS
  );
}

/**
 * The prompt to show this week, and the state to remember. At most one prompt
 * per week: once one is shown it stays until dismissed or the week ends, and
 * dismissing hides the slot until the next ISO week. The weekly card is the
 * fallback and is not remembered as seen.
 */
export function pickSharePrompt(
  candidates: SharePrompt[],
  state: SharePromptState,
  now: number,
): { prompt: SharePrompt | null; state: SharePromptState } {
  const week = isoWeekKey(now);
  if (state.dismissedWeek === week) return { prompt: null, state };
  const weekly = candidates.find((candidate) => candidate.kind === "weekly") ?? null;

  if (state.active?.week === week) {
    const active = candidates.find((candidate) => candidate.id === state.active?.id);
    return { prompt: active ?? weekly, state };
  }

  const seen = new Set(state.seen);
  const next = candidates.find(
    (candidate) => candidate.kind !== "weekly" && !seen.has(candidate.id),
  );
  if (!next) return { prompt: weekly, state };
  seen.add(next.id);
  // A crossed milestone retires the smaller ones of its kind too.
  if (next.kind === "milestone-prs") {
    const value = Number(next.id.split(":")[1]);
    for (const step of MERGED_PR_MILESTONES) if (step <= value) seen.add(`milestone-prs:${step}`);
  }
  if (next.kind === "milestone-hours") {
    const value = Number(next.id.split(":")[1]);
    for (const step of AGENT_HOUR_MILESTONES)
      if (step <= value) seen.add(`milestone-hours:${step}`);
  }
  return {
    prompt: next,
    state: { ...state, seen: [...seen], active: { week, id: next.id } },
  };
}

/** Hide the slot until the next ISO week. */
export function dismissSharePrompt(state: SharePromptState, now: number): SharePromptState {
  return { ...state, dismissedWeek: isoWeekKey(now) };
}

const PROMPT_STATE_KEY = "devintern.shareCard.prompts";
/** Ids kept at most; old ones only matter for milestones, which are few. */
const MAX_SEEN = 100;

/** Saved prompt state; blocked or corrupt storage reads as nothing dismissed or seen. */
export function readPromptState(storage: Storage | undefined): SharePromptState {
  try {
    const raw = storage?.getItem(PROMPT_STATE_KEY);
    if (!raw) return EMPTY_PROMPT_STATE;
    const parsed = JSON.parse(raw) as Partial<SharePromptState> | null;
    if (!parsed || typeof parsed !== "object") return EMPTY_PROMPT_STATE;
    const active = parsed.active;
    return {
      dismissedWeek: typeof parsed.dismissedWeek === "string" ? parsed.dismissedWeek : null,
      seen: Array.isArray(parsed.seen)
        ? parsed.seen.filter((id): id is string => typeof id === "string")
        : [],
      active:
        active && typeof active.week === "string" && typeof active.id === "string"
          ? { week: active.week, id: active.id }
          : null,
    };
  } catch {
    return EMPTY_PROMPT_STATE;
  }
}

export function savePromptState(storage: Storage | undefined, state: SharePromptState): void {
  try {
    storage?.setItem(
      PROMPT_STATE_KEY,
      JSON.stringify({ ...state, seen: state.seen.slice(-MAX_SEEN) }),
    );
  } catch {
    // Not remembered; the prompt may show again next visit.
  }
}
