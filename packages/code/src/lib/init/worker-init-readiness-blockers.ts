/** What the `worker init` wizard's summary lists as still blocking the worker. */

import { WORKER_PILOT_OFFER, signInCommand } from "../account/worker-pilot";
import { blockingSteps } from "../observability/blocking-step-order";
import { personStepOf } from "../observability/person-step";
import type { ReadinessCheck } from "../observability/readiness";
import type { ReadinessBlocker } from "./worker-init-run";

export function readinessBlockers(
  checks: ReadinessCheck[] | undefined,
  licenseFailure: string | null | undefined,
): ReadinessBlocker[] {
  if (checks) {
    return blockingSteps(checks).map(({ checks: group, text }) => {
      const kinds = new Set(group.map((check) => personStepOf(check)?.kind));
      return {
        text: `${group.map((check) => check.label).join(" / ")}: ${text}`,
        action: group[0].status === "action",
        ...(kinds.has("connect") ? { linear: true } : {}),
        ...(kinds.has("sign-in-agent") ? { agent: true } : {}),
      };
    });
  }
  if (licenseFailure) {
    return [
      {
        text: `Automation entitlement: run \`${signInCommand()}\` to begin your ${WORKER_PILOT_OFFER}, or set LICENSE_KEY in the workspace .env`,
        action: false,
      },
    ];
  }
  return [];
}
