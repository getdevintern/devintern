/**
 * Notifications of the plan supervisor, through the existing notification
 * store: an open question and a blocked plan show in the dashboard inbox and
 * reach Slack, email or a webhook when `[notifications]` delivers them.
 * Every call is best-effort (`safely`): a notification must never fail the
 * supervisor.
 */

import type { Database } from "bun:sqlite";

import { NotificationEmitter, safely } from "../notifications/emitter";
import type { PlanQuestion } from "../state/plan-supervision";

/** A plan as the notifications name it. */
export interface NotifiedPlan {
  id: string;
  title: string;
  /** Dashboard page of the plan (`http://…/#/plans/<id>`), when the dashboard is on. */
  url?: string;
}

function links(plan: NotifiedPlan) {
  return [{ label: plan.title, ...(plan.url ? { url: plan.url } : {}) }];
}

function questionSubject(questionId: number): string {
  return `plan-question:${questionId}`;
}

/** An open question needs a person. */
export function notifyPlanQuestion(
  db: Database,
  plan: NotifiedPlan,
  question: PlanQuestion,
  now?: () => number,
): void {
  safely("plan-question", () => {
    new NotificationEmitter(db, now).emit({
      kind: "plan_question",
      severity: "high",
      groupKey: `plan_question:${question.id}`,
      subject: questionSubject(question.id),
      title: `Plan "${plan.title}" has a question`,
      body: question.question,
      links: links(plan),
    });
  });
}

/** Dependents of a failed or cancelled task cannot start: the plan is stuck. */
export function notifyPlanBlocked(
  db: Database,
  plan: NotifiedPlan,
  reason: string,
  now?: () => number,
): void {
  safely("plan-blocked", () => {
    new NotificationEmitter(db, now).emit({
      kind: "plan_blocked",
      severity: "high",
      groupKey: `plan_blocked:${plan.id}`,
      subject: `plan:${plan.id}`,
      title: `Plan "${plan.title}" is blocked`,
      body: reason,
      links: links(plan),
    });
  });
}

/** The plan ended: its final report goes to the inbox and the delivery channels. */
export function notifyPlanReport(
  db: Database,
  plan: NotifiedPlan,
  report: { outcome: "completed" | "blocked" | "cancelled"; markdown: string },
  now?: () => number,
): void {
  const verb = { completed: "is complete", blocked: "ended blocked", cancelled: "was cancelled" };
  safely("plan-report", () => {
    new NotificationEmitter(db, now).emit({
      kind: "plan_report",
      severity: "normal",
      groupKey: `plan_report:${plan.id}`,
      subject: `plan-report:${plan.id}`,
      title: `Plan "${plan.title}" ${verb[report.outcome]}`,
      body: report.markdown,
      links: links(plan),
    });
  });
}

/** A question was answered (or closed): its notification is done. */
export function resolvePlanQuestionNotification(
  db: Database,
  questionId: number,
  now?: () => number,
): void {
  safely("plan-question-resolve", () => {
    new NotificationEmitter(db, now).resolve({
      kinds: ["plan_question"],
      subject: questionSubject(questionId),
    });
  });
}

/** The plan moved on (completed, cancelled, or its blocker was answered). */
export function resolvePlanBlockedNotification(
  db: Database,
  planId: string,
  now?: () => number,
): void {
  safely("plan-blocked-resolve", () => {
    new NotificationEmitter(db, now).resolve({
      kinds: ["plan_blocked"],
      subject: `plan:${planId}`,
    });
  });
}
