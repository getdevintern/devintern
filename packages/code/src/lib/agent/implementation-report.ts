import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { parseImplementationOutcome } from "./implementation-outcome";
import type { ImplementationOutcome } from "./implementation-outcome";
import { extractImplementationSummary } from "./implementation-summary";
import { stripSuggestionsBlock, SUGGESTIONS_START } from "./run-suggestions";

/** Cap the persisted agent report so a huge transcript cannot bloat the DB. */
export const IMPLEMENTATION_REPORT_EXCERPT_LENGTH = 10_000;

/**
 * Cap of the complete briefing kept beside a cut excerpt. Together with the
 * excerpts it must stay under the stage detail's JSON limit.
 */
export const IMPLEMENTATION_BRIEFING_MAX_LENGTH = 16_000;

/**
 * The final briefing of a report too long for the excerpt. One over its own cap
 * loses its middle, and says so: "Why" opens it and "Verification" closes it.
 */
function boundedBriefing(report: string): string {
  const briefing = extractImplementationSummary(report);
  if (briefing.length <= IMPLEMENTATION_BRIEFING_MAX_LENGTH) return briefing;
  const half = IMPLEMENTATION_BRIEFING_MAX_LENGTH / 2;
  return [
    briefing.slice(0, half),
    `[${briefing.length - 2 * half} characters of this report were left out here when it was recorded]`,
    briefing.slice(-half),
  ].join("\n\n");
}

/**
 * Slack applied when comparing a summary file's mtime with the attempt start.
 *
 * `Date.now()` can run a fraction of a millisecond ahead of the kernel
 * timestamp stored on a file the run just wrote, so an exact `>=` comparison
 * occasionally treats this attempt's own summary as stale (visible on fast
 * runs, where the agent finishes in the same millisecond it started). A stale
 * summary always comes from a previous attempt, so a few milliseconds absorb
 * clock and filesystem timestamp granularity without letting an attempt that
 * finished moments before this one masquerade as its own.
 */
const SUMMARY_MTIME_TOLERANCE_MS = 5;

/** Implementation summary files the agent may have written for this run. */
export interface ImplementationReport {
  /** True when the agent handed the task back as incomplete. */
  incomplete: boolean;
  /** Agent-written report excerpt, when a fresh file exists. */
  report?: string;
  /** The final briefing, set only when `report` had to cut the summary file. */
  briefing?: string;
  /**
   * The whole summary file, set only for a complete implementation whose
   * report carries a suggestions block (the excerpt may cut it off).
   */
  fullReport?: string;
  /**
   * Goal outcome marker from the agent's final report, parsed from the full
   * summary file (not the excerpt). Only read for a complete implementation.
   */
  outcome?: ImplementationOutcome;
}

/** Mtime of a summary file, or undefined when it is absent or unreadable. */
function summaryMtime(path: string): number | undefined {
  try {
    return existsSync(path) ? statSync(path).mtimeMs : undefined;
  } catch {
    // Treat an unreadable stat as "not this run's file".
    return undefined;
  }
}

/**
 * Whether a summary file was written at or after the attempt start.
 *
 * @param mtimeMs - File modification time, or undefined when absent
 * @param sinceMs - Epoch ms when this implementation attempt started
 * @returns True when the file belongs to the current attempt.
 */
function writtenThisAttempt(mtimeMs: number | undefined, sinceMs: number): boolean {
  return mtimeMs !== undefined && mtimeMs >= sinceMs - SUMMARY_MTIME_TOLERANCE_MS;
}

/** The summary file of the current attempt (see {@link readImplementationReport}), if any. */
export function findImplementationReport(
  taskDir: string,
  sinceMs: number,
): { incomplete: boolean; path?: string } {
  const successPath = join(taskDir, "implementation-summary.md");
  const incompletePath = join(taskDir, "implementation-summary-incomplete.md");
  const successMtime = summaryMtime(successPath);
  const incompleteMtime = summaryMtime(incompletePath);
  const successFresh = writtenThisAttempt(successMtime, sinceMs);
  const incompleteFresh = writtenThisAttempt(incompleteMtime, sinceMs);

  const incomplete =
    incompleteFresh && (!successFresh || (incompleteMtime ?? 0) >= (successMtime ?? 0));
  const reportPath = incomplete ? incompletePath : successFresh ? successPath : undefined;
  return { incomplete, ...(reportPath === undefined ? {} : { path: reportPath }) };
}

/**
 * Read the implementation report the agent wrote for the current attempt.
 *
 * The summary directory is shared across attempts, so only files modified at or
 * after `sinceMs` belong to this run; a stale summary from an earlier attempt is
 * ignored. When both a success and an incomplete summary are fresh, the newer
 * file wins: a halt written after the agent's report escalates the run, while a
 * stale incomplete file from a prior attempt cannot override a fresh success.
 * Reads are best-effort: a missing or unreadable file means "no report", never a
 * failed task.
 *
 * @param taskDir - Per-task output directory holding the summary files
 * @param sinceMs - Epoch ms when this implementation attempt started
 */
export function readImplementationReport(taskDir: string, sinceMs: number): ImplementationReport {
  const { incomplete, path: reportPath } = findImplementationReport(taskDir, sinceMs);
  if (reportPath === undefined) return { incomplete: false };

  try {
    const content = readFileSync(reportPath, "utf8");
    const outcome = incomplete ? undefined : parseImplementationOutcome(content);
    // The suggestions block is stored as cards, not prose.
    const prose = stripSuggestionsBlock(content);
    return {
      incomplete,
      report: prose.slice(0, IMPLEMENTATION_REPORT_EXCERPT_LENGTH),
      ...(prose.length > IMPLEMENTATION_REPORT_EXCERPT_LENGTH
        ? { briefing: boundedBriefing(prose) }
        : {}),
      ...(!incomplete && content.includes(SUGGESTIONS_START) ? { fullReport: content } : {}),
      ...(outcome === undefined ? {} : { outcome }),
    };
  } catch {
    /* best-effort: recording must never fail a run */
    return { incomplete };
  }
}
