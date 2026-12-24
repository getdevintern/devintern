/**
 * Order and de-duplicate the human-readable "what is left" steps shared by the
 * `worker init` closing list and the `worker doctor` closing line. The JSON
 * outputs keep their own `nextSteps`.
 */
import { humanText } from "./next-steps-text";
import { personStepOf } from "./person-step";
import type { ReadinessCheck } from "./readiness";

export interface BlockingStep {
  /** Every check that shares this step, in report order. */
  checks: ReadinessCheck[];
  /** The text to show after the labels. */
  text: string;
}

/** `Run `devintern worker connect github …` to sign in with GitHub, ...` */
const CONNECT_GITHUB_HINT = /^Run (`[^`]*worker connect github[^`]*`) to sign in with GitHub/;

function stepText(check: ReadinessCheck, signInFirst: boolean): string {
  const text = check.hint ? humanText(check.hint) : (check.detail ?? check.label);
  // `connect github` refuses until the DevIntern sign-in is done.
  return signInFirst
    ? text.replace(CONNECT_GITHUB_HINT, "After signing in, run $1 to connect GitHub")
    : text;
}

/**
 * The failing and action checks as steps: the DevIntern sign-in leads when a
 * GitHub connect step is also left (that step needs the session), and action
 * checks with identical text collapse into one step.
 */
export function blockingSteps(checks: ReadinessCheck[]): BlockingStep[] {
  const open = checks.filter((check) => check.status === "fail" || check.status === "action");
  const signIn = open.find((check) => personStepOf(check)?.kind === "sign-in");
  const connects = open.some(
    (check) =>
      check.status === "action" &&
      CONNECT_GITHUB_HINT.test(check.hint ? humanText(check.hint) : ""),
  );
  const signInFirst = signIn !== undefined && connects;
  const ordered = signInFirst ? [signIn, ...open.filter((check) => check !== signIn)] : open;
  const steps: BlockingStep[] = [];
  for (const check of ordered) {
    const text = stepText(check, signInFirst);
    const same =
      check.status === "action"
        ? steps.find(
            (step) => step.text === text && step.checks.every((c) => c.status === "action"),
          )
        : undefined;
    if (same) same.checks.push(check);
    else steps.push({ checks: [check], text });
  }
  return steps;
}
