/**
 * MCP tools that keep a terminal agent attached to a plan: `list_plan_questions`,
 * `answer_plan_question`, `instruct_plan_supervisor` and `wait_for_plan`. The questions are the ones the
 * supervisor put to the person; the agent relays them to its user and passes
 * the answer back. An answer given here closes the question in the dashboard
 * too (one store), and one given in the dashboard closes it here.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { answerPlanQuestion } from "../plans/plan-controls";
import { InstructionMessage, instructPlanSupervisor } from "../plans/plan-instruct";
import { waitForPlan } from "../plans/plan-wait";
import { readPlanView } from "../plans/plan-view";
import { PlanStore } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import { MAX_MCP_WAIT_SECONDS, startWaitProgress } from "./delegation-tools";
import { codedError, jsonResult, PROPOSES, READ_ONLY, withToolError } from "./tool-result";
import type { McpContext } from "./tool-result";

/** Who answers are recorded as when they arrive through MCP. */
const MCP_ANSWERER = "mcp";

const PlanId = z.string().min(1).max(100).describe("Plan id (`plan_…`)");

/** A question as the tools return it. */
function questionDocument(question: {
  id: number;
  question: string;
  options: string[];
  status: string;
  answer?: string;
  answeredBy?: string;
  askedBy: string;
  createdAt: number;
  taskKey?: string;
}) {
  return {
    id: question.id,
    question: question.question,
    options: question.options,
    status: question.status,
    askedBy: question.askedBy,
    createdAt: question.createdAt,
    ...(question.taskKey ? { taskKey: question.taskKey } : {}),
    ...(question.answer !== undefined ? { answer: question.answer } : {}),
    ...(question.answeredBy ? { answeredBy: question.answeredBy } : {}),
  };
}

function registerListQuestions(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "list_plan_questions",
    {
      title: "List plan questions",
      description:
        "The questions a plan's supervisor put to the person, oldest first. By default only open " +
        "ones. Relay an open question to your user with its options, then pass their answer to " +
        "answer_plan_question.",
      inputSchema: {
        planId: PlanId,
        status: z
          .enum(["open", "answered", "all"])
          .default("open")
          .describe("Which questions to list: open (default), answered, or all"),
      },
      outputSchema: withToolError(
        z.looseObject({ planId: z.string(), questions: z.array(z.looseObject({})) }),
      ),
      annotations: READ_ONLY,
    },
    ({ planId, status }) => {
      const plans = new PlanStore(workspaceDbPath(ctx.workspaceDir), { readonly: true });
      try {
        if (!plans.get(planId)) return codedError(ctx, "not_found", `plan ${planId} not found`);
        const questions = plans
          .supervision()
          .questions(planId, status === "all" ? undefined : status);
        return jsonResult({ planId, questions: questions.map(questionDocument) });
      } finally {
        plans.close();
      }
    },
  );
}

function registerAnswerQuestion(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "answer_plan_question",
    {
      title: "Answer plan question",
      description:
        "Answer an open plan question with what your user decided (one of its options, or their own " +
        "words). The supervisor acts on the answer right away, and the question closes everywhere, " +
        "including the dashboard. Only answer with what the user said; ask them when unsure.",
      inputSchema: {
        planId: PlanId,
        questionId: z.number().int().positive().describe("Id of the open question to answer"),
        answer: z
          .string()
          .min(1)
          .max(2000)
          .describe("What the user decided: one of the question options, or their own words"),
      },
      outputSchema: withToolError(
        z.looseObject({ planId: z.string(), questionId: z.number(), status: z.string() }),
      ),
      annotations: { ...PROPOSES, idempotentHint: false },
    },
    ({ planId, questionId, answer }) => {
      const outcome = answerPlanQuestion(
        ctx.workspaceDir,
        planId,
        questionId,
        answer,
        MCP_ANSWERER,
      );
      if (!outcome.ok) {
        return codedError(
          ctx,
          outcome.code === "not_found"
            ? "not_found"
            : outcome.code === "not_open"
              ? "conflict"
              : "invalid_arguments",
          outcome.error,
        );
      }
      return jsonResult({
        planId,
        questionId,
        status: "answered",
        answeredBy: MCP_ANSWERER,
      });
    },
  );
}

function registerInstructSupervisor(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "instruct_plan_supervisor",
    {
      title: "Instruct plan supervisor",
      description:
        "Give an enqueued plan's supervisor an instruction in your user's words (for example 'retry " +
        "t2 and tell t3 to use the new API'). It handles it in its next turn, within its usual " +
        "rules: it can retry failed tasks, rewrite pending briefs, add dependencies and fix-up " +
        "tasks, and amend the contract; anything else (cancelling a running task, merging PRs, " +
        "changing config) becomes a question for the person. Refused on a draft, completed, " +
        "cancelled or paused plan. Its reply appears in get_plan under supervisor.instructions.",
      inputSchema: {
        planId: PlanId,
        message: InstructionMessage.describe("What your user wants the supervisor to do"),
      },
      outputSchema: withToolError(
        z.looseObject({ planId: z.string(), instructionId: z.number(), status: z.string() }),
      ),
      annotations: { ...PROPOSES, idempotentHint: false },
    },
    ({ planId, message }) => {
      const outcome = instructPlanSupervisor(ctx.workspaceDir, planId, { message }, MCP_ANSWERER);
      if (!outcome.ok) {
        return codedError(
          ctx,
          outcome.code === "not_found"
            ? "not_found"
            : outcome.code === "invalid"
              ? "invalid_arguments"
              : "conflict",
          outcome.error,
        );
      }
      return jsonResult({
        planId,
        instructionId: outcome.instruction.id,
        status: "recorded",
        actor: MCP_ANSWERER,
      });
    },
  );
}

const WAIT_DESCRIPTION = [
  "Wait for a plan to end, a question to open, or the timeout, whichever comes first.",
  `The wait is capped at ${MAX_MCP_WAIT_SECONDS} seconds; call it again to keep waiting.`,
  "`reason` says why it returned: completed or cancelled (the final report is included),",
  "question (open questions are listed: relay them to your user, then answer_plan_question),",
  "or timeout (`timedOut` is true). A question that is already open returns at once; pass",
  "`afterQuestionId` to wait only for questions newer than one you already relayed.",
].join(" ");

function registerWaitForPlan(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "wait_for_plan",
    {
      title: "Wait for plan",
      description: WAIT_DESCRIPTION,
      inputSchema: {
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
      outputSchema: withToolError(
        z.looseObject({
          planId: z.string(),
          reason: z.string(),
          timedOut: z.boolean(),
          timeoutSeconds: z.number(),
        }),
      ),
      annotations: READ_ONLY,
    },
    async ({ planId, timeoutSeconds, afterQuestionId }, extra) => {
      const effective = Math.min(timeoutSeconds, MAX_MCP_WAIT_SECONDS);
      const stopProgress = startWaitProgress(extra, effective);
      try {
        const outcome = await waitForPlan(ctx.workspaceDir, planId, {
          timeoutSeconds: effective,
          ...(afterQuestionId !== undefined ? { afterQuestionId } : {}),
          signal: extra.signal,
          ...(ctx.waitPollIntervalMs !== undefined
            ? { pollIntervalMs: ctx.waitPollIntervalMs }
            : {}),
        });
        if (outcome.kind === "unknown") {
          return codedError(ctx, "not_found", `plan ${planId} not found`);
        }
        if (outcome.kind === "draft") {
          return codedError(
            ctx,
            "invalid_arguments",
            `plan ${planId} is a draft; enqueue it (enqueue_plan) before waiting for it`,
          );
        }
        const view = readPlanView(ctx.workspaceDir, planId, 0);
        return jsonResult({
          planId,
          reason: outcome.reason,
          timedOut: outcome.reason === "timeout",
          timeoutSeconds: effective,
          status: outcome.status,
          ...(view ? { progress: view.progress, paused: view.paused } : {}),
          questions: outcome.questions.map(questionDocument),
          ...(view?.report ? { report: view.report.markdown } : {}),
        });
      } finally {
        stopProgress();
      }
    },
  );
}

/** Register the question-routing and wait tools. */
export function registerPlanQuestionTools(server: McpServer, ctx: McpContext): void {
  registerListQuestions(server, ctx);
  registerAnswerQuestion(server, ctx);
  registerInstructSupervisor(server, ctx);
  registerWaitForPlan(server, ctx);
}
