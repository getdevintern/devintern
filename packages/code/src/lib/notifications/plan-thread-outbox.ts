/**
 * The outbox of orchestrator plan messages for the thread reporter. A
 * message's text is built when it is about to be sent, from the plan as it is
 * then, so a question answered in the meantime is dropped and the final
 * message carries the tasks' pull requests.
 */

import type { Database } from "bun:sqlite";

import { readPlanView } from "../plans/plan-view";
import { reportOutcome } from "../plans/plan-report";
import { PlanStore } from "../state/plans";
import { PlanThreadReportStore } from "../state/plan-thread-reports";
import type { PlanThreadReport } from "../state/plan-thread-reports";
import { dashboardUrlFor } from "../worker/service-report";
import {
  buildPlanBlockedMessage,
  buildPlanEndMessage,
  buildPlanQuestionMessage,
} from "./plan-thread-message";
import type { ThreadOutbox } from "./thread-outbox";

function planUrl(workspaceDir: string, planId: string): string | undefined {
  const base = dashboardUrlFor(workspaceDir);
  return base ? `${base.replace(/\/+$/, "")}/#/plans/${encodeURIComponent(planId)}` : undefined;
}

function planMessage(workspaceDir: string, plans: PlanStore, row: PlanThreadReport): string | null {
  const plan = plans.get(row.planId);
  if (!plan) return null;
  const url = planUrl(workspaceDir, plan.id);
  if (row.kind === "end") {
    if (plan.status !== "completed") return null;
    const view = readPlanView(workspaceDir, plan.id);
    if (!view) return null;
    const outcome = plans.report(plan.id)?.outcome ?? reportOutcome(view);
    return outcome === "cancelled" ? null : buildPlanEndMessage(view, outcome, url);
  }
  if (plan.status !== "active") return null;
  if (row.kind === "blocked") return buildPlanBlockedMessage(plan, row.detail ?? "", url);
  const question =
    row.questionId === undefined ? null : plans.supervision().getQuestion(row.questionId);
  if (!question || question.status !== "open") return null;
  return buildPlanQuestionMessage(plan, question, url);
}

/**
 * The plan message outbox on the reporter's connection.
 *
 * @param db - Reporter-owned connection to the workspace `queue.db`
 * @param workspaceDir - Workspace home (plan views and the dashboard link)
 */
export function planThreadOutbox(
  db: Database,
  workspaceDir: string,
): ThreadOutbox<PlanThreadReport> {
  const plans = PlanStore.attach(db);
  const store = new PlanThreadReportStore(db);
  return {
    label: (row) =>
      row.questionId === undefined
        ? `plan ${row.planId} (${row.kind})`
        : `plan ${row.planId} (question ${row.questionId})`,
    messageFor: (row) => planMessage(workspaceDir, plans, row),
    listDuePending: (now, limit) => store.listDuePending(now, limit),
    beginAttempt: (row, now) => store.beginAttempt(row, now),
    markSending: (row, now) => store.markSending(row, now),
    recoverInterruptedSending: (now, error) => store.recoverInterruptedSending(now, error),
    markSent: (row, now) => store.markSent(row, now),
    markRetry: (row, now, nextAttemptAt, error) => store.markRetry(row, now, nextAttemptAt, error),
    markGaveUp: (row, now, error) => store.markGaveUp(row, now, error),
    markDropped: (row, now) => {
      store.markDropped(row, now);
    },
    prune: (now, olderThanMs) => {
      store.prune(now, olderThanMs);
    },
  };
}
