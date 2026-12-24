/**
 * Notifications of the plan supervisor, through the existing notification
 * store: an open question and a blocked plan show in the dashboard inbox and
 * reach the desktop, Slack or a webhook when `[notifications]` delivers them.
 * Every call is best-effort (`safely`): a notification must never fail the
 * supervisor.
 */

import type { Database } from "bun:sqlite";

import { NotificationEmitter, safely } from "../notifications/emitter";
import { PlanSupervisionStore } from "../state/plan-supervision";
import type { PlanQuestion } from "../state/plan-supervision";
import { queuePlanThreadReport } from "../state/plan-thread-reports";
import type { PlanThreadEvent } from "../state/plan-thread-reports";
import { initPlanSchema } from "../state/plans";
import { recommendationLines } from "./question-recommendation";

/** A plan as the notifications name it. */
export interface NotifiedPlan {
  id: string;
  title: string;
  /** Dashboard page of the plan (`http://…/#/plans/<id>`), when the dashboard is on. */
  url?: string;
}

/**
 * Owe the plan's T3 Code thread (if it has one) a message about `event`. The
 * worker's thread reporter delivers it; separate from the inbox notification,
 * so a failure of one does not skip the other.
 */
function queueThreadMessage(
  db: Database,
  planId: string,
  event: () => PlanThreadEvent,
  now: (() => number) | undefined,
): void {
  safely("plan-thread-message", () => {
    initPlanSchema(db);
    queuePlanThreadReport(db, planId, event(), now?.() ?? Date.now());
  });
}

/**
 * A blocker a rule also asked about is one event for the thread: its message
 * is the question's.
 */
function blockedEvent(db: Database, planId: string, reason: string): PlanThreadEvent {
  const open = new PlanSupervisionStore(
    () => db,
    () => db,
  ).questions(planId, "open");
  const question = open.find((entry) => entry.question === reason);
  return question ? { kind: "question", questionId: question.id } : { kind: "blocked", reason };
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
  queueThreadMessage(db, plan.id, () => ({ kind: "question", questionId: question.id }), now);
  safely("plan-question", () => {
    new NotificationEmitter(db, now).emit({
      kind: "plan_question",
      severity: "high",
      groupKey: `plan_question:${question.id}`,
      subject: questionSubject(question.id),
      title: `Plan "${plan.title}" has a question`,
      body: [question.question, ...recommendationLines(question.recommendation)].join("\n"),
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
  queueThreadMessage(db, plan.id, () => blockedEvent(db, plan.id, reason), now);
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
  if (report.outcome !== "cancelled") queueThreadMessage(db, plan.id, () => ({ kind: "end" }), now);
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
