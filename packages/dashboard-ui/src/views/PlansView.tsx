import { ListTree } from "lucide-react";

import { DemoComposer, OrchestratorComposer } from "@/components/plans/OrchestratorComposer";
import { EmptyState, StatusPill } from "@/components/shared";
import { PlanStatusPill, progressLabel, SupervisorStatePill } from "@/components/plans/plan-status";
import { usePoll } from "@/lib/api";
import { isDemoMode } from "@/lib/demo";
import { DOCS_URL } from "@/lib/feedback-links";
import { PLANS_URL } from "@/lib/plans";
import type { PlanSummary, PlansResponse } from "@/lib/plans";
import { planHash } from "@/lib/routes";
import { formatAge } from "@/lib/utils";

/** How often the list re-reads the plans (task progress changes while workers run). */
const POLL_MS = 5000;

/** Plan status, plus what an active plan's supervisor is doing and how many questions are open. */
function PlanPills({ plan }: { plan: PlanSummary }) {
  return (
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
  );
}

/** "2h ago" for when a plan was created. */
function createdLabel(plan: PlanSummary, now: number): string {
  return `${formatAge(plan.createdAt, now)} ago`;
}

/**
 * The plans: title, status, progress, and age. A table from `md` up; narrow
 * screens get a stacked list, where the title has the full width.
 */
export function PlansTable({ plans, now }: { plans: PlanSummary[]; now: number }) {
  return (
    // One element, so a parent's `space-y-*` adds no gap for the hidden layout.
    <div>
      <div className="hidden overflow-hidden rounded-lg border border-border bg-card md:block">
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
                  <PlanPills plan={plan} />
                </td>
                <td className="px-4 py-2.5 tabular-nums">{progressLabel(plan.progress)}</td>
                <td className="px-4 py-2.5 text-muted-foreground">{createdLabel(plan, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="overflow-hidden rounded-lg border border-border bg-card md:hidden">
        {plans.map((plan) => (
          <li
            key={plan.id}
            className="relative space-y-1.5 border-b border-border px-4 py-3.5 last:border-b-0 hover:bg-hover"
          >
            {/* The link's ::after covers the entry, so a tap anywhere opens the plan. */}
            <a
              className="block font-medium text-primary [overflow-wrap:anywhere] after:absolute after:inset-0"
              href={planHash(plan.id)}
            >
              {plan.title}
            </a>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
              <PlanPills plan={plan} />
              <span className="whitespace-nowrap tabular-nums">{progressLabel(plan.progress)}</span>
              <span className="whitespace-nowrap">{createdLabel(plan, now)}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const ORCHESTRATOR_DOCS_URL = `${DOCS_URL}/orchestrator`;

const STEPS = [
  "Describe the work.",
  "Review the plan the assistant proposes and enqueue it.",
  "The supervisor runs it, asks you when unsure, and writes a final report.",
];

/** How plans work, for a workspace that has none yet. */
function GettingStarted() {
  return (
    <div className="space-y-3 text-[0.8125rem]" data-testid="plans-getting-started">
      <ol className="list-decimal space-y-1 pl-5">
        {STEPS.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <p className="text-muted-foreground">
        A terminal agent connected to <code className="font-mono">devintern mcp</code> can also
        propose plans.
      </p>
      <a
        className="text-primary underline-offset-2 hover:underline"
        href={ORCHESTRATOR_DOCS_URL}
        target="_blank"
        rel="noreferrer"
      >
        Orchestrator docs
      </a>
    </div>
  );
}

function PlanList() {
  const { data, error, loading } = usePoll<PlansResponse>(PLANS_URL, POLL_MS);
  const empty = data?.plans.length === 0;
  return (
    <div className="space-y-4">
      {/* Stays mounted across polls, so typed text survives them. */}
      <OrchestratorComposer compact={!empty} />
      {error ? (
        <EmptyState title="Could not load plans" body={error} />
      ) : loading && !data ? (
        <p className="text-sm text-muted-foreground">Loading plans…</p>
      ) : !data || empty ? (
        <GettingStarted />
      ) : (
        <PlansTable plans={data.plans} now={Date.now()} />
      )}
    </div>
  );
}

export function PlansView() {
  if (isDemoMode()) {
    return (
      <div className="space-y-4">
        <DemoComposer />
        <EmptyState
          icon={ListTree}
          title="The orchestrator is not part of the demo"
          body="The orchestrator runs plans: dependent tasks under one goal, with a supervisor you can steer."
        />
      </div>
    );
  }
  return <PlanList />;
}
