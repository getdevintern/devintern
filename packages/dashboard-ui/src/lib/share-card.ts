/**
 * Data model for the Stats share card: turns a stats response into the
 * numbers and copy a card shows. Pure, so the copy rules are unit-tested; the
 * canvas drawing lives in `share-card-render.ts`.
 *
 * Only aggregate counts reach a card. Repo, ticket, and organization names
 * never do, so a shared image cannot leak what the worker was working on.
 */

import type { RunActivity, StatsResponse } from "@/lib/api";

type Stats = NonNullable<StatsResponse["stats"]>;

export type ShareWindow = "7d" | "30d" | "90d" | "all";

export type ShareCardKind = "shipped" | "agent-time";

const WINDOW_KICKER: Record<ShareWindow, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  all: "All time",
};

const WINDOW_PHRASE: Record<ShareWindow, string> = {
  "7d": "in the last 7 days",
  "30d": "in the last 30 days",
  "90d": "in the last 90 days",
  all: "so far",
};

/** One week of shipped work, split by kind. */
export interface ShippedWeek {
  weekStart: string;
  mergedPrs: number;
  teamPrsAutoMerged: number;
  automationRuns: number;
}

/** Everything DevIntern delivered in the window, each unit of work counted once. */
export interface ShippedSummary {
  total: number;
  mergedPrs: number;
  /** Of `mergedPrs`, how many DevIntern merged itself; not added to `total`. */
  autoMerged: number;
  teamPrsAutoMerged: number;
  automationRuns: number;
  weeks: ShippedWeek[];
  /**
   * False when the worker predates the deduplicated `shipped` metric and the
   * total is merged PRs alone.
   */
  complete: boolean;
}

/**
 * Shipped work from `stats.shipped`, or merged PRs alone from workers that
 * predate it (`complete: false`, so copy never claims a breakdown it lacks).
 */
export function shippedSummary(stats: Stats): ShippedSummary {
  const shipped = stats.shipped;
  if (shipped) {
    return {
      total: shipped.total,
      mergedPrs: shipped.mergedPrs,
      autoMerged: shipped.autoMerged,
      teamPrsAutoMerged: shipped.teamPrsAutoMerged,
      automationRuns: shipped.automationRuns,
      weeks: shipped.perWeek.map((week) => ({
        weekStart: week.weekStart,
        mergedPrs: week.mergedPrs,
        teamPrsAutoMerged: week.teamPrsAutoMerged,
        automationRuns: week.automationRuns,
      })),
      complete: true,
    };
  }
  const mergedPrs = stats.mergedPrs ?? 0;
  return {
    total: mergedPrs,
    mergedPrs,
    autoMerged: 0,
    teamPrsAutoMerged: 0,
    automationRuns: 0,
    weeks: (stats.mergedPrsPerWeek ?? []).map((week) => ({
      weekStart: week.weekStart,
      mergedPrs: week.count,
      teamPrsAutoMerged: 0,
      automationRuns: 0,
    })),
    complete: false,
  };
}

/** Working hours the agent-time split is measured against, in the activity's timezone. */
export interface WorkingHours {
  /** First working hour, 0–23. */
  startHour: number;
  /** First hour after work, 1–24; must be greater than `startHour`. */
  endHour: number;
  /** Weekdays worked, 0 = Monday … 6 = Sunday. */
  days: number[];
}

export const DEFAULT_WORKING_HOURS: WorkingHours = {
  startHour: 9,
  endHour: 18,
  days: [0, 1, 2, 3, 4],
};

export function isWorkingHour(hours: WorkingHours, weekday: number, hour: number): boolean {
  return hours.days.includes(weekday) && hour >= hours.startHour && hour < hours.endHour;
}

/** Agent time split by whether it fell inside working hours. */
export interface AgentTimeSplit {
  totalMs: number;
  offlineMs: number;
  workingMs: number;
  /** 0–1; 0 when there is no agent time. */
  offlineShare: number;
  /** 7 × 24 agent time per weekday (0 = Monday) and hour. */
  grid: number[][];
}

export function agentTimeSplit(activity: RunActivity, hours: WorkingHours): AgentTimeSplit {
  const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
  let offlineMs = 0;
  let workingMs = 0;
  for (const cell of activity.cells) {
    const row = grid[cell.weekday];
    if (!row || cell.hour < 0 || cell.hour >= 24 || !(cell.busyMs > 0)) continue;
    row[cell.hour] = (row[cell.hour] ?? 0) + cell.busyMs;
    if (isWorkingHour(hours, cell.weekday, cell.hour)) {
      workingMs += cell.busyMs;
    } else {
      offlineMs += cell.busyMs;
    }
  }
  const totalMs = offlineMs + workingMs;
  return {
    totalMs,
    offlineMs,
    workingMs,
    offlineShare: totalMs > 0 ? offlineMs / totalMs : 0,
    grid,
  };
}

/**
 * Hours for a card: whole hours from one hour up, so splits read cleanly;
 * minutes below an hour.
 */
export function formatCardHours(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60).toLocaleString("en-US")}h`;
}

/** Offline share that earns a mention as the agent-time pill and headline focus. */
const OFFLINE_HIGHLIGHT_SHARE = 0.5;

/** Count with its noun, joined by a non-breaking space so a card never splits them. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")}\u00a0${count === 1 ? one : many}`;
}

/**
 * The shipped breakdown as short phrases, zero parts left out. `noteAutoMerged`
 * adds how many merged PRs DevIntern merged itself.
 */
export function shippedParts(summary: ShippedSummary, noteAutoMerged = false): string[] {
  const parts: string[] = [];
  if (summary.mergedPrs > 0) {
    const merged = plural(summary.mergedPrs, "PR merged", "PRs merged");
    parts.push(
      noteAutoMerged && summary.autoMerged > 0
        ? `${merged} (${summary.autoMerged} on its own)`
        : merged,
    );
  }
  if (summary.teamPrsAutoMerged > 0) {
    parts.push(
      plural(summary.teamPrsAutoMerged, "teammate PR auto-merged", "teammate PRs auto-merged"),
    );
  }
  if (summary.automationRuns > 0) {
    parts.push(plural(summary.automationRuns, "automation run"));
  }
  return parts;
}

/** What a card says; the renderer only lays it out. */
export interface ShareCardContent {
  kind: ShareCardKind;
  kicker: string;
  /** Headline split so the emphasized run can be drawn in the accent color. */
  headline: { before: string; emphasis: string; after: string };
  /** Supporting sentence, plain text. */
  body: string;
  /** Badge above the chart panel, or null to hide it. */
  pill: string | null;
  /** The window as a phrase ("in the last 30 days"), for post text. */
  period: string;
}

export interface ShareCardOptions {
  window: ShareWindow;
  showBreakdown: boolean;
  showAgentTime: boolean;
}

export function shippedCardContent(
  summary: ShippedSummary,
  split: AgentTimeSplit | null,
  options: ShareCardOptions,
): ShareCardContent {
  const parts = shippedParts(summary, true);
  let body = "";
  if (options.showBreakdown && parts.length > 1) {
    body = `${parts.join(", ")}.`;
  } else if (options.showBreakdown && summary.autoMerged > 0) {
    body = `${summary.autoMerged} of them merged on its own once checks passed.`;
  }
  return {
    kind: "shipped",
    kicker: WINDOW_KICKER[options.window],
    // Without the deduplicated breakdown the total is merged PRs alone, so say so.
    headline: summary.complete
      ? { before: "My AI intern shipped ", emphasis: plural(summary.total, "thing"), after: "." }
      : { before: "My AI intern merged ", emphasis: plural(summary.total, "PR"), after: "." },
    body,
    period: WINDOW_PHRASE[options.window],
    pill:
      options.showAgentTime && split && split.totalMs > 0
        ? `${formatCardHours(split.totalMs)} agent time`
        : null,
  };
}

export function agentTimeCardContent(
  split: AgentTimeSplit,
  summary: ShippedSummary,
  options: ShareCardOptions,
): ShareCardContent {
  let body = "";
  if (options.showBreakdown && summary.total > 0) {
    const parts = shippedParts(summary);
    body = summary.complete
      ? `And it shipped ${plural(summary.total, "thing")}${parts.length > 1 ? `: ${parts.join(", ")}` : ""}.`
      : `And it merged ${plural(summary.total, "PR")}.`;
  }
  const highlight = split.offlineShare > OFFLINE_HIGHLIGHT_SHARE;
  return {
    kind: "agent-time",
    kicker: WINDOW_KICKER[options.window],
    headline: {
      before: "My AI intern put in ",
      emphasis: formatCardHours(split.totalMs),
      after: " of work.",
    },
    body,
    pill: highlight
      ? `☾ ${Math.round(split.offlineShare * 100)}% while I was offline`
      : `${formatCardHours(split.totalMs)} agent time`,
    period: WINDOW_PHRASE[options.window],
  };
}

/** Kinds a window has something true to say about, in display order. */
export function availableKinds(
  summary: ShippedSummary,
  split: AgentTimeSplit | null,
): ShareCardKind[] {
  const kinds: ShareCardKind[] = [];
  if (summary.total > 0) kinds.push("shipped");
  if (split && split.totalMs > 0) kinds.push("agent-time");
  return kinds;
}

/**
 * The card a share opens on: agent time when most of it happened while the
 * user was offline (the stronger story), otherwise what shipped.
 */
export function defaultKind(
  summary: ShippedSummary,
  split: AgentTimeSplit | null,
): ShareCardKind | null {
  const kinds = availableKinds(summary, split);
  if (kinds.length === 0) return null;
  if (split && kinds.includes("agent-time") && split.offlineShare > OFFLINE_HIGHLIGHT_SHARE) {
    return "agent-time";
  }
  return kinds[0] ?? null;
}

/** Landing page a shared card links to; `ref` attributes signups to the card. */
export const SHARE_URL = "https://devintern.com/?ref=share-card";

/** Post text to prefill alongside the card image. */
export function sharePostText(content: ShareCardContent): string {
  const { before, emphasis, after } = content.headline;
  const claim = `${before}${emphasis}${after}`.replace(/\.$/, "").replaceAll("\u00a0", " ");
  return `${claim} ${content.period}. It runs on DevIntern:`;
}

export function xIntentUrl(text: string, url: string = SHARE_URL): string {
  const params = new URLSearchParams({ text, url });
  return `https://x.com/intent/post?${params.toString()}`;
}

export function linkedInShareUrl(url: string = SHARE_URL): string {
  return `https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url }).toString()}`;
}
