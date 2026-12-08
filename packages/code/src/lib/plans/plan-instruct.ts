/**
 * Give a plan's supervisor an instruction, shared by the dashboard route and
 * the MCP tool. The instruction is recorded with its actor and starts the
 * next supervisor turn; it does not interrupt a turn already running, and it
 * does not widen what the supervisor may do.
 */

import { z } from "zod";

import { PlanStore } from "../state/plans";
import type { PlanStatus } from "../state/plans";
import type { PlanInstruction } from "../state/plan-supervision";
import { workspaceDbPath } from "../workspace/paths";
import { getPlanSupervisor } from "./plan-supervisor-registry";

/** Longest instruction accepted. */
export const MAX_INSTRUCTION_CHARS = 4_000;

/** The instruction text: trimmed, not empty, capped. */
export const InstructionMessage = z
  .string()
  .trim()
  .min(1, "the instruction cannot be empty")
  .max(MAX_INSTRUCTION_CHARS, `the instruction is over ${MAX_INSTRUCTION_CHARS} characters`);

/** Body of `POST /api/plans/:id/instruct`, parsed into the request the control takes. */
const InstructionBody = z.object({ message: InstructionMessage });

/** Result of {@link instructPlanSupervisor}. */
export type InstructOutcome =
  | { ok: true; instruction: PlanInstruction }
  | { ok: false; code: "not_found" | "paused" | "invalid"; error: string }
  | { ok: false; code: "not_active"; status: PlanStatus; error: string };

/**
 * Record an instruction for a plan's supervisor and ask for a pass.
 *
 * @param input - The request body or tool input, parsed here
 * @param actor - Audit identity
 */
export function instructPlanSupervisor(
  workspaceDir: string,
  planId: string,
  input: unknown,
  actor: string,
): InstructOutcome {
  const parsed = InstructionBody.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid", error: parsed.error.issues[0]?.message ?? "invalid" };
  }
  const plans = new PlanStore(workspaceDbPath(workspaceDir));
  try {
    const plan = plans.get(planId);
    if (!plan) return { ok: false, code: "not_found", error: `plan ${planId} not found` };
    if (plan.status !== "active") {
      const hint = plan.status === "draft" ? "; enqueue it first" : "";
      return {
        ok: false,
        code: "not_active",
        status: plan.status,
        error: `plan ${planId} is ${plan.status}; only an active plan can be instructed${hint}`,
      };
    }
    const supervision = plans.supervision();
    if (supervision.state(planId).paused) {
      return {
        ok: false,
        code: "paused",
        error: `plan ${planId} is paused; resume the supervisor before instructing it`,
      };
    }
    const instruction = supervision.addInstruction({
      planId,
      actor,
      message: parsed.data.message,
    });
    plans.appendEvent(planId, "instruction", actor, {
      instructionId: instruction.id,
      message: instruction.message,
    });
    getPlanSupervisor()?.kick();
    return { ok: true, instruction };
  } finally {
    plans.close();
  }
}
