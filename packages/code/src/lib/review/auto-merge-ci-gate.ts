/**
 * CI part of auto-merge's "Ready" gate: read the head commit's checks under a
 * time limit and turn failing, pending, missing, or unreadable checks into a
 * decision. The pass/fail rules themselves live in `ci-checks.ts`.
 */

import type { GateContext, MergeDecision } from "./auto-merge-decision";
import { evaluateCiChecks } from "./ci-checks";
import type { CiCheck, CiChecksProblem, CiChecksVerdict, CiReady } from "./ci-checks";

/** Time limit for reading the head commit's check runs and statuses. */
export const CI_CHECKS_TIMEOUT_MS = 60_000;

/** Prefix of messages for waits reported under the "Ready" gate (gate 1 in the docs). */
const READY_GATE_PREFIX = "Ready gate: ";

/**
 * `mergeable_state` values GitHub uses when commit checks hold the PR:
 * `unstable` (a non-required check is failing or pending) and `blocked`
 * (a required check has not passed, or another branch-protection rule).
 */
const CI_HELD_STATES = new Set(["unstable", "blocked"]);

/** Reject after `ms` with `message`; the timer never outlives the race. */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * CI part of the Ready gate: a wait, or the ready verdict. Runs after the
 * path classification because a safe-path-only PR (`safeOnly`) needs no
 * passing check. Failing or pending checks always wait; a read error fails
 * closed as a retryable failure.
 */
export async function ciChecksGate(
  ctx: GateContext,
  safeOnly: boolean,
): Promise<MergeDecision | CiReady> {
  const read = await readCiChecks(ctx);
  if (!read.ok) {
    const detail = `The CI check status for this commit could not be read: ${read.error}.`;
    return {
      kind: "stop",
      outcome: "failed",
      message: `${READY_GATE_PREFIX}${detail}`,
      reviewed: false,
      leftOpen: { kind: "ci-checks", problem: "unreadable", detail },
    };
  }
  const verdict = evaluateCiChecks(read.checks, {
    requireSuccess: !safeOnly && ctx.options.policy.requireChecks === true,
  });
  return verdict.ready ? verdict : ciWaitDecision(verdict);
}

/** The head commit's checks, read under the time limit. */
async function readCiChecks(
  ctx: GateContext,
): Promise<{ ok: true; checks: CiCheck[] } | { ok: false; error: string }> {
  const timeoutMs = ctx.options.ciChecksTimeoutMs ?? CI_CHECKS_TIMEOUT_MS;
  try {
    const checks = await withTimeout(
      ctx.github.listCiChecks(ctx.pr.head.sha),
      timeoutMs,
      `timed out after ${Math.round(timeoutMs / 1000)}s`,
    );
    return { ok: true, checks };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Gate 0 when GitHub reports `unstable` or `blocked`: if a failing or
 * pending check on the head is why, the PR waits with that reason in its
 * status comment and label (as the CI part of the Ready gate would).
 * `hold: null` when the checks don't explain the state (another protection
 * rule, or they could not be read, flagged by `checksRead: false`): the
 * plain `mergeable_state` wait applies.
 */
export async function ciHoldFromMergeableState(
  ctx: GateContext,
): Promise<{ hold: MergeDecision | null; checksRead: boolean }> {
  if (!CI_HELD_STATES.has(ctx.pr.mergeable_state ?? "")) return { hold: null, checksRead: true };
  const read = await readCiChecks(ctx);
  if (!read.ok) return { hold: null, checksRead: false };
  // Failing and pending checks are reported before the success requirement.
  const verdict = evaluateCiChecks(read.checks, { requireSuccess: false });
  return { hold: verdict.ready ? null : ciWaitDecision(verdict), checksRead: true };
}

/** A wait on the head commit's CI checks (status comment, label, dashboard). */
function ciWaitDecision(verdict: Extract<CiChecksVerdict, { ready: false }>): MergeDecision {
  return {
    kind: "stop",
    outcome: "waiting",
    message: `${READY_GATE_PREFIX}${verdict.message}`,
    reviewed: false,
    leftOpen: { kind: "ci-checks", problem: verdict.problem, detail: verdict.message },
    ciWait: true,
    ciWaitProblem: verdict.problem,
  };
}

/**
 * Identity of a CI wait for "already posted" checks. Pending checks are one
 * wait however the list of running checks shrinks; other problems are keyed
 * by their message, so a changed failure list updates the comment.
 */
export function ciWaitKey(problem: CiChecksProblem | undefined, message: string): string {
  return problem === "pending" ? "ci-pending" : message;
}
