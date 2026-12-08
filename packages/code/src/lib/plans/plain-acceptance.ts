/**
 * An answer that only accepts how things stand ("accept, no fix-up") gives the
 * supervisor nothing to do, so it closes the question without a turn.
 */

import type { PlanQuestion } from "../state/plan-supervision";

/** Plan event kind that records an accepted review gap or unchanged result. */
export const ACCEPT_VERDICT_EVENT = "accept_verdict";

const ACCEPTANCE_PHRASES = ["accept", "accept, no fix-up"];

function normalize(text: string): string {
  return text
    .trim()
    .replace(/[.!]+$/, "")
    .toLowerCase();
}

/**
 * Whether `answer` is nothing but an acceptance of `question`. Only questions
 * about review gaps or a turn that changed nothing can be accepted this way,
 * and picking any other offered option never is.
 */
export function isPlainAcceptance(
  question: Pick<PlanQuestion, "acceptance" | "options">,
  answer: string,
): boolean {
  if (!question.acceptance) return false;
  const { option } = question.acceptance;
  const given = normalize(answer);
  if (option && given === normalize(option)) return true;
  const offered = question.options?.some((candidate) => normalize(candidate) === given);
  return !offered && ACCEPTANCE_PHRASES.includes(given);
}
