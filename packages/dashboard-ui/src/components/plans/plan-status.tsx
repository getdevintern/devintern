import { StatusPill } from "@/components/shared";
import type { StatusTone } from "@/components/shared";
import type {
  ConformanceVerdictKind,
  PlanStatus,
  PlanTaskStatus,
  SupervisorState,
} from "@/lib/plans";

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

export function InterfacePill({ verdict }: { verdict: "matches" | "mismatch" }) {
  return (
    <StatusPill tone={verdict === "matches" ? "success" : "danger"}>
      {verdict === "matches" ? "interfaces match" : "interface mismatch"}
    </StatusPill>
  );
}

const SUPERVISOR_LABELS: Record<SupervisorState, string> = {
  idle: "idle",
  running: "running a turn",
  waiting_for_answer: "waiting for you",
  paused: "paused",
  usage_limited: "usage-limited",
  inactive: "inactive",
};

const SUPERVISOR_TONES: Record<SupervisorState, StatusTone> = {
  idle: "neutral",
  running: "info",
  waiting_for_answer: "attention",
  paused: "warning",
  usage_limited: "warning",
  inactive: "neutral",
};

/** The supervisor's state as a pill. */
export function SupervisorStatePill({ state }: { state: SupervisorState }) {
  return (
    <StatusPill tone={SUPERVISOR_TONES[state]} live={state === "running"}>
      {SUPERVISOR_LABELS[state]}
    </StatusPill>
  );
}
