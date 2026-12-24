/**
 * What an `action` check asks a person for. A check row says that a step is
 * left; this module is the one place that says which kind, so the doctor
 * summary, the JSON next steps, and both `worker init` summaries cannot word
 * the same row differently. Add a new kind of step (or connect target) here.
 */

import type { ReadinessCheck } from "./readiness";

/** An integration a person connects before the worker can start. */
export type ConnectTarget = "jira" | "linear" | "github";

export type PersonStep =
  /** Sign in to DevIntern. */
  | { kind: "sign-in" }
  /** Sign the installed agent CLI in. */
  | { kind: "sign-in-agent" }
  /** Connect an integration; `target` is absent when the row does not say which. */
  | { kind: "connect"; target?: ConnectTarget };

const CONNECT_TARGETS: Record<ConnectTarget, { label: string; authorizeStep: string }> = {
  jira: { label: "Jira", authorizeStep: "jira_authorize" },
  linear: { label: "Linear", authorizeStep: "linear_authorize" },
  github: { label: "GitHub", authorizeStep: "github_authorize" },
};

/** Every target in display order: trackers first, then the code host. */
export const CONNECT_TARGET_ORDER: readonly ConnectTarget[] = ["jira", "linear", "github"];

export function connectTargetLabel(target: ConnectTarget): string {
  return CONNECT_TARGETS[target].label;
}

/** The integration an `*_authorize` next step connects. */
export function connectTargetOfStep(stepId: string | undefined): ConnectTarget | undefined {
  return CONNECT_TARGET_ORDER.find((target) => CONNECT_TARGETS[target].authorizeStep === stepId);
}

/**
 * Whether a next step connects through the relay and so needs the DevIntern
 * session first. Covers Sentry too, which is never an `action` row.
 */
export function needsDevInternSession(stepId: string): boolean {
  return stepId === "sentry_authorize" || connectTargetOfStep(stepId) !== undefined;
}

/**
 * The step an `action` check leaves for a person.
 *
 * @param check - A readiness row, or a report row with its `name` as `id`
 * @param tracker - The tracker being set up: names the target of a
 *   `credentials` row that carries no next step (report rows do not)
 * @returns Undefined for any other status, and for an id that never asks a person
 */
export function personStepOf(
  check: Pick<ReadinessCheck, "id" | "nextStep"> & { status: string },
  tracker?: string | null,
): PersonStep | undefined {
  if (check.status !== "action") return undefined;
  switch (check.id) {
    case "entitlement":
      return { kind: "sign-in" };
    case "harness":
      return { kind: "sign-in-agent" };
    case "repo":
    case "github-credential":
      return { kind: "connect", target: "github" };
    case "credentials":
      return {
        kind: "connect",
        target:
          connectTargetOfStep(check.nextStep?.id) ??
          CONNECT_TARGET_ORDER.find((target) => target === tracker),
      };
    default:
      return undefined;
  }
}
