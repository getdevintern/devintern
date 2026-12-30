/** Which deliveries without changes are accepted, and how they stop the pipeline. */

import { runContext } from "../cli/context";
import { resolveRunIdentity } from "../task/run-identity";
import { noopOutcomeReason, parseImplementationOutcome } from "./implementation-outcome";
import { emptyAgainstTarget } from "./no-net-change";
import { postDeliverySummary, willPostTicketComment } from "./run-delivery-summary-comment";
import type { DeliveryState } from "./run-harness-finalize";

/**
 * Whether this run may take the agent's own outcome marker as the reason a
 * delivery has nothing to commit: ad-hoc tasks (`devintern worker add`, origin
 * `local`) and scheduled or manual automation runs. Tracker-ticket runs are
 * deliberately excluded: a no-op there raises its own questions (ticket
 * transition, comment), so they still need `--allow-no-changes`.
 */
function acceptsReportedNoChangeOutcome(): boolean {
  const { origin } = resolveRunIdentity(process.env);
  return origin === "local" || origin === "scheduled" || origin === "manual";
}

/** Accept a delivery without changes on the agent's `noop` marker, keeping its reason. */
function acceptNoopMarker(state: DeliveryState): boolean {
  const reported = parseImplementationOutcome(state.output);
  if (reported?.status !== "noop") return false;
  state.noChanges = true;
  const reason = noopOutcomeReason(reported);
  if (runContext.activeTaskContext) runContext.activeTaskContext.noopDeliveryReason = reason;
  console.log(`✅ The agent reported nothing to change; recording a successful no-op (${reason})`);
  return true;
}

/**
 * Accept a delivery with nothing to commit on the agent's outcome marker.
 *
 * `noop` is a no-op (`noop: …` reason); `done` (goal met outside the repo) is a
 * plain success that stats count as shipped; `blocked` stops delivery so the run
 * escalates. No marker and `partial` still fail without `--allow-no-changes`.
 *
 * @returns True when the no-change delivery was accepted
 */
export function acceptReportedNoChangeOutcome(state: DeliveryState): boolean {
  if (!acceptsReportedNoChangeOutcome()) return false;
  if (acceptNoopMarker(state)) return true;
  const reported = parseImplementationOutcome(state.output);
  if (reported?.status !== "done" && reported?.status !== "blocked") return false;
  state.noChanges = true;
  console.log(
    reported.status === "done"
      ? "✅ The agent reported the goal met without repository changes"
      : "🛑 The agent reported the goal as blocked and made no changes",
  );
  return true;
}

/**
 * Accept a delivery without changes under `--allow-no-changes`: recurring jobs
 * can legitimately decide there is nothing to do.
 */
export function acceptAllowedNoChanges(state: DeliveryState): boolean {
  if (!state.context.allowNoChanges) return false;
  state.noChanges = true;
  console.log("✅ No changes were required; treating the run as a successful no-op");
  return true;
}

/**
 * Stop a delivery whose commits cancel out before it opens an empty pull
 * request. A `noop` marker settles it for every origin, tickets included: the
 * agent undid its work on purpose and said why. Otherwise the rules for a run
 * that committed nothing apply.
 *
 * @returns The halt, or undefined when there is something to publish
 */
export async function haltOnEmptyBranch(
  state: DeliveryState,
): Promise<{ kind: "halt"; reason: string; haltKind?: "noop" } | undefined> {
  const target = await emptyAgainstTarget(state.context);
  if (target === undefined) return undefined;
  const reason = `The branch has no net change against ${target}`;
  console.log(`\nℹ️  ${reason}`);
  if (
    acceptNoopMarker(state) ||
    acceptReportedNoChangeOutcome(state) ||
    acceptAllowedNoChanges(state)
  ) {
    return finishNoChanges(state);
  }
  return { kind: "halt", reason };
}

/**
 * Stop the delivery as a completed no-op: there is nothing to verify, review,
 * or publish. The ticket still gets the summary the agent's prompt promised it.
 */
export async function finishNoChanges(
  state: DeliveryState,
): Promise<{ kind: "halt"; reason: string; haltKind: "noop" }> {
  if (willPostTicketComment(state.context)) await postDeliverySummary(state.context, state);
  return { kind: "halt", reason: "No changes were required", haltKind: "noop" };
}
