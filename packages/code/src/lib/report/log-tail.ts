/**
 * Shaping of log attachments: collapse repeated blocks, then spend the line
 * budget on the attached run's time window before the newest lines.
 *
 * Pure functions; callers redact the text first, so dropping lines here can
 * never separate a multi-line secret from the marker that identifies it.
 */

import { parseTimestampPrefix } from "../observability/worker-logs";

/** Longest block (in lines) checked for consecutive repetition. */
const MAX_BLOCK_LINES = 50;
const MAX_LINE_CHARS = 8000;
/** Slack around a run so the lines announcing and following it are kept. */
const RUN_WINDOW_MARGIN_MS = 2 * 60 * 1000;

export interface RunWindow {
  startMs: number;
  endMs: number;
}

/** One log line, or one collapsed block with its repeat marker. Kept or dropped whole. */
export interface LogUnit {
  lines: string[];
  /** First and last timestamp covered, including collapsed repeats. */
  startMs: number | null;
  endMs: number | null;
  /** Recency rank across streams; higher is newer. */
  order: number;
}

export interface LogBudget {
  /** Lines shared by all streams. */
  maxLines: number;
  /** Bytes per stream. */
  maxBytes: number;
  window?: RunWindow | null;
}

export interface SelectedLog {
  text: string;
  lines: number;
  /** True when lines were left out for the budget (collapsing does not count). */
  dropped: boolean;
}

/** The time window of a run, with a margin. An unfinished run is open-ended. */
export function runWindow(startedAt: number, finishedAt: number | null): RunWindow {
  return {
    startMs: startedAt - RUN_WINDOW_MARGIN_MS,
    endMs: finishedAt === null ? Number.POSITIVE_INFINITY : finishedAt + RUN_WINDOW_MARGIN_MS,
  };
}

/** `2026-12-06T08:32` (UTC). */
function minuteStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

/** How many times the block `[start, start + length)` repeats right after itself. */
function countRepeats(keys: string[], start: number, length: number): number {
  let repeats = 0;
  let next = start + length;
  while (next + length <= keys.length) {
    for (let offset = 0; offset < length; offset++) {
      if (keys[next + offset] !== keys[start + offset]) return repeats;
    }
    repeats++;
    next += length;
  }
  return repeats;
}

/** The block starting at `start` whose repetition covers the most lines. */
function findRepeat(keys: string[], start: number): { length: number; repeats: number } | null {
  let best: { length: number; repeats: number } | null = null;
  for (let length = 1; length <= MAX_BLOCK_LINES && start + length * 2 <= keys.length; length++) {
    const repeats = countRepeats(keys, start, length);
    // Replacing a single line with a marker line would save nothing.
    if (length * repeats < 2) continue;
    if (!best || length * repeats > best.length * best.repeats) best = { length, repeats };
  }
  return best;
}

/**
 * Collapse consecutive blocks that are identical apart from their leading
 * timestamp into one copy plus a "repeated N×" line.
 *
 * @param lines - Log lines, oldest first.
 * @param orders - Recency rank per line; defaults to the line index.
 */
export function collapseRepeats(lines: string[], orders?: number[]): LogUnit[] {
  const parsed = lines.map((line) => parseTimestampPrefix(line));
  const keys = lines.map((line, index) => parsed[index]?.rest ?? line);
  // Untimed continuation lines (stack traces) belong to the line above them.
  const times: Array<number | null> = [];
  for (const entry of parsed) times.push(entry?.timestampMs ?? times.at(-1) ?? null);

  const unit = (shown: string[], first: number, last: number): LogUnit => ({
    lines: shown.map((line) =>
      line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line,
    ),
    startMs: times.slice(first, last + 1).find((time) => time !== null) ?? null,
    endMs: times[last] ?? null,
    order: orders?.[last] ?? last,
  });

  const units: LogUnit[] = [];
  let index = 0;
  while (index < lines.length) {
    const repeat = findRepeat(keys, index);
    if (!repeat) {
      units.push(unit([lines[index]!], index, index));
      index++;
      continue;
    }
    const { length, repeats } = repeat;
    const last = index + length * (repeats + 1) - 1;
    const collapsed = unit(lines.slice(index, index + length), index, last);
    const range =
      collapsed.startMs !== null && collapsed.endMs !== null
        ? ` (${minuteStamp(collapsed.startMs)} – ${minuteStamp(collapsed.endMs)})`
        : "";
    const subject = length === 1 ? "line" : `${length} lines`;
    collapsed.lines.push(`… previous ${subject} repeated ${repeats}×${range}`);
    units.push(collapsed);
    index = last + 1;
  }
  return units;
}

/** Whether any part of a unit falls inside the window. */
function inWindow(unit: LogUnit, window: RunWindow | null | undefined): boolean {
  if (!window || unit.startMs === null || unit.endMs === null) return false;
  return unit.startMs <= window.endMs && unit.endMs >= window.startMs;
}

/**
 * Pick the units that fit the budget: run-window units first (newest first),
 * then the newest of the rest. Output keeps the original order.
 *
 * @param streams - Units per stream; the line budget is shared between them.
 * @returns One entry per input stream.
 */
export function selectLogUnits(streams: LogUnit[][], budget: LogBudget): SelectedLog[] {
  const candidates = streams
    .flatMap((units, stream) =>
      units.map((unit) => ({ unit, stream, preferred: inWindow(unit, budget.window) })),
    )
    .sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.unit.order - a.unit.order);

  const chosen = new Set<LogUnit>();
  const bytes = streams.map(() => 0);
  let remainingLines = budget.maxLines;
  for (const { unit, stream } of candidates) {
    const size = Buffer.byteLength(`${unit.lines.join("\n")}\n`, "utf8");
    if (unit.lines.length > remainingLines || bytes[stream]! + size > budget.maxBytes) continue;
    chosen.add(unit);
    bytes[stream]! += size;
    remainingLines -= unit.lines.length;
  }

  return streams.map((units) => {
    const kept = units.filter((unit) => chosen.has(unit));
    const lines = kept.flatMap((unit) => unit.lines);
    return { text: lines.join("\n"), lines: lines.length, dropped: kept.length < units.length };
  });
}
