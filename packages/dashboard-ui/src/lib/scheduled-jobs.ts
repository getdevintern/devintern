import type { AutomationSchedule, ScheduledJobKind, ScheduledJobRunFilter } from "@/lib/api";

/** Dashboard id prefix of scheduled estimation sweeps (mirrors the worker). */
export const ESTIMATION_JOB_PREFIX = "estimation:";
/** Dashboard id of the scheduled conflict-resolution window (mirrors the worker). */
export const CONFLICT_RESOLUTION_JOB_ID = "workspace:conflict-resolution";
/** Dashboard id of the auto-merge watcher (mirrors the worker). */
export const AUTO_MERGE_JOB_ID = "workspace:auto-merge";

/** Job kind, treating entries from older servers as prompt automations. */
export function jobKind(job: Pick<AutomationSchedule, "kind">): ScheduledJobKind {
  return job.kind ?? "automation";
}

/** Name shown for a job: its title when the id is namespaced. */
export function jobTitle(job: Pick<AutomationSchedule, "id" | "title">): string {
  return job.title ?? job.id;
}

/** First non-empty prompt line as plain text (markdown markers stripped) for a one-line preview. */
export function promptPreview(prompt: string): string {
  const line = prompt.split("\n").find((candidate) => candidate.trim()) ?? "";
  return line
    .trim()
    .replace(/^(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, "")
    .replace(/[`*_]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

/**
 * One-line description for a job's list row: the estimation query, or the
 * first line of the prompt (the description for conflict and auto-merge jobs).
 */
export function jobSummary(job: Pick<AutomationSchedule, "kind" | "prompt" | "query">): string {
  if (jobKind(job) === "estimation") return job.query?.trim() ?? "";
  return promptPreview(job.prompt ?? "");
}

/** Short kind label for badges; undefined for plain automations. */
export function jobKindLabel(kind: ScheduledJobKind): string | undefined {
  if (kind === "estimation") return "Estimation";
  if (kind === "conflict_resolution") return "Conflicts";
  if (kind === "auto_merge") return "Auto-merge";
  return undefined;
}

/**
 * Run filter for a job id before the catalog has loaded (the detail page's
 * run list starts fetching immediately). Matches what the worker serves.
 */
export function runFilterForJobId(id: string): ScheduledJobRunFilter {
  if (id === CONFLICT_RESOLUTION_JOB_ID) return { origin: "conflict_resolution" };
  if (id === AUTO_MERGE_JOB_ID) return { origin: "auto_merge" };
  if (id.startsWith(ESTIMATION_JOB_PREFIX)) {
    return { automationId: id.slice(ESTIMATION_JOB_PREFIX.length), origin: "estimate" };
  }
  return { automationId: id };
}

/** Tooltip explaining what "Run now" does for this kind of job. */
export function runNowHint(kind: ScheduledJobKind): string {
  if (kind === "estimation") {
    return "Runs the estimation sweep now instead of waiting for the schedule; tickets estimated recently or unchanged since their last estimate are still skipped";
  }
  if (kind === "conflict_resolution") {
    return "Opens the conflict-resolution window now, so queued conflicts on the agent's PRs resolve on the next review poll instead of at the next scheduled time";
  }
  if (kind === "auto_merge") {
    return "Checks every open agent PR for auto-merge now, skipping the quiet period and retry backoff; PRs must still be green and conflict-free";
  }
  return "Runs through the same pipeline as a scheduled run and is recorded with the manual origin";
}

/** Success message after a "Run now" trigger. */
export function runStartedMessage(job: Pick<AutomationSchedule, "id" | "title" | "kind">): string {
  const kind = jobKind(job);
  const title = jobTitle(job);
  if (kind === "estimation") {
    return `Estimation sweep ${title} started. It will appear in the run list with origin "Estimate run" shortly.`;
  }
  if (kind === "conflict_resolution") {
    return 'Conflict-resolution window opened. Queued conflicts on the agent\'s PRs resolve on the next review poll; each appears in the run list with origin "Conflict resolution".';
  }
  if (kind === "auto_merge") {
    return 'Auto-merge check started. Each PR it merges or leaves open appears in the run list with origin "Auto-merge".';
  }
  return `Manual run of ${title} started. It will appear in the run list with origin "Manual run" shortly.`;
}
