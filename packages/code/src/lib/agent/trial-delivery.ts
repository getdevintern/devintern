import type { TaskStepResult } from "../task/step-runner";

/** The parts of a delivery a trial still needs. */
interface TrialDelivery {
  context: { createPr?: boolean };
  hookValidated: boolean;
  helpers: { validatePrePushHook(label: string): Promise<{ success: boolean }> };
}

/** End a trial's delivery: the checks a push would run, and then no push. */
export async function finishTrialDelivery(state: TrialDelivery): Promise<TaskStepResult | void> {
  if (state.context.createPr && !state.hookValidated) {
    const validation = await state.helpers.validatePrePushHook("trial validation");
    if (!validation.success) {
      return { kind: "halt", haltKind: "stop", reason: "Pre-push validation failed" };
    }
    state.hookValidated = true;
  }
  console.log("\n🧪 Trial run: nothing was pushed and no pull request was opened");
}
