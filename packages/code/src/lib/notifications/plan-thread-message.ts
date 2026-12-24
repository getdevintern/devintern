/**
 * The messages sent back to the T3 Code thread of an orchestrator plan: its
 * final result, a question that needs a person, or a blocker without one.
 * Every free-text field is redacted and capped; the dashboard has the rest.
 */

import { redactText } from "@devintern/utils";

import type { PlanQuestion } from "../state/plan-supervision";
import type { PlanReportOutcome } from "../state/plans";
import type { PlanTaskView, PlanView } from "../plans/plan-view";
import {
  MAX_RECOMMENDATION_REASON_CHARS,
  recommendationLines,
} from "../plans/question-recommendation";

/** Longest message sent to a thread. */
export const MAX_PLAN_THREAD_MESSAGE_CHARS = 4_000;
const MAX_TITLE_CHARS = 120;
const MAX_QUESTION_CHARS = 1_500;
const MAX_OPTION_CHARS = 200;
const MAX_OPTIONS = 10;

type PlanFacts = Pick<PlanView, "id" | "title">;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Redacted before it is clipped, so a cut cannot leave half a credential unrecognized. */
function singleLine(text: string, max: number): string {
  return clip(redactText(text.replace(/\s+/g, " ").trim()), max);
}

/** Where the rest of the plan can be read: its dashboard page, else the CLI. */
function detailsLine(planId: string, url: string | undefined): string {
  return url && redactText(url) === url
    ? `Plan: ${url}`
    : `Plan details: devintern worker plans show ${planId}`;
}

function taskLine(task: PlanTaskView): string {
  const pr = task.result?.prUrl;
  const link = pr && redactText(pr) === pr ? pr : "no PR";
  const status = task.status.replace(/_/g, " ");
  return `- ${task.localId} ${singleLine(task.title, MAX_TITLE_CHARS)}: ${status}, ${link}`;
}

/**
 * The plan ended as completed or blocked: outcome and one line per task.
 *
 * @param view - The plan with its tasks and their results
 * @param outcome - How the final report states it ended
 * @param url - Dashboard page of the plan, when the dashboard is on
 */
export function buildPlanEndMessage(
  view: Pick<PlanView, "id" | "title" | "tasks" | "progress">,
  outcome: Exclude<PlanReportOutcome, "cancelled">,
  url: string | undefined,
): string {
  const label = outcome === "completed" ? "completed" : "ended blocked: some tasks did not finish";
  const head = [
    `[DevIntern automated result] Plan ${view.id} — ${singleLine(view.title, MAX_TITLE_CHARS)}`,
    `Outcome: ${label} (${view.progress.done} of ${view.progress.total} tasks done)`,
    "Tasks:",
  ];
  const details = detailsLine(view.id, url);
  const omittedLine = (count: number) =>
    `…and ${count} more task${count === 1 ? "" : "s"}; see the plan for the rest.`;
  let room =
    MAX_PLAN_THREAD_MESSAGE_CHARS -
    [...head, omittedLine(view.tasks.length), details].join("\n").length;
  const lines: string[] = [];
  for (const task of view.tasks) {
    const line = taskLine(task);
    if (line.length + 1 > room) break;
    room -= line.length + 1;
    lines.push(line);
  }
  const omitted = view.tasks.length - lines.length;
  return [...head, ...lines, ...(omitted > 0 ? [omittedLine(omitted)] : []), details].join("\n");
}

/**
 * The plan waits for a person's answer to `question`.
 *
 * @param plan - Id and title of the plan
 * @param question - The open question
 * @param url - Dashboard page of the plan, when the dashboard is on
 */
export function buildPlanQuestionMessage(
  plan: PlanFacts,
  question: Pick<PlanQuestion, "id" | "question" | "options" | "recommendation">,
  url: string | undefined,
): string {
  const options = question.options.slice(0, MAX_OPTIONS);
  const { recommendation } = question;
  return [
    `[DevIntern automated message] Plan ${plan.id} — ${singleLine(plan.title, MAX_TITLE_CHARS)} needs a decision`,
    `Question ${question.id}: ${clip(redactText(question.question.trim()), MAX_QUESTION_CHARS)}`,
    ...(options.length > 0
      ? ["Options:", ...options.map((option) => `- ${singleLine(option, MAX_OPTION_CHARS)}`)]
      : []),
    ...recommendationLines(
      recommendation && {
        option: singleLine(recommendation.option, MAX_OPTION_CHARS),
        ...(recommendation.reason
          ? { reason: singleLine(recommendation.reason, MAX_RECOMMENDATION_REASON_CHARS) }
          : {}),
      },
    ),
    "Ask the user how to answer. Do not invent an answer or pick an option yourself" +
      (recommendation ? ", not even the recommended one." : "."),
    `Once they decide, pass their answer to the answer_plan_question tool (planId "${plan.id}", ` +
      `questionId ${question.id}), or they can answer in the dashboard.`,
    detailsLine(plan.id, url),
  ].join("\n");
}

/**
 * The plan is blocked and no open question covers the blocker.
 *
 * @param plan - Id and title of the plan
 * @param reason - What blocks it
 * @param url - Dashboard page of the plan, when the dashboard is on
 */
export function buildPlanBlockedMessage(
  plan: PlanFacts,
  reason: string,
  url: string | undefined,
): string {
  return [
    `[DevIntern automated message] Plan ${plan.id} — ${singleLine(plan.title, MAX_TITLE_CHARS)} is blocked`,
    clip(redactText(reason.trim()), MAX_QUESTION_CHARS),
    "Tell the user and ask them how to continue. Do not decide for them.",
    detailsLine(plan.id, url),
  ].join("\n");
}
