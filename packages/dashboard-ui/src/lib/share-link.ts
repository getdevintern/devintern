/**
 * Share links: a devintern.com URL that carries a card's totals, so X and
 * LinkedIn can show the card as the post's link preview. devintern.com decodes
 * the same parameters with this module (through its `vendor/devintern`
 * submodule) and draws the preview image from them.
 *
 * Only what the card already shows goes in the link: counts, hours, the
 * weekly chart, and the heatmap's intensity steps. Copy is rebuilt from the
 * numbers on both sides, so a link cannot put arbitrary text on an image.
 *
 * Keep this file and `share-card.ts` free of path-alias and package imports;
 * the website resolves them by relative path.
 */

import {
  agentTimeCardContent,
  chartWeeks,
  DEFAULT_WORKING_HOURS,
  rankSteps,
  shippedCardContent,
} from "./share-card";
import type {
  AgentTimeSplit,
  ShareCardContent,
  ShareCardKind,
  ShareCardOptions,
  ShareWindow,
  ShippedSummary,
  ShippedWeek,
  WorkingHours,
} from "./share-card";

/** Page a share link opens; its `og:image` is the card drawn from the link. */
export const SHARE_PAGE_URL = "https://devintern.com/s";

/** Bumped when the parameters change meaning, so old posts keep decoding. */
const LINK_VERSION = "1";

const KINDS: readonly ShareCardKind[] = ["shipped", "agent-time"];
const WINDOWS: readonly ShareWindow[] = ["7d", "30d", "90d", "all"];

/** Upper bound for any count or minute total; larger values are refused. */
const MAX_VALUE = 10_000_000;
const HEAT_CELLS = 7 * 24;

/** What a share link describes; the inputs to a card. */
export interface ShareLinkScene {
  kind: ShareCardKind;
  options: ShareCardOptions;
  summary: ShippedSummary;
  split: AgentTimeSplit | null;
  workingHours: WorkingHours;
}

/** A decoded share link: everything the website needs to draw the card. */
export interface ShareCardModel {
  content: ShareCardContent;
  /** `weeks` holds only the weeks the chart shows. */
  summary: ShippedSummary;
  /** Split totals; `grid` is empty, the heatmap is `heatSteps`. Null without agent time. */
  split: AgentTimeSplit | null;
  /** Agent-time cards: 168 intensity steps (0–4), Monday 00:00 first. */
  heatSteps: number[] | null;
  workingHours: WorkingHours;
}

function compactDate(iso: string): string {
  return iso.replaceAll("-", "");
}

function encodeWeek(week: ShippedWeek): string {
  return [
    compactDate(week.weekStart),
    week.mergedPrs,
    week.teamPrsAutoMerged,
    week.automationRuns,
  ].join(".");
}

const minutes = (ms: number) => Math.round(ms / 60_000);

/** The share link for a card. */
export function shareLinkUrl(scene: ShareLinkScene, base: string = SHARE_PAGE_URL): string {
  const { summary, split, options } = scene;
  const params = new URLSearchParams({
    v: LINK_VERSION,
    k: scene.kind,
    w: options.window,
    b: options.showBreakdown ? "1" : "0",
    a: options.showAgentTime ? "1" : "0",
    n: [
      summary.mergedPrs,
      summary.autoMerged,
      summary.teamPrsAutoMerged,
      summary.automationRuns,
    ].join("."),
  });
  const weeks = chartWeeks(summary.weeks);
  if (scene.kind === "shipped" && weeks.length > 0) {
    params.set("wk", weeks.map(encodeWeek).join("_"));
  }
  if (split && split.totalMs > 0) {
    params.set("t", `${minutes(split.offlineMs)}.${minutes(split.workingMs)}`);
    if (scene.kind === "agent-time") {
      params.set("g", rankSteps(split.grid.flat()).join(""));
      params.set("h", `${scene.workingHours.startHour}.${scene.workingHours.endHour}`);
    }
  }
  return `${base}?${params.toString()}`;
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[]): T | null {
  return allowed.find((option) => option === value) ?? null;
}

/** Dot-separated non-negative integers, exactly `count` of them, or null. */
function integers(value: string | null, count: number): number[] | null {
  if (value === null) return null;
  const parts = value.split(".");
  if (parts.length !== count) return null;
  const numbers = parts.map((part) => (/^\d{1,8}$/.test(part) ? Number(part) : Number.NaN));
  return numbers.every((n) => Number.isInteger(n) && n <= MAX_VALUE) ? numbers : null;
}

function decodeWeek(value: string): ShippedWeek | null {
  const [date, ...rest] = value.split(".");
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(date ?? "");
  const counts = integers(rest.join("."), 3);
  if (!match || !counts) return null;
  const weekStart = `${match[1]}-${match[2]}-${match[3]}`;
  if (Number.isNaN(new Date(`${weekStart}T00:00:00Z`).getTime())) return null;
  const [mergedPrs = 0, teamPrsAutoMerged = 0, automationRuns = 0] = counts;
  return { weekStart, mergedPrs, teamPrsAutoMerged, automationRuns };
}

function decodeSummary(params: URLSearchParams): ShippedSummary | null {
  const counts = integers(params.get("n"), 4);
  if (!counts) return null;
  const [mergedPrs = 0, autoMerged = 0, teamPrsAutoMerged = 0, automationRuns = 0] = counts;
  if (autoMerged > mergedPrs) return null;
  const weeks = (params.get("wk")?.split("_") ?? []).map(decodeWeek);
  if (weeks.length > 12 || weeks.some((week) => week === null)) return null;
  return {
    total: mergedPrs + teamPrsAutoMerged + automationRuns,
    mergedPrs,
    autoMerged,
    teamPrsAutoMerged,
    automationRuns,
    weeks: weeks.filter((week): week is ShippedWeek => week !== null),
  };
}

/** Split totals from `t`; `undefined` when malformed, null when absent. */
function decodeSplit(value: string | null): AgentTimeSplit | null | undefined {
  if (value === null) return null;
  const parsed = integers(value, 2);
  if (!parsed) return undefined;
  const [offlineMin = 0, workingMin = 0] = parsed;
  const offlineMs = offlineMin * 60_000;
  const workingMs = workingMin * 60_000;
  const totalMs = offlineMs + workingMs;
  return {
    totalMs,
    offlineMs,
    workingMs,
    offlineShare: totalMs > 0 ? offlineMs / totalMs : 0,
    grid: [],
  };
}

function decodeHeat(
  params: URLSearchParams,
): { heatSteps: number[]; workingHours: WorkingHours } | null {
  const grid = params.get("g") ?? "";
  const hours = integers(params.get("h"), 2);
  if (!hours || !/^[0-4]+$/.test(grid) || grid.length !== HEAT_CELLS) return null;
  const [startHour = 0, endHour = 0] = hours;
  if (startHour >= endHour || endHour > 24) return null;
  return {
    heatSteps: [...grid].map(Number),
    workingHours: { ...DEFAULT_WORKING_HOURS, startHour, endHour },
  };
}

/**
 * The card a share link describes, or null when the link is malformed or
 * describes nothing worth a card.
 */
export function decodeShareLink(params: URLSearchParams): ShareCardModel | null {
  if (params.get("v") !== LINK_VERSION) return null;
  const kind = oneOf(params.get("k"), KINDS);
  const window = oneOf(params.get("w"), WINDOWS);
  const summary = decodeSummary(params);
  const split = decodeSplit(params.get("t"));
  if (!kind || !window || !summary || split === undefined) return null;

  const options: ShareCardOptions = {
    window,
    showBreakdown: params.get("b") !== "0",
    showAgentTime: params.get("a") !== "0",
  };
  if (kind === "agent-time") {
    const heat = decodeHeat(params);
    if (!split || split.totalMs === 0 || !heat) return null;
    const content = agentTimeCardContent(split, summary, options);
    return { content, summary, split, ...heat };
  }
  if (summary.total === 0) return null;
  return {
    content: shippedCardContent(summary, split, options),
    summary,
    split,
    heatSteps: null,
    workingHours: DEFAULT_WORKING_HOURS,
  };
}

/** devintern.com endpoint that turns a share link into a short `/s/<id>` one. */
export const SHORTEN_URL = "https://devintern.com/api/share";

/**
 * A short devintern.com link for `longUrl`, or `longUrl` itself when the
 * service is unreachable or slow: a long link still previews the card.
 */
export async function shortenShareLink(
  longUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 4000,
): Promise<string> {
  const query = longUrl.split("?")[1];
  if (!query) return longUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(SHORTEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    if (!response.ok) return longUrl;
    const body: unknown = await response.json();
    const url = typeof body === "object" && body !== null && "url" in body ? body.url : null;
    return typeof url === "string" && url.startsWith("https://devintern.com/s/") ? url : longUrl;
  } catch {
    return longUrl;
  } finally {
    clearTimeout(timer);
  }
}
