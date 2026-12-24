/** What the `worker init` wizard's summary lists as still blocking the worker. */

import { WORKER_PILOT_OFFER, signInCommand } from "../account/worker-pilot";
import { blockingSteps } from "../observability/blocking-step-order";
import type { ReadinessCheck } from "../observability/readiness";
import type { ReadinessBlocker } from "./worker-init-run";

export function readinessBlockers(
  checks: ReadinessCheck[] | undefined,
  licenseFailure: string | null | undefined,
): ReadinessBlocker[] {
  if (checks) {
    return blockingSteps(checks).map(({ checks: group, text }) => {
      const action = group[0].status === "action";
      return {
        text: `${group.map((check) => check.label).join(" / ")}: ${text}`,
        action,
        ...(action &&
        group.some(
          (check) =>
            check.id === "credentials" || check.id === "github-credential" || check.id === "repo",
        )
          ? { linear: true }
          : {}),
        ...(action && group.some((check) => check.id === "harness") ? { agent: true } : {}),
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
