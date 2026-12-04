import { StatusPill } from "@/components/shared";
import type { StatusTone } from "@/components/shared";
import type { ConformanceVerdictKind, PlanStatus, PlanTaskStatus } from "@/lib/plans";

const PLAN_TONES: Record<PlanStatus, StatusTone> = {
  draft: "neutral",
  active: "info",
  completed: "success",
  cancelled: "neutral",
};

const TASK_TONES: Record<PlanTaskStatus, StatusTone> = {
  not_enqueued: "neutral",
  pending: "warning",
  running: "info",
  done: "success",
  failed: "danger",
  cancelled: "neutral",
  pruned: "neutral",
};

const TASK_LABELS: Record<PlanTaskStatus, string> = {
  not_enqueued: "not enqueued",
  pending: "pending",
  running: "running",
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
  pruned: "settled",
};

export function PlanStatusPill({ status }: { status: PlanStatus }) {
  return (
    <StatusPill tone={PLAN_TONES[status]} live={status === "active"}>
      {status}
    </StatusPill>
  );
}

export function PlanTaskStatusPill({ status }: { status: PlanTaskStatus }) {
  return (
    <StatusPill tone={TASK_TONES[status]} live={status === "running"}>
      {TASK_LABELS[status]}
    </StatusPill>
  );
}

/** "3/7 done" for a plan's progress. */
export function progressLabel(progress: { total: number; done: number }): string {
  return `${progress.done}/${progress.total} done`;
}

const VERDICT_TONES: Record<ConformanceVerdictKind, StatusTone> = {
  conforms: "success",
  gaps: "warning",
  violates_contract: "danger",
};

const VERDICT_LABELS: Record<ConformanceVerdictKind, string> = {
  conforms: "conforms to brief",
  gaps: "gaps against brief",
  violates_contract: "violates contract",
};

export function ConformancePill({ verdict }: { verdict: ConformanceVerdictKind }) {
  return <StatusPill tone={VERDICT_TONES[verdict]}>{VERDICT_LABELS[verdict]}</StatusPill>;
}
