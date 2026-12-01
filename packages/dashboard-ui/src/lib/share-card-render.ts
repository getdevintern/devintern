/**
 * Draws a share card onto a 1200 × 630 canvas (the Open Graph size X and
 * LinkedIn preview at). The dialog shows this same canvas, so the preview is
 * exactly the image that gets copied or downloaded.
 */

import type {
  AgentTimeSplit,
  ShareCardContent,
  ShippedSummary,
  WorkingHours,
} from "@/lib/share-card";
import { chartWeeks, formatCardHours, isWorkingHour, rankSteps, weekTotal } from "@/lib/share-card";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

/** Fixed palette: a shared image looks the same whatever theme the viewer uses. */
const C = {
  bgTop: "#070b1c",
  bg: "#0b1326",
  panel: "rgba(19, 27, 46, 0.88)",
  raised: "#1a233a",
  border: "#232d47",
  fg: "#dae2fd",
  muted: "#b4bad2",
  subtle: "#8f97b6",
  primary: "#c0c1ff",
  primaryInk: "#1000a9",
  teal: "#4fdbc8",
  tealInk: "#003731",
  amber: "#ffbd6b",
} as const;

const FONT = '"Inter Variable", Inter, system-ui, sans-serif';

const PAD_LEFT = 72;
const PAD_RIGHT = 64;
const PANEL_WIDTH = 500;
const GAP = 48;
const LEFT_WIDTH = CARD_WIDTH - PAD_LEFT - PAD_RIGHT - PANEL_WIDTH - GAP;
const PANEL_X = CARD_WIDTH - PAD_RIGHT - PANEL_WIDTH;

export interface ShareCardScene {
  content: ShareCardContent;
  summary: ShippedSummary;
  split: AgentTimeSplit | null;
  workingHours: WorkingHours;
}

/** Wait for the dashboard font so the first draw does not fall back. */
export async function loadCardFonts(): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return;
  try {
    await Promise.all([
      document.fonts.load(`800 70px ${FONT}`),
      document.fonts.load(`500 25px ${FONT}`),
      document.fonts.load(`700 26px ${FONT}`),
    ]);
  } catch {
    // A missing font only changes the face; the card still draws.
  }
}

function font(weight: number, size: number): string {
  return `${weight} ${size}px ${FONT}`;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

interface Run {
  text: string;
  color: string;
}

/**
 * Greedy word wrap over colored runs. Returns lines of runs; whitespace
 * between words is kept with the word that follows it.
 */
function wrapRuns(ctx: CanvasRenderingContext2D, runs: Run[], maxWidth: number): Run[][] {
  const words: Run[] = [];
  for (const run of runs) {
    // Break only at regular spaces: "\u00a0" keeps a number with its noun.
    for (const part of run.text.split(/(?= )/)) {
      if (part) words.push({ text: part, color: run.color });
    }
  }
  const lines: Run[][] = [];
  let line: Run[] = [];
  let width = 0;
  for (const word of words) {
    const text = line.length === 0 ? word.text.trimStart() : word.text;
    const w = ctx.measureText(text).width;
    if (line.length > 0 && width + w > maxWidth) {
      lines.push(line);
      const trimmed = word.text.trimStart();
      line = [{ text: trimmed, color: word.color }];
      width = ctx.measureText(trimmed).width;
    } else {
      line.push({ text, color: word.color });
      width += w;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function drawRuns(ctx: CanvasRenderingContext2D, lines: Run[][], x: number, y: number, lh: number) {
  lines.forEach((line, index) => {
    let cx = x;
    for (const run of line) {
      ctx.fillStyle = run.color;
      ctx.fillText(run.text, cx, y + index * lh);
      cx += ctx.measureText(run.text).width;
    }
  });
}

function drawBackground(ctx: CanvasRenderingContext2D): void {
  const base = ctx.createLinearGradient(0, 0, 0, CARD_HEIGHT);
  base.addColorStop(0, C.bgTop);
  base.addColorStop(0.6, C.bg);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  const glow = (x: number, y: number, r: number, color: string) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  };
  glow(CARD_WIDTH, 0, 620, "rgba(192, 193, 255, 0.16)");
  glow(0, CARD_HEIGHT, 560, "rgba(79, 219, 200, 0.10)");
}

/** The dashboard favicon: a pulse line on a lavender tile. */
function drawLogo(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  const s = size / 32;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  roundRect(ctx, 0, 0, 32, 32, 8);
  ctx.fillStyle = C.primary;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(4, 16);
  ctx.lineTo(9, 16);
  ctx.lineTo(13, 7);
  ctx.lineTo(19, 25);
  ctx.lineTo(23, 16);
  ctx.lineTo(28, 16);
  ctx.strokeStyle = C.primaryInk;
  ctx.lineWidth = 2.5;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.restore();
}

function drawBrand(ctx: CanvasRenderingContext2D): void {
  const y = CARD_HEIGHT - 56 - 36;
  drawLogo(ctx, PAD_LEFT, y, 36);
  ctx.textBaseline = "middle";
  ctx.font = font(700, 26);
  ctx.fillStyle = C.fg;
  ctx.fillText("DevIntern", PAD_LEFT + 48, y + 18);
  const nameWidth = ctx.measureText("DevIntern").width;
  ctx.font = font(500, 22);
  ctx.fillStyle = C.subtle;
  ctx.fillText("devintern.com", PAD_LEFT + 48 + nameWidth + 14, y + 19);
}

/** Kicker, headline, optional split bar, and body. Returns the y below the text. */
function drawLeft(ctx: CanvasRenderingContext2D, scene: ShareCardScene): void {
  const { content } = scene;
  ctx.textBaseline = "alphabetic";
  ctx.font = font(600, 22);
  ctx.fillStyle = C.subtle;
  ctx.fillText(content.kicker.toUpperCase(), PAD_LEFT, 60 + 22);

  const runs: Run[] = [
    { text: content.headline.before, color: C.fg },
    { text: content.headline.emphasis, color: C.teal },
    { text: content.headline.after, color: C.fg },
  ];
  const hasSplit = content.kind === "agent-time" && !!scene.split && scene.split.totalMs > 0;
  const layout = fitLeft(ctx, runs, content.body, hasSplit);
  const { size, lines, body } = layout;
  const lh = Math.round(size * 1.05);
  let y = 60 + 22 + 18 + size;
  ctx.font = font(800, size);
  drawRuns(ctx, lines, PAD_LEFT, y, lh);
  y += (lines.length - 1) * lh + 30;

  if (hasSplit && scene.split) {
    y = drawSplitBar(ctx, scene.split, y) + 22;
  }

  if (body.lines.length > 0) {
    ctx.font = font(500, body.size);
    drawRuns(ctx, body.lines, PAD_LEFT, y + body.size, body.lineHeight);
  }
}

/** Top of the brand row less its gap; the body must end above it. */
const BODY_LIMIT = CARD_HEIGHT - 56 - 36 - 24;

interface LeftLayout {
  size: number;
  lines: Run[][];
  body: { size: number; lineHeight: number; lines: Run[][] };
}

/**
 * The largest headline (then body) size at which the headline keeps to three
 * lines and every body line fits above the brand row, so no text is cut.
 */
function fitLeft(
  ctx: CanvasRenderingContext2D,
  runs: Run[],
  bodyText: string,
  hasSplit: boolean,
): LeftLayout {
  let fallback: LeftLayout | null = null;
  for (const bodySize of [25, 22, 20]) {
    for (let size = 70; size >= 44; size -= 4) {
      ctx.font = font(800, size);
      const lines = wrapRuns(ctx, runs, LEFT_WIDTH);
      if (lines.length > 3 && size > 44) continue;
      ctx.font = font(500, bodySize);
      const lineHeight = Math.round(bodySize * 1.44);
      const bodyLines = bodyText
        ? wrapRuns(ctx, [{ text: bodyText, color: C.muted }], LEFT_WIDTH)
        : [];
      const layout = { size, lines, body: { size: bodySize, lineHeight, lines: bodyLines } };
      const headlineBottom = 60 + 22 + 18 + size + (lines.length - 1) * Math.round(size * 1.05);
      const bodyTop = headlineBottom + 30 + (hasSplit ? 92 + 22 : 0);
      const bodyBottom = bodyTop + bodyLines.length * lineHeight;
      if (bodyLines.length === 0 || bodyBottom <= BODY_LIMIT) return layout;
      fallback = layout;
    }
  }
  // Nothing fits (an unusually long body): keep the smallest layout, dropping
  // only the lines that would run into the brand row.
  const last = fallback as LeftLayout;
  const headlineBottom =
    60 + 22 + 18 + last.size + (last.lines.length - 1) * Math.round(last.size * 1.05);
  const bodyTop = headlineBottom + 30 + (hasSplit ? 92 + 22 : 0);
  const maxLines = Math.max(1, Math.floor((BODY_LIMIT - bodyTop) / last.body.lineHeight));
  return { ...last, body: { ...last.body, lines: last.body.lines.slice(0, maxLines) } };
}

/** Offline vs alongside-me hours, widths to scale. Returns the bar's bottom y. */
function drawSplitBar(ctx: CanvasRenderingContext2D, split: AgentTimeSplit, top: number): number {
  const h = 92;
  const minPart = 200;
  const share = split.offlineShare;
  let offlineW = Math.round(LEFT_WIDTH * share);
  if (split.offlineMs > 0 && split.workingMs > 0) {
    offlineW = Math.min(LEFT_WIDTH - minPart, Math.max(minPart, offlineW));
  }
  ctx.save();
  roundRect(ctx, PAD_LEFT, top, LEFT_WIDTH, h, 16);
  ctx.clip();
  ctx.fillStyle = "rgba(79, 219, 200, 0.13)";
  ctx.fillRect(PAD_LEFT, top, offlineW, h);
  ctx.fillStyle = "rgba(192, 193, 255, 0.10)";
  ctx.fillRect(PAD_LEFT + offlineW, top, LEFT_WIDTH - offlineW, h);
  ctx.restore();
  roundRect(ctx, PAD_LEFT, top, LEFT_WIDTH, h, 16);
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const part = (x: number, value: string, label: string, color: string) => {
    ctx.textBaseline = "alphabetic";
    ctx.font = font(800, 38);
    ctx.fillStyle = color;
    ctx.fillText(value, x + 20, top + 46);
    ctx.font = font(500, 18);
    ctx.fillStyle = C.muted;
    ctx.fillText(label, x + 20, top + 74);
  };
  if (split.offlineMs > 0) {
    part(PAD_LEFT, formatCardHours(split.offlineMs), "while I was offline", C.teal);
  }
  if (split.workingMs > 0) {
    part(
      split.offlineMs > 0 ? PAD_LEFT + offlineW : PAD_LEFT,
      formatCardHours(split.workingMs),
      "during work hours",
      C.primary,
    );
  }
  return top + h;
}

function drawPanelFrame(ctx: CanvasRenderingContext2D, y: number, h: number): void {
  roundRect(ctx, PANEL_X, y, PANEL_WIDTH, h, 22);
  ctx.fillStyle = C.panel;
  ctx.fill();
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

function drawPill(ctx: CanvasRenderingContext2D, text: string, panelTop: number): void {
  ctx.font = font(700, 18);
  const w = ctx.measureText(text).width + 28;
  const h = 34;
  const x = PANEL_X + PANEL_WIDTH - 22 - w;
  const y = panelTop - h / 2;
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = C.teal;
  ctx.fill();
  ctx.fillStyle = C.tealInk;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 14, y + h / 2 + 1);
}

function drawLegend(
  ctx: CanvasRenderingContext2D,
  items: { label: string; color: string }[],
  x: number,
  y: number,
): void {
  ctx.font = font(500, 16);
  ctx.textBaseline = "middle";
  let cx = x;
  for (const item of items) {
    roundRect(ctx, cx, y - 6, 12, 12, 3);
    ctx.fillStyle = item.color;
    ctx.fill();
    ctx.fillStyle = C.muted;
    ctx.fillText(item.label, cx + 19, y + 1);
    cx += 19 + ctx.measureText(item.label).width + 20;
  }
}

function weekLabel(weekStart: string): string {
  const date = new Date(`${weekStart}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return weekStart;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

const SERIES = [
  { key: "mergedPrs", label: "PRs merged", color: C.primary },
  { key: "teamPrsAutoMerged", label: "Teammate PRs auto-merged", color: C.teal },
  { key: "automationRuns", label: "Automations", color: C.amber },
] as const;

function drawShippedPanel(ctx: CanvasRenderingContext2D, scene: ShareCardScene): number {
  const weeks = chartWeeks(scene.summary.weeks);
  const series = SERIES.filter((s) => weeks.some((week) => week[s.key] > 0));
  const h = 400;
  const top = (CARD_HEIGHT - h) / 2;
  drawPanelFrame(ctx, top, h);

  const inner = { x: PANEL_X + 26, y: top + 56, w: PANEL_WIDTH - 52, h: 236 };
  const max = Math.max(1, ...weeks.map(weekTotal));
  const n = Math.max(weeks.length, 1);
  const gap = n > 8 ? 8 : 16;
  const barW = Math.min(72, (inner.w - gap * (n - 1)) / n);
  const used = barW * n + gap * (n - 1);
  const x0 = inner.x + (inner.w - used) / 2;
  const baseY = inner.y + inner.h;

  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(inner.x, baseY + 0.5);
  ctx.lineTo(inner.x + inner.w, baseY + 0.5);
  ctx.stroke();

  ctx.font = font(700, 17);
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  weeks.forEach((week, index) => {
    const x = x0 + index * (barW + gap);
    const total = weekTotal(week);
    if (total > 0) {
      ctx.fillStyle = C.fg;
      ctx.fillText(String(total), x + barW / 2, baseY - (total / max) * inner.h - 8);
    }
  });
  ctx.textAlign = "left";

  weeks.forEach((week, index) => {
    const x = x0 + index * (barW + gap);
    let y = baseY;
    for (const s of series) {
      const value = week[s.key];
      if (value <= 0) continue;
      const segH = (value / max) * inner.h;
      roundRect(ctx, x, y - segH, barW, Math.max(segH - 3, 2), 5);
      ctx.fillStyle = s.color;
      ctx.fill();
      y -= segH;
    }
  });

  // Up to five evenly spaced week labels, always including the latest.
  ctx.font = font(500, 15);
  ctx.fillStyle = C.subtle;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  const every = Math.max(1, Math.ceil(weeks.length / 5));
  weeks.forEach((week, index) => {
    if ((weeks.length - 1 - index) % every !== 0) return;
    ctx.fillText(weekLabel(week.weekStart), x0 + index * (barW + gap) + barW / 2, baseY + 10);
  });
  ctx.textAlign = "left";

  drawLegend(
    ctx,
    series.map((s) => ({ label: s.label, color: s.color })),
    inner.x,
    top + h - 34,
  );
  return top;
}

function drawAgentTimePanel(ctx: CanvasRenderingContext2D, scene: ShareCardScene): number {
  const split = scene.split;
  const labelW = 40;
  const gridW = PANEL_WIDTH - 52 - labelW;
  const gap = 3;
  const cell = (gridW - gap * 23) / 24;
  const gridH = 7 * (cell + gap) - gap;
  const h = 42 + gridH + 34 + 64;
  const top = (CARD_HEIGHT - h) / 2;
  drawPanelFrame(ctx, top, h);
  if (!split) return top;

  const gridX = PANEL_X + 26 + labelW;
  const gridY = top + 42;
  const steps = rankSteps(split.grid.flat());
  const days = ["Mon", "", "Wed", "", "Fri", "", "Sun"];

  ctx.font = font(500, 14);
  ctx.textBaseline = "middle";
  for (let d = 0; d < 7; d += 1) {
    const y = gridY + d * (cell + gap);
    ctx.fillStyle = C.subtle;
    const day = days[d];
    if (day) ctx.fillText(day, PANEL_X + 26, y + cell / 2);
    for (let hour = 0; hour < 24; hour += 1) {
      const x = gridX + hour * (cell + gap);
      const step = steps[d * 24 + hour] ?? 0;
      roundRect(ctx, x, y, cell, cell, 3);
      ctx.fillStyle = C.raised;
      ctx.fill();
      if (step > 0) {
        ctx.globalAlpha = 0.25 + step * 0.1875;
        ctx.fillStyle = isWorkingHour(scene.workingHours, d, hour) ? C.primary : C.teal;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
  }

  const axisY = gridY + gridH + 10;
  ctx.textBaseline = "top";
  ctx.font = font(500, 15);
  ctx.fillStyle = C.subtle;
  for (const hour of [0, 6, 12, 18]) {
    ctx.fillText(`${String(hour).padStart(2, "0")}:00`, gridX + hour * (cell + gap), axisY);
  }

  drawLegend(
    ctx,
    [
      { label: "While I was offline", color: C.teal },
      { label: "During work hours", color: C.primary },
    ],
    PANEL_X + 26,
    top + h - 34,
  );
  return top;
}

/** Draw the full card. The canvas should be CARD_WIDTH × CARD_HEIGHT. */
export function drawShareCard(ctx: CanvasRenderingContext2D, scene: ShareCardScene): void {
  // Square, full-bleed corners: social sites crop and round previews themselves.
  ctx.clearRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.save();
  drawBackground(ctx);
  drawLeft(ctx, scene);
  drawBrand(ctx);
  const panelTop =
    scene.content.kind === "shipped"
      ? drawShippedPanel(ctx, scene)
      : drawAgentTimePanel(ctx, scene);
  if (scene.content.pill) drawPill(ctx, scene.content.pill, panelTop);
  ctx.restore();
}

/** PNG of the canvas, or null when the browser cannot encode one. */
export function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}
