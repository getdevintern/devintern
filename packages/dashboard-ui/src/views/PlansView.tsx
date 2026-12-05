import { ListTree } from "lucide-react";

import { EmptyState, StatusPill } from "@/components/shared";
import { PlanStatusPill, progressLabel, SupervisorStatePill } from "@/components/plans/plan-status";
import { usePoll } from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { PLANS_URL } from "@/lib/plans";
import type { PlanSummary, PlansResponse } from "@/lib/plans";
import { planHash } from "@/lib/routes";
import { formatAge } from "@/lib/utils";

/** How often the list re-reads the plans (task progress changes while workers run). */
const POLL_MS = 5000;

/** The plans as a table: title, status, progress, and age. */
export function PlansTable({ plans, now }: { plans: PlanSummary[]; now: number }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <table className="w-full text-left text-[0.8125rem]">
        <thead className="border-b border-border text-xs text-muted-foreground">
          <tr>
            <th className="px-4 py-2 font-medium">Plan</th>
            <th className="px-4 py-2 font-medium">Status</th>
            <th className="px-4 py-2 font-medium">Progress</th>
            <th className="px-4 py-2 font-medium">Created</th>
          </tr>
        </thead>
        <tbody>
          {plans.map((plan) => (
            <tr key={plan.id} className="border-b border-border/70 last:border-0">
              <td className="px-4 py-2.5">
                <a className="font-medium text-primary" href={planHash(plan.id)}>
                  {plan.title}
                </a>
              </td>
              <td className="px-4 py-2.5">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <PlanStatusPill status={plan.status} />
                  {plan.status === "active" && plan.supervisorState !== "idle" ? (
                    <span data-testid="supervisor-badge" data-state={plan.supervisorState}>
                      <SupervisorStatePill state={plan.supervisorState} />
                    </span>
                  ) : null}
                  {plan.openQuestions > 0 ? (
                    <StatusPill tone="attention">
                      {plan.openQuestions} {plan.openQuestions === 1 ? "question" : "questions"}
                    </StatusPill>
                  ) : null}
                </span>
              </td>
              <td className="px-4 py-2.5 tabular-nums">{progressLabel(plan.progress)}</td>
              <td className="px-4 py-2.5 text-muted-foreground">
                {formatAge(plan.createdAt, now)} ago
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LivePlans() {
  const { data, error, loading } = usePoll<PlansResponse>(PLANS_URL, POLL_MS);
  if (error) return <EmptyState title="Could not load plans" body={error} />;
  if (loading && !data) return <p className="text-sm text-muted-foreground">Loading plans…</p>;
  if (!data || data.plans.length === 0) {
    return (
      <EmptyState
        icon={ListTree}
        title="No plans yet"
        body="Ask the assistant, or a coding agent connected to `devintern mcp`, to plan a piece of work. A plan appears here once it is proposed."
      />
    );
  }
  return <PlansTable plans={data.plans} now={Date.now()} />;
}

export function PlansView() {
  if (isDemoMode()) {
    return (
      <EmptyState
        icon={ListTree}
        title="Plans are not part of the demo"
        body="Plans group dependent tasks under one goal. Try DevIntern on your repo to see them."
      />
    );
  }
  return <LivePlans />;
}
