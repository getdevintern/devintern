/**
 * The T3 Code thread a plan reports back to, as `propose_plan` and
 * `enqueue_plan` capture it: the same environment, `thread_id` argument,
 * validation and opt-outs as a single delegated task.
 */

import { z } from "zod";

import { captureTaskThreadTarget } from "../notifications/task-thread-target";
import type { TaskThreadTarget } from "../notifications/task-thread-target";
import type { PlanThreadChoice } from "../state/plan-thread-reports";

/** Input fields shared by the operations that can record a thread. */
export const PLAN_THREAD_INPUT = {
  thread_id: z
    .string()
    .optional()
    .describe(
      "T3 Code thread to report the plan's questions and result back to; pass T3CODE_THREAD_ID " +
        "when it is set in your shell. Wins over T3CODE_THREAD_ID.",
    ),
  notify_thread: z
    .boolean()
    .optional()
    .describe("Set false to skip reporting the plan back to the T3 Code thread."),
  no_notify_thread: z
    .boolean()
    .optional()
    .describe("True opts out of reporting the plan to the T3 Code thread."),
};

/** The parsed {@link PLAN_THREAD_INPUT} fields. */
export interface PlanThreadInput {
  thread_id?: string;
  notify_thread?: boolean;
  no_notify_thread?: boolean;
}

/** What the caller's input and environment say about reporting back. */
export function capturePlanThread(
  input: PlanThreadInput,
  env: NodeJS.ProcessEnv,
): { choice: PlanThreadChoice; target?: TaskThreadTarget; warnings: string[] } {
  const optOut = input.notify_thread === false || input.no_notify_thread === true;
  const { target, warning } = captureTaskThreadTarget(env, {
    threadId: input.thread_id,
    notifyThread: input.notify_thread,
    noNotifyThread: input.no_notify_thread,
  });
  return {
    choice: { ...(target ? { target } : {}), ...(optOut ? { optOut } : {}) },
    ...(target ? { target } : {}),
    warnings: warning
      ? [
          `Ignoring an invalid T3 Code thread id (${input.thread_id !== undefined ? "thread_id" : "T3CODE_THREAD_ID"}); ` +
            "this plan will not report back to T3 Code from this call.",
        ]
      : [],
  };
}
