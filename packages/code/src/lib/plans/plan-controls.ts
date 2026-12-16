/**
 * Person-facing controls of a supervised plan, shared by the dashboard routes
 * and the MCP tools: pause or resume the supervisor, and answer one of its
 * questions. An answer starts the next supervisor turn right away.
 */

import { InjectedTaskStore } from "../state/injected-tasks";
import type { PlanQuestion } from "../state/plan-supervision";
import { PlanStore } from "../state/plans";
import type { Plan, PlanStatus } from "../state/plans";
import { workspaceDbPath } from "../workspace/paths";
import {
  resolvePlanBlockedNotification,
  resolvePlanQuestionNotification,
} from "./plan-notifications";
import { getPlanSupervisor } from "./plan-supervisor-registry";
import { parsePair } from "./interface-check";
import { ACCEPT_VERDICT_EVENT, isPlainAcceptance } from "./plain-acceptance";

/** Longest answer accepted. */
export const MAX_ANSWER_CHARS = 2_000;

/** Result of {@link setPlanPaused}. */
export type PauseOutcome =
  | { ok: true; plan: Plan; paused: boolean; changed: boolean }
  | { ok: false; code: "not_found"; error: string }
  | { ok: false; code: "not_active"; status: PlanStatus; error: string };

/**
 * Pause or resume a plan's supervisor. A paused plan gets no retries and no
 * supervisor turns; tasks already queued keep running. Resuming picks up the
 * events that arrived meanwhile.
 *
 * @param actor - Audit identity
 */
export function setPlanPaused(
  workspaceDir: string,
  planId: string,
  paused: boolean,
  actor: string,
): PauseOutcome {
  const plans = new PlanStore(workspaceDbPath(workspaceDir));
  try {
    const plan = plans.get(planId);
    if (!plan) return { ok: false, code: "not_found", error: `plan ${planId} not found` };
    if (plan.status !== "active") {
      return {
        ok: false,
        code: "not_active",
        status: plan.status,
        error: `plan ${planId} is ${plan.status}; only an active plan can be paused or resumed`,
      };
    }
    const changed = plans.supervision().setPaused(planId, paused, actor);
    if (changed) plans.appendEvent(planId, paused ? "paused" : "resumed", actor, {});
    if (changed && !paused) getPlanSupervisor()?.kick();
    return { ok: true, plan, paused, changed };
  } finally {
    plans.close();
  }
}

/** Result of {@link answerPlanQuestion}. */
export type AnswerOutcome =
  | { ok: true; question: PlanQuestion }
  | {
      ok: false;
      code: "not_found" | "not_open" | "invalid";
      error: string;
      /** The plan exists; only the question does not. */
      questionMissing?: boolean;
    };

/**
 * Answer an open question. The answer goes to the next supervisor turn,
 * which starts right away when the supervisor runs in this process (and
 * within seconds on the worker otherwise). A plain acceptance of review gaps
 * or an unchanged result is only recorded: no turn runs for it.
 *
 * @param actor - Audit identity
 */
export function answerPlanQuestion(
  workspaceDir: string,
  planId: string,
  questionId: number,
  answer: string,
  actor: string,
): AnswerOutcome {
  const text = answer.trim();
  if (!text) return { ok: false, code: "invalid", error: "the answer cannot be empty" };
  if (text.length > MAX_ANSWER_CHARS) {
    return {
      ok: false,
      code: "invalid",
      error: `the answer is over ${MAX_ANSWER_CHARS} characters`,
    };
  }
  const dbPath = workspaceDbPath(workspaceDir);
  const plans = new PlanStore(dbPath);
  const queue = new InjectedTaskStore(dbPath);
  try {
    const supervision = plans.supervision();
    const existing = supervision.getQuestion(questionId);
    if (!existing || existing.planId !== planId) {
      return {
        ok: false,
        code: "not_found",
        error: `question ${questionId} not found on ${planId}`,
        questionMissing: plans.get(planId) !== null,
      };
    }
    const accepted = isPlainAcceptance(existing, text);
    const answered = supervision.answerQuestion(questionId, text, actor, Date.now(), {
      turn: !accepted,
    });
    if (!answered) {
      return { ok: false, code: "not_open", error: `question ${questionId} was already answered` };
    }
    plans.appendEvent(planId, "question_answered", actor, { questionId, answer: text });
    if (accepted) {
      const { taskKey } = answered;
      const localId = plans.tasks(planId).find((task) => task.taskKey === taskKey)?.localId;
      const asked = plans
        .eventsOfKind(planId, "question_asked")
        .find((event) => event.detail.questionId === questionId);
      const pair = parsePair(asked?.detail.pair);
      // A mismatch is accepted for its pair, not for the conformance gaps of one task.
      const subject = pair
        ? { pair }
        : { ...(taskKey ? { taskKey } : {}), ...(localId ? { localId } : {}) };
      plans.appendEvent(planId, ACCEPT_VERDICT_EVENT, actor, { questionId, ...subject });
    }
    queue.immediateTransactionOn((db) => {
      resolvePlanQuestionNotification(db, questionId);
      if (supervision.questions(planId, "open").length === 0) {
        resolvePlanBlockedNotification(db, planId);
      }
    });
    getPlanSupervisor()?.kick();
    return {
      ok: true,
      question: { ...answered, status: "answered", answer: text, answeredBy: actor },
    };
  } finally {
    plans.close();
    queue.close();
  }
}
