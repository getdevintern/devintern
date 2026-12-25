import type { HarnessLogFile, RunRecord, RunStageRecord, StageStatus } from "@/lib/api";
import type { StatusTone } from "@/components/shared";
import { parseStageDetail } from "@/lib/stage-detail";

export const STAGE_LABELS: Record<RunStageRecord["stage"], string> = {
  feasibility: "Feasibility check",
  plan_approval: "Plan approval",
  implementation: "Implementation",
  verify: "Verification",
  auto_review: "Self-review",
  change_request: "Change request",
  delivery: "Delivery",
  outcome: "Outcome",
  defect_report: "DevIntern issue report",
};

export function formatStageLabel(stage: string): string {
  return (STAGE_LABELS as Record<string, string>)[stage] ?? stage;
}

/** Compact human-readable byte size for a log file. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Tone for a run or stage status (mirrors the shared badges). */
export function statusTone(status: RunRecord["status"] | StageStatus): StatusTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
      return "danger";
    case "deferred":
      return "warning";
    case "escalated":
      return "attention";
    case "in_progress":
      return "info";
    default:
      return "neutral";
  }
}

/**
 * Human title for the run: the activity-board title when present, otherwise the
 * first markdown H1 of the task description (local tasks put their title there).
 */
export function runTitle(
  run: Pick<RunRecord, "taskTitle" | "taskDescription">,
): string | undefined {
  if (run.taskTitle?.trim()) {
    return run.taskTitle.trim();
  }
  const match = /^#\s+(.+)$/m.exec(run.taskDescription ?? "");
  return match?.[1]?.trim() || undefined;
}

/** Attempt number for this run and how many attempts the transcripts span. */
export function attemptInfo(
  run: RunRecord,
  logs: HarnessLogFile[],
): { attempt?: number; total?: number } {
  const own = (run as { attempt?: number }).attempt;
  const fromLogs = logs.find((log) => log.runId === run.id && log.attempt !== undefined)?.attempt;
  const attempt = own ?? fromLogs;
  const attempts = new Set(logs.map((log) => log.attempt).filter((a) => a !== undefined));
  const total = attempts.size > 1 ? Math.max(...attempts, attempt ?? 0) : undefined;
  return { attempt, total };
}

/** A summary that deserves its own paragraph rather than a one-line preview. */
export function isLongSummary(summary: string | undefined): boolean {
  return summary !== undefined && (summary.length > 160 || summary.includes("\n"));
}

/** Duration a stage itself reports in its detail payload, if any (never inferred). */
export function reportedDuration(
  stage: Pick<RunStageRecord, "stage" | "detail">,
): number | undefined {
  if (!stage.detail) {
    return undefined;
  }
  const field = parseStageDetail(stage.stage, stage.detail).fields?.find(
    (f) => f.value.kind === "duration",
  );
  return field?.value.kind === "duration" ? field.value.ms : undefined;
}

/** Reference tab label for the run's task text: a prompt for prompt automations. */
export function taskTabLabel(origin: RunRecord["origin"]): string {
  return origin === "scheduled" || origin === "manual" ? "Prompt" : "Task description";
}

/**
 * When a stage's work began: the recorded start, or for records written before
 * starts were captured, the creation time less any duration the stage reports
 * (an old implementation record replaced at the end of a run still sorts near
 * the start), else the creation time.
 */
export function stageStartedAt(
  stage: Pick<RunStageRecord, "stage" | "detail" | "createdAt" | "startedAt">,
): number {
  if (stage.startedAt !== undefined) return stage.startedAt;
  const duration = reportedDuration(stage);
  return duration !== undefined && duration >= 0 ? stage.createdAt - duration : stage.createdAt;
}

/** Stages in the order their work began; ties keep record order. */
export function orderStages<T extends RunStageRecord>(stages: T[]): T[] {
  return stages
    .map((stage, index) => ({ stage, index, start: stageStartedAt(stage) }))
    .sort((a, b) => a.start - b.start || a.index - b.index)
    .map((entry) => entry.stage);
}

/**
 * Round number for each stage whose kind occurs more than once (two
 * verification passes become rounds 1 and 2), keyed by stage id. Pass stages
 * already in timeline order.
 */
export function stageRounds(stages: RunStageRecord[]): Map<number, number> {
  const totals = new Map<RunStageRecord["stage"], number>();
  for (const stage of stages) totals.set(stage.stage, (totals.get(stage.stage) ?? 0) + 1);
  const seen = new Map<RunStageRecord["stage"], number>();
  const rounds = new Map<number, number>();
  for (const stage of stages) {
    if ((totals.get(stage.stage) ?? 0) < 2) continue;
    const round = (seen.get(stage.stage) ?? 0) + 1;
    seen.set(stage.stage, round);
    rounds.set(stage.id, round);
  }
  return rounds;
}
