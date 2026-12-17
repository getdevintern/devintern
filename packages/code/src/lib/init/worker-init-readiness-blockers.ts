/** What the `worker init` wizard's summary lists as still blocking the worker. */

import { WORKER_PILOT_OFFER, signInCommand } from "../account/worker-pilot";
import { humanText } from "../observability/next-steps-text";
import type { ReadinessCheck } from "../observability/readiness";
import type { ReadinessBlocker } from "./worker-init-run";

export function readinessBlockers(
  checks: ReadinessCheck[] | undefined,
  licenseFailure: string | null | undefined,
): ReadinessBlocker[] {
  if (checks) {
    return checks
      .filter((check) => check.status === "fail" || check.status === "action")
      .map((check) => ({
        text: `${check.label}: ${check.hint ? humanText(check.hint) : (check.detail ?? "see the check above")}`,
        action: check.status === "action",
        ...(check.status === "action" &&
        (check.id === "credentials" || check.id === "github-credential" || check.id === "repo")
          ? { linear: true }
          : {}),
      }));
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
