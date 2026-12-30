/** What the `worker init` wizard's summary lists as still blocking the worker. */

import { WORKER_PILOT_OFFER, signInCommand } from "../account/worker-pilot";
import { blockingSteps } from "../observability/blocking-step-order";
import type { BlockingStep } from "../observability/blocking-step-order";
import { humanCommand, humanText } from "../observability/next-steps-text";
import {
  connectTargetLabel,
  connectTargetOfStep,
  needsDevInternSession,
  personStepOf,
} from "../observability/person-step";
import type { ConnectTarget } from "../observability/person-step";
import type { ReadinessCheck } from "../observability/readiness";
import type { ReadinessBlocker } from "./worker-init-run";

export interface BlockerOptions {
  /** `devintern worker login github` with this workspace's flags. */
  signIn?: string;
  /** The workspace `.env`, for the "or set GITHUB_TOKEN" alternative. */
  envPath?: string;
}

/** Whether only steps for a person are left: nothing failed. */
export function onlyPersonSteps(blockers: readonly ReadinessBlocker[]): boolean {
  return blockers.length > 0 && blockers.every((blocker) => blocker.action);
}

/** `Run `devintern worker connect linear …` (who approves), or set LINEAR_API_KEY in …` */
const CONNECT_TRACKER_HINT = /^Run (`[^`]+`) \([^)]*\), or set (.+)$/;

/** Connecting an integration: its command, then the token that replaces it. */
function connectBlocker(
  check: ReadinessCheck,
  hint: string,
  rowTarget: ConnectTarget | undefined,
  envPath: string | undefined,
): ReadinessBlocker {
  const { nextStep } = check;
  // The next step names its target; a row without one is only told apart by its id.
  const target = connectTargetOfStep(nextStep?.id) ?? rowTarget;
  const session = nextStep && needsDevInternSession(nextStep.id) ? nextStep : undefined;
  const flags = { action: true, linear: true, ...(session ? { needsSession: true } : {}) };
  if (target !== "github") {
    const name = target ? connectTargetLabel(target) : "your tracker";
    const how = CONNECT_TRACKER_HINT.test(hint)
      ? hint.replace(CONNECT_TRACKER_HINT, "$1 (or set $2)")
      : hint.replace(/^Run /, "run ");
    return { text: `Connect ${name}: ${how}`, ...flags };
  }
  const name = `Connect GitHub${check.id === "credentials" ? "" : " so it can open pull requests"}`;
  if (!session) return { text: `${name}: ${hint}`, ...flags };
  const where = envPath ? ` in ${envPath}` : "";
  return {
    text: `${name}: \`${humanCommand(session.command)}\` (or set GITHUB_TOKEN${where})`,
    ...flags,
  };
}

/** One step for a person: a plain name, then the command (or the hint when there is no single one). */
function personBlocker(check: ReadinessCheck, options: BlockerOptions): ReadinessBlocker {
  const step = personStepOf(check);
  const hint = check.hint ? humanText(check.hint) : (check.detail ?? check.label);
  switch (step?.kind) {
    case "sign-in":
      return {
        text: `Sign in: \`${options.signIn ?? signInCommand()}\``,
        action: true,
        signIn: true,
      };
    case "sign-in-agent": {
      const lead = `Sign in to ${check.signedOut?.displayName ?? "the agent CLI"}`;
      const text = hint.startsWith("Sign in ") ? hint.replace("Sign in", lead) : `${lead}: ${hint}`;
      return { text, action: true, agent: true };
    }
    case "connect":
      return connectBlocker(check, hint, step.target, options.envPath);
    default:
      return { text: `${check.label}: ${hint}`, action: true };
  }
}

function stepBlocker({ checks: group, text }: BlockingStep, options: BlockerOptions) {
  return group[0].status === "action"
    ? personBlocker(group[0], options)
    : { text: `${group.map((check) => check.label).join(" / ")}: ${text}`, action: false };
}

/** The sign-in goes before the first step that needs its session. */
function signInBeforeConnect(blockers: ReadinessBlocker[]): ReadinessBlocker[] {
  const signIn = blockers.find((blocker) => blocker.signIn);
  if (!signIn) return blockers;
  const connect = blockers.findIndex((blocker) => blocker.needsSession);
  if (connect < 0 || blockers.indexOf(signIn) < connect) return blockers;
  const rest = blockers.filter((blocker) => blocker !== signIn);
  return [...rest.slice(0, connect), signIn, ...rest.slice(connect)];
}

export function readinessBlockers(
  checks: ReadinessCheck[] | undefined,
  licenseFailure: string | null | undefined,
  options: BlockerOptions = {},
): ReadinessBlocker[] {
  if (checks) {
    const blockers: ReadinessBlocker[] = [];
    for (const step of blockingSteps(checks)) {
      const blocker = stepBlocker(step, options);
      // Several rows can wait for the same step (repository access and the GitHub credential).
      if (!blockers.some(({ text }) => text === blocker.text)) blockers.push(blocker);
    }
    return signInBeforeConnect(blockers);
  }
  if (licenseFailure) {
    return [
      {
        text: `Sign in: run \`${options.signIn ?? signInCommand()}\` to begin your ${WORKER_PILOT_OFFER}, or set LICENSE_KEY in the workspace .env`,
        action: false,
      },
    ];
  }
  return [];
}

/**
 * Add the DevIntern sign-in before the first step that connects through the
 * relay, when nobody is signed in and no check asks for it (a license key or
 * the free tier passes the license check without a session).
 */
export function withSessionSignIn(
  blockers: ReadinessBlocker[],
  signIn: string,
): ReadinessBlocker[] {
  const connect = blockers.findIndex((blocker) => blocker.needsSession);
  if (connect < 0 || blockers.some((blocker) => blocker.signIn)) return blockers;
  const step = { text: `Sign in: \`${signIn}\``, action: true };
  return [...blockers.slice(0, connect), step, ...blockers.slice(connect)];
}
