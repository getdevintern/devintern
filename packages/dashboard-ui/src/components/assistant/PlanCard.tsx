/**
 * Card for a plan the assistant proposed (`tool-proposePlan`): the tasks as an
 * indented dependency list, the proposal's warnings, the contract, and an
 * Enqueue button that needs `act`. Enqueueing is atomic and repeatable on the
 * server, so a retry after a failed request is safe. On mount the card reads
 * the plan's live state, so a reopened chat shows it already enqueued.
 */

import { useEffect, useRef, useState } from "react";
import { ListTree } from "lucide-react";

import { Response } from "@/components/ai/response";
import { PlanStatusPill } from "@/components/plans/plan-status";
import { Button } from "@/components/ui/button";
import { useAccessGate } from "@/lib/access";
import { CodeAndLinks } from "@/lib/markdown";
import type { PlanProposal } from "@/lib/assistant-proposals";
import { dependencyOutline, enqueuePlan, planUrl } from "@/lib/plans";
import type { PlanActionResult, PlanStatus } from "@/lib/plans";
import { planHash } from "@/lib/routes";
import { cn } from "@/lib/utils";

/** The plan's stored status, or null when it cannot be read. */
async function fetchPlanStatus(planId: string, signal: AbortSignal): Promise<PlanStatus | null> {
  try {
    const response = await fetch(planUrl(planId), { signal, credentials: "same-origin" });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const status =
      typeof body === "object" && body !== null ? (body as { status?: unknown }).status : null;
    return status === "draft" ||
      status === "active" ||
      status === "completed" ||
      status === "cancelled"
      ? status
      : null;
  } catch {
    return null;
  }
}

export function PlanCard({ plan }: { plan: PlanProposal }) {
  const gate = useAccessGate("act");
  const [stored, setStored] = useState<PlanStatus | null>(null);
  const [result, setResult] = useState<PlanActionResult | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetchPlanStatus(plan.planId, controller.signal).then((status) => {
      if (!controller.signal.aborted) setStored(status);
    });
    return () => controller.abort();
  }, [plan.planId]);

  const status: PlanStatus | null = result?.ok ? result.status : stored;
  const enqueued = status !== null && status !== "draft";

  const enqueue = async () => {
    if (busy.current || enqueued) return;
    busy.current = true;
    setPending(true);
    const outcome = await enqueuePlan(plan.planId);
    setResult(outcome);
    setPending(false);
    // A failed request leaves the card usable; success ends it.
    busy.current = outcome.ok;
  };

  return (
    <section
      className="w-full space-y-2.5 rounded-lg border border-border-strong bg-card p-3"
      data-plan-id={plan.planId}
      aria-label="Proposed plan"
    >
      <header className="flex flex-wrap items-center gap-2 text-xs font-semibold text-foreground">
        <span className="text-primary" aria-hidden="true">
          <ListTree className="size-4" />
        </span>
        Proposed plan
        {status ? <PlanStatusPill status={status} /> : null}
      </header>
      <div>
        <p className="text-sm font-medium">{plan.title}</p>
        <Response mode="static" className="mt-0.5 [&_p]:whitespace-pre-wrap">
          {plan.goal}
        </Response>
      </div>
      <ul aria-label="Tasks" className="space-y-1 text-xs">
        {dependencyOutline(plan.tasks).map(({ task, depth }) => (
          <li
            key={task.localId}
            data-task={task.localId}
            data-depth={depth}
            style={{ marginLeft: `${depth * 1}rem` }}
            className="rounded border border-border bg-raised px-2 py-1"
          >
            <span className="font-medium">{task.title}</span>{" "}
            <code className="text-muted-foreground">{task.localId}</code>{" "}
            <span className="text-muted-foreground">in {task.repo}</span>
            {task.dependsOn.length > 0 ? (
              <span className="block text-muted-foreground">
                after {task.dependsOn.join(", ")}
                {task.dependencyMode ? ` (${task.dependencyMode})` : ""}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {plan.warnings.length > 0 ? (
        <ul
          aria-label="Warnings"
          className="space-y-1 rounded-md border border-warning-border bg-warning-subtle px-2.5 py-1.5 text-xs text-warning"
        >
          {plan.warnings.map((warning) => (
            <li key={warning}>
              <CodeAndLinks>{warning}</CodeAndLinks>
            </li>
          ))}
        </ul>
      ) : null}
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">Shared contract</summary>
        <Response mode="static" className="mt-1 text-xs [&_p]:whitespace-pre-wrap">
          {plan.contract}
        </Response>
      </details>
      {result ? (
        <p
          role="status"
          data-outcome={result.ok ? "enqueued" : "error"}
          className={cn(
            "rounded-md border px-2.5 py-1.5 text-xs",
            result.ok
              ? "border-success-border bg-success-subtle text-success"
              : "border-danger-border bg-danger-subtle text-danger",
          )}
        >
          {result.ok ? result.message : `Could not enqueue: ${result.error}`}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {enqueued ? null : (
          <Button
            type="button"
            size="sm"
            disabled={pending || !gate.allowed}
            title={gate.hint}
            aria-busy={pending}
            onClick={() => void enqueue()}
          >
            {pending ? "Enqueue…" : "Enqueue"}
          </Button>
        )}
        <a className="text-xs text-primary" href={planHash(plan.planId)}>
          {enqueued ? "Open in Orchestrator" : "Open plan"}
        </a>
      </div>
    </section>
  );
}
