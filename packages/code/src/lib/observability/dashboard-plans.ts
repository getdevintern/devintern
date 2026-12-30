/**
 * Dashboard API for orchestrator plans, on the same library as the
 * `propose_plan` / `enqueue_plan` / `get_plan` / `cancel_plan` MCP tools.
 *
 * | Method | Path                       | Level | Purpose                                      |
 * | ------ | -------------------------- | ----- | -------------------------------------------- |
 * | GET    | `/api/plans`               | read  | `{ plans }`, newest first, with progress     |
 * | GET    | `/api/plans/:id`           | read  | the plan, its tasks with live status (a draft's with their brief), events |
 * | POST   | `/api/plans/:id/enqueue`   | act   | enqueue a draft plan (idempotent)            |
 * | POST   | `/api/plans/:id/cancel`    | act   | cancel; optional `{ reason }`                |
 * | POST   | `/api/plans/:id/pause`     | act   | pause the supervisor (no retries or turns)   |
 * | POST   | `/api/plans/:id/resume`    | act   | resume it                                    |
 * | POST   | `/api/plans/:id/questions/:qid/answer` | act | answer a question: `{ answer }`; the next supervisor turn starts at once |
 * | POST   | `/api/plans/:id/questions/:qid/dismiss` | act | close a question without answering: optional `{ reason }` |
 * | POST   | `/api/plans/:id/instruct`  | act   | instruct the supervisor: `{ message }`; 409 on a draft, ended or paused plan |
 */

import { cancelPlan } from "../plans/cancel-plan";
import { answerPlanQuestion, dismissPlanQuestion, setPlanPaused } from "../plans/plan-controls";
import { instructPlanSupervisor } from "../plans/plan-instruct";
import { enqueuePlan } from "../plans/enqueue-plan";
import { listPlanSummaries, readPlanView } from "../plans/plan-view";
import { PLAN_STATUSES } from "../state/plans";
import type { PlanStatus } from "../state/plans";
import type { ApiResponse } from "./dashboard-api";

const PLAN_PATH =
  /^\/api\/plans\/(plan_[0-9a-f]{1,64})(\/enqueue|\/cancel|\/pause|\/resume|\/instruct|\/questions\/(\d{1,12})\/(answer|dismiss))?$/;

/** `POST /api/plans/:id/enqueue` success body. */
export interface PlanEnqueueResponse {
  planId: string;
  status: PlanStatus;
  alreadyEnqueued: boolean;
  tasks: Array<{ localId: string; taskKey: string; dependsOn: string[] }>;
}

/** `POST /api/plans/:id/cancel` success body. */
export interface PlanCancelResponse {
  planId: string;
  status: PlanStatus;
  alreadyCancelled: boolean;
  cancelled: string[];
  running: string[];
}

function isPlanStatus(value: string | null): value is PlanStatus {
  return value !== null && (PLAN_STATUSES as readonly string[]).includes(value);
}

/** `POST /api/plans/:id/pause|resume` success body. */
export interface PlanPauseResponse {
  planId: string;
  paused: boolean;
  changed: boolean;
}

/** `POST /api/plans/:id/instruct` success body. */
export interface PlanInstructResponse {
  planId: string;
  instructionId: number;
  status: "recorded";
}

/** `POST /api/plans/:id/questions/:qid/answer` success body. */
export interface PlanAnswerResponse {
  planId: string;
  questionId: number;
  status: "answered";
}

/** `POST /api/plans/:id/questions/:qid/dismiss` success body. */
export interface PlanDismissResponse {
  planId: string;
  questionId: number;
  status: "answered";
  dismissed: true;
}

function answerText(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const value = (body as Record<string, unknown>).answer;
  return typeof value === "string" ? value : "";
}

function reason(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>).reason;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : undefined;
}

/** Plan routes of the dashboard. */
export class DashboardPlans {
  constructor(private readonly workspaceDir: string) {}

  /** Dispatch a plan GET route; null when the path is not one. */
  routeGet(pathname: string, params: URLSearchParams): ApiResponse | null {
    if (pathname === "/api/plans") {
      const status = params.get("status");
      if (status !== null && !isPlanStatus(status)) {
        return {
          status: 400,
          body: { error: `status must be one of ${PLAN_STATUSES.join(", ")}` },
        };
      }
      return {
        status: 200,
        body: { plans: listPlanSummaries(this.workspaceDir, status ?? undefined, 100) },
      };
    }
    const match = pathname.match(PLAN_PATH);
    if (!match || match[2]) return null;
    const view = readPlanView(this.workspaceDir, match[1]!, 100);
    return view
      ? { status: 200, body: view }
      : { status: 404, body: { error: `plan ${match[1]} not found` } };
  }

  /** Dispatch a plan POST route; null when the path is not one. */
  async routeWrite(
    pathname: string,
    actor: string,
    readBody: () => Promise<unknown>,
  ): Promise<ApiResponse | null> {
    const match = pathname.match(PLAN_PATH);
    if (!match || !match[2]) return null;
    const planId = match[1]!;
    switch (match[2]) {
      case "/enqueue":
        return this.enqueue(planId, actor);
      case "/pause":
      case "/resume":
        return this.pause(planId, actor, match[2] === "/pause");
      case "/instruct":
        return this.instruct(planId, actor, await readBody());
      case "/cancel":
        return this.cancel(planId, actor, await readBody());
      default:
        return match[4] === "dismiss"
          ? this.dismiss(planId, Number(match[3]), actor, await readBody())
          : this.answer(planId, Number(match[3]), actor, await readBody());
    }
  }

  private dismiss(
    planId: string,
    questionId: number,
    actor: string,
    requestBody: unknown,
  ): ApiResponse {
    const outcome = dismissPlanQuestion(
      this.workspaceDir,
      planId,
      questionId,
      reason(requestBody),
      actor,
    );
    if (!outcome.ok) {
      const status = { not_found: 404, not_open: 409, invalid: 422 }[outcome.code];
      return { status, body: { error: outcome.error } };
    }
    const body: PlanDismissResponse = { planId, questionId, status: "answered", dismissed: true };
    return { status: 200, body };
  }

  private pause(planId: string, actor: string, paused: boolean): ApiResponse {
    const outcome = setPlanPaused(this.workspaceDir, planId, paused, actor);
    if (!outcome.ok) {
      return { status: outcome.code === "not_found" ? 404 : 409, body: { error: outcome.error } };
    }
    const body: PlanPauseResponse = { planId, paused, changed: outcome.changed };
    return { status: 200, body };
  }

  private instruct(planId: string, actor: string, requestBody: unknown): ApiResponse {
    const outcome = instructPlanSupervisor(this.workspaceDir, planId, requestBody, actor);
    if (!outcome.ok) {
      const status = { not_found: 404, not_active: 409, paused: 409, invalid: 422 }[outcome.code];
      return { status, body: { error: outcome.error } };
    }
    const body: PlanInstructResponse = {
      planId,
      instructionId: outcome.instruction.id,
      status: "recorded",
    };
    return { status: 200, body };
  }

  private answer(
    planId: string,
    questionId: number,
    actor: string,
    requestBody: unknown,
  ): ApiResponse {
    const outcome = answerPlanQuestion(
      this.workspaceDir,
      planId,
      questionId,
      answerText(requestBody),
      actor,
    );
    if (!outcome.ok) {
      const status = { not_found: 404, not_open: 409, invalid: 422 }[outcome.code];
      return { status, body: { error: outcome.error } };
    }
    const body: PlanAnswerResponse = { planId, questionId, status: "answered" };
    return { status: 200, body };
  }

  private enqueue(planId: string, actor: string): ApiResponse {
    const outcome = enqueuePlan({ workspaceDir: this.workspaceDir, planId, actor });
    if (!outcome.ok) {
      const status = { not_found: 404, not_draft: 409, invalid: 422, failed: 500 }[outcome.code];
      return { status, body: { error: outcome.error } };
    }
    const body: PlanEnqueueResponse = {
      planId,
      status: outcome.plan.status,
      alreadyEnqueued: outcome.alreadyEnqueued,
      tasks: outcome.tasks,
    };
    return { status: 200, body };
  }

  private cancel(planId: string, actor: string, requestBody: unknown): ApiResponse {
    const outcome = cancelPlan(this.workspaceDir, planId, actor, reason(requestBody));
    if (!outcome.ok) {
      return { status: outcome.code === "not_found" ? 404 : 409, body: { error: outcome.error } };
    }
    const body: PlanCancelResponse = {
      planId,
      status: outcome.plan.status,
      alreadyCancelled: outcome.alreadyCancelled,
      cancelled: outcome.cancelled,
      running: outcome.running,
    };
    return { status: 200, body };
  }
}
