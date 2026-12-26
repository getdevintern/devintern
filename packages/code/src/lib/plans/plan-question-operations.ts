/**
 * The plan operations that keep a terminal agent attached to a plan:
 * `list_plan_questions`, `answer_plan_question`, `dismiss_plan_question`,
 * `instruct_plan_supervisor` and `wait_for_plan`. The questions are the ones the supervisor put to the
 * person; the agent relays them to its user and passes the answer back. An
 * answer given here closes the question in the dashboard too (one store), and
 * one given in the dashboard closes it here.
 */

import { z } from "zod";

import { isDismissedQuestion } from "../state/plan-supervision";
import type { PlanQuestion } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import { MAX_MCP_WAIT_SECONDS } from "../workspace/mcp-settings";
import { workspaceDbPath } from "../workspace/paths";
import { answerPlanQuestion, dismissPlanQuestion, MAX_ANSWER_CHARS } from "./plan-controls";
import { InstructionMessage, instructPlanSupervisor } from "./plan-instruct";
import { definePlanOperation, READS, WRITES } from "./plan-operation";
import type { PlanOperation } from "./plan-operation";
import { readPlanView } from "./plan-view";
import { waitForPlan } from "./plan-wait";

const PlanId = z.string().min(1).max(100).describe("Plan id (`plan_…`)");

/** A question as the operations return it. */
function questionDocument(question: PlanQuestion) {
  return {
    id: question.id,
    question: question.question,
    options: question.options,
    ...(question.recommendation ? { recommendation: question.recommendation } : {}),
    status: question.status,
    askedBy: question.askedBy,
    createdAt: question.createdAt,
    ...(question.taskKey ? { taskKey: question.taskKey } : {}),
    ...(question.answer !== undefined ? { answer: question.answer } : {}),
    ...(question.answeredBy ? { answeredBy: question.answeredBy } : {}),
    ...(isDismissedQuestion(question) ? { dismissed: true } : {}),
  };
}

const listQuestionsOperation = definePlanOperation({
  name: "list_plan_questions",
  title: "List plan questions",
  description:
    "The questions a plan's supervisor put to the person, oldest first. By default only open " +
    "ones. Relay an open question to your user with its options and, when it has one, the " +
    "supervisor's `recommendation` (`option` and `reason`), then pass their answer to " +
    "answer_plan_question. The recommendation is advice: the user still decides.",
  inputShape: {
    planId: PlanId,
    status: z
      .enum(["open", "answered", "all"])
      .default("open")
      .describe("Which questions to list: open (default), answered, or all"),
  },
  output: z.looseObject({ planId: z.string(), questions: z.array(z.looseObject({})) }),
  hints: READS,
  errorCodes: ["not_found"],
  run: ({ planId, status }, { workspaceDir }, fail) => {
    const plans = new PlanStore(workspaceDbPath(workspaceDir), { readonly: true });
    try {
      if (!plans.get(planId)) return fail("not_found", `plan ${planId} not found`);
      const questions = plans
        .supervision()
        .questions(planId, status === "all" ? undefined : status);
      return { planId, questions: questions.map(questionDocument) };
    } finally {
      plans.close();
    }
  },
});

const answerQuestionOperation = definePlanOperation({
  name: "answer_plan_question",
  title: "Answer plan question",
  description:
    "Answer an open plan question with what your user decided (one of its options, or their own " +
    "words). The supervisor acts on the answer right away, and the question closes everywhere, " +
    "including the dashboard. Only answer with what the user said; ask them when unsure.",
  inputShape: {
    planId: PlanId,
    questionId: z.number().int().positive().describe("Id of the open question to answer"),
    answer: z
      .string()
      .min(1)
      .max(2000)
      .describe("What the user decided: one of the question options, or their own words"),
  },
  output: z.looseObject({ planId: z.string(), questionId: z.number(), status: z.string() }),
  hints: WRITES,
  errorCodes: ["not_found", "conflict", "invalid_arguments"],
  run: ({ planId, questionId, answer }, { workspaceDir, answerActor }, fail) => {
    const outcome = answerPlanQuestion(workspaceDir, planId, questionId, answer, answerActor);
    if (!outcome.ok) {
      return fail(
        outcome.code === "not_found"
          ? "not_found"
          : outcome.code === "not_open"
            ? "conflict"
            : "invalid_arguments",
        outcome.error,
        outcome.questionMissing ? { missing: "question" } : {},
      );
    }
    return { planId, questionId, status: "answered", answeredBy: answerActor };
  },
});

const dismissQuestionOperation = definePlanOperation({
  name: "dismiss_plan_question",
  title: "Dismiss plan question",
  description:
    "Close an open plan question without answering it, because your user says it no longer " +
    "matters. It stops blocking the supervisor and no turn runs for it; later turns see it as " +
    "dismissed, not as something to act on. Only dismiss when the user asked for it.",
  inputShape: {
    planId: PlanId,
    questionId: z.number().int().positive().describe("Id of the open question to dismiss"),
    reason: z
      .string()
      .max(MAX_ANSWER_CHARS)
      .optional()
      .describe("Why it no longer matters, recorded with the question"),
  },
  output: z.looseObject({
    planId: z.string(),
    questionId: z.number(),
    status: z.string(),
    dismissed: z.boolean(),
  }),
  hints: WRITES,
  errorCodes: ["not_found", "conflict", "invalid_arguments"],
  run: ({ planId, questionId, reason }, { workspaceDir, answerActor }, fail) => {
    const outcome = dismissPlanQuestion(workspaceDir, planId, questionId, reason, answerActor);
    if (!outcome.ok) {
      return fail(
        outcome.code === "not_found"
          ? "not_found"
          : outcome.code === "not_open"
            ? "conflict"
            : "invalid_arguments",
        outcome.error,
        outcome.questionMissing ? { missing: "question" } : {},
      );
    }
    return {
      planId,
      questionId,
      status: outcome.question.status,
      dismissed: true,
      answeredBy: outcome.question.answeredBy,
    };
  },
});

const instructOperation = definePlanOperation({
  name: "instruct_plan_supervisor",
  title: "Instruct plan supervisor",
  description:
    "Give an enqueued plan's supervisor an instruction in your user's words (for example 'retry " +
    "t2 and tell t3 to use the new API'). It handles it in its next turn, within its usual " +
    "rules: it can retry failed tasks, rewrite pending briefs, add dependencies and fix-up " +
    "tasks, and amend the contract; anything else (cancelling a running task, merging PRs, " +
    "changing config) becomes a question for the person. Refused on a draft, completed, " +
    "cancelled or paused plan. Its reply appears in get_plan under supervisor.instructions.",
  inputShape: {
    planId: PlanId,
    message: InstructionMessage.describe("What your user wants the supervisor to do"),
  },
  output: z.looseObject({ planId: z.string(), instructionId: z.number(), status: z.string() }),
  hints: WRITES,
  errorCodes: ["not_found", "invalid_arguments", "conflict"],
  run: ({ planId, message }, { workspaceDir, answerActor }, fail) => {
    const outcome = instructPlanSupervisor(workspaceDir, planId, { message }, answerActor);
    if (!outcome.ok) {
      return fail(
        outcome.code === "not_found"
          ? "not_found"
          : outcome.code === "invalid"
            ? "invalid_arguments"
            : "conflict",
        outcome.error,
        outcome.code === "not_active" && outcome.status === "draft"
          ? { refusedBy: "draft_plan" }
          : {},
      );
    }
    return {
      planId,
      instructionId: outcome.instruction.id,
      status: "recorded",
      actor: answerActor,
    };
  },
});

const WAIT_DESCRIPTION = [
  "Wait for a plan to end, a question to open, or the timeout, whichever comes first.",
  `The wait is capped at ${MAX_MCP_WAIT_SECONDS} seconds; call it again to keep waiting.`,
  "`reason` says why it returned: completed or cancelled (the final report is included),",
  "question (open questions are listed: relay them to your user, then answer_plan_question),",
  "or timeout (`timedOut` is true). A question that is already open returns at once; pass",
  "`afterQuestionId` to wait only for questions newer than one you already relayed.",
].join(" ");

const waitOperation = definePlanOperation({
  name: "wait_for_plan",
  title: "Wait for plan",
  description: WAIT_DESCRIPTION,
  inputShape: {
    planId: PlanId,
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .describe(`Seconds to wait; capped at ${MAX_MCP_WAIT_SECONDS}`),
    afterQuestionId: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Ignore questions up to this id, so already-relayed ones do not end the wait"),
  },
  output: z.looseObject({
    planId: z.string(),
    reason: z.string(),
    timedOut: z.boolean(),
    timeoutSeconds: z.number(),
  }),
  hints: READS,
  errorCodes: ["not_found", "invalid_arguments"],
  run: async ({ planId, timeoutSeconds, afterQuestionId }, context, fail) => {
    const { workspaceDir, signal, waitPollIntervalMs } = context;
    const effective = Math.min(timeoutSeconds, MAX_MCP_WAIT_SECONDS);
    const stopProgress = context.startProgress?.(effective);
    try {
      const outcome = await waitForPlan(workspaceDir, planId, {
        timeoutSeconds: effective,
        ...(afterQuestionId !== undefined ? { afterQuestionId } : {}),
        ...(signal ? { signal } : {}),
        ...(waitPollIntervalMs !== undefined ? { pollIntervalMs: waitPollIntervalMs } : {}),
      });
      if (outcome.kind === "unknown") return fail("not_found", `plan ${planId} not found`);
      if (outcome.kind === "draft") {
        return fail(
          "invalid_arguments",
          `plan ${planId} is a draft; enqueue it first (enqueue_plan, or ` +
            `devintern worker plans enqueue ${planId}), then wait for it`,
          { refusedBy: "draft_plan" },
        );
      }
      const view = readPlanView(workspaceDir, planId, 0);
      return {
        planId,
        reason: outcome.reason,
        timedOut: outcome.reason === "timeout",
        timeoutSeconds: effective,
        status: outcome.status,
        ...(view ? { progress: view.progress, paused: view.paused } : {}),
        questions: outcome.questions.map(questionDocument),
        ...(view?.report ? { report: view.report.markdown } : {}),
      };
    } finally {
      stopProgress?.();
    }
  },
});

/** The operations that route the supervisor's questions and wait on a plan. */
export const PLAN_QUESTION_OPERATIONS: readonly PlanOperation[] = [
  listQuestionsOperation,
  answerQuestionOperation,
  dismissQuestionOperation,
  instructOperation,
  waitOperation,
];
