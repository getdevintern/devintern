/**
 * The "Tracker credentials" row of `worker doctor`: required variables, the
 * Linear credential kind, and one authenticated probe per polled source.
 */

import {
  defaultProbe,
  LinearClient,
  LinearReauthRequiredError,
  resolveLinearAuth,
  withoutOAuthSatisfiedKeys,
} from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { trackerRequiredEnv } from "../trackers/manager";
import type { TeamConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import { credentialFailure } from "./github-token-readiness";
import {
  describeLinearAuth,
  linearAuthorizeStep,
  linearReauthorizeStep,
} from "./linear-credential-check";
import type { ReadinessCheck } from "./readiness";

type Env = Record<string, string | undefined>;

/** Error message without a stack trace. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reject after `ms` so one hung API call cannot stall the whole report. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One tracker source the worker polls: a `[[teams]]` entry or `[defaults]`. */
export interface PolledSource {
  tracker: string;
  team?: TeamConfig;
  query: string;
  env: Env;
  /** Display label, e.g. `jira (team "platform")`. */
  name: string;
  /** Where credentials should be added for this source. */
  credentialHint: string;
  /** Where this source's credentials live, for a rejected-credential hint. */
  credentialLocation: string;
}

/** Cheap authenticated call; a Linear OAuth connection may refresh its token. */
async function probeTrackerCredentials(tracker: string, env: Env): Promise<void> {
  const linear = tracker === "linear" ? resolveLinearAuth(env) : null;
  if (linear?.kind === "oauth") {
    await new LinearClient(linear.clientAuth).getTeams();
    return;
  }
  await defaultProbe(
    tracker,
    Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => !!e[1])),
  );
}

/** The failed row for a Linear OAuth connection, with the way to renew it. */
function linearOAuthFailure(
  source: PolledSource,
  detail: string,
  workspaceDir: string,
): ReadinessCheck {
  const team = source.team ? ` --team ${source.team.name}` : "";
  return {
    id: "credentials",
    label: "Tracker credentials",
    status: "fail",
    detail: `${source.name}: ${detail}`,
    hint: `Run \`devintern worker connect linear${team}\` to authorize again`,
    nextStep: linearReauthorizeStep(
      `${team}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`,
    ),
  };
}

/** Whether a probe error means Linear refused the authorization itself. */
function isLinearAuthRejection(error: unknown): boolean {
  return (
    error instanceof LinearReauthRequiredError ||
    /Linear API error \(401\)|AUTHENTICATION_ERROR/.test(errorMessage(error))
  );
}

/** The failed row when the probe could not tell whether the connection works. */
function linearProbeFailure(
  source: PolledSource,
  detail: string,
  workspaceDir: string,
): ReadinessCheck {
  const command = `devintern worker doctor${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  return {
    id: "credentials",
    label: "Tracker credentials",
    status: "fail",
    detail: `${source.name}: ${detail}`,
    hint: `Check that Linear is reachable, then run \`${command}\` again`,
    nextStep: {
      id: "retry-credentials",
      message: `${source.name}: the Linear credential check did not finish. Run it again later`,
      command,
    },
  };
}

/**
 * The row for Linear with neither an OAuth connection nor an API key: nothing
 * is broken, a person still has to connect it.
 */
function linearNotConnected(source: PolledSource, workspaceDir: string): ReadinessCheck {
  const team = source.team?.name;
  const teamFlag = team ? ` --team ${team}` : "";
  const flags = `${teamFlag}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  return {
    id: "credentials",
    label: "Tracker credentials",
    status: "action",
    detail: `${source.name}: Linear is not connected yet`,
    hint:
      `Run \`devintern worker connect linear${flags}\` (a Linear workspace admin approves), ` +
      `or set LINEAR_API_KEY in ${source.credentialLocation}`,
    nextStep: linearAuthorizeStep({ workspaceDir, team, flags }),
  };
}

/** One source's "Tracker credentials" row. */
export async function credentialCheck(
  source: PolledSource,
  ctx: {
    workspaceDir: string;
    offline: boolean;
    timeoutMs: number;
    deps: { probeCredentials?: (tracker: string, env: Env) => Promise<void> };
  },
): Promise<{ check: ReadinessCheck; outcome: "ok" | "unconnected" | "missing" | "rejected" }> {
  const row = { id: "credentials", label: "Tracker credentials" } as const;
  const missing = withoutOAuthSatisfiedKeys(
    source.tracker,
    trackerRequiredEnv(source.tracker).filter((key) => !source.env[key]),
    source.env,
  );
  if (source.tracker === "linear" && missing.includes("LINEAR_API_KEY")) {
    return { outcome: "unconnected", check: linearNotConnected(source, ctx.workspaceDir) };
  }
  if (missing.length > 0) {
    return {
      outcome: "missing",
      check: {
        ...row,
        status: "fail",
        detail: `${source.name}: missing ${missing.join(", ")}`,
        hint: source.credentialHint,
      },
    };
  }
  const linearAuth = () => (source.tracker === "linear" ? resolveLinearAuth(source.env) : null);
  const before = linearAuth();
  let probeError: string | undefined;
  let authRejected = false;
  if (!ctx.offline && !(before?.kind === "oauth" && before.credential.needsReauth)) {
    try {
      await withTimeout(
        (ctx.deps.probeCredentials ?? probeTrackerCredentials)(source.tracker, source.env),
        ctx.timeoutMs,
        "credential check",
      );
    } catch (error) {
      probeError = errorMessage(error);
      authRejected = isLinearAuthRejection(error);
    }
  }
  // Re-read: the probe may have refreshed the token or found it revoked.
  const linear = linearAuth();
  if (linear?.kind === "oauth" && (linear.credential.needsReauth || probeError)) {
    const { needsReauth } = linear.credential;
    const reason = probeError && !needsReauth ? `: ${probeError}` : "";
    const failure = needsReauth || authRejected ? linearOAuthFailure : linearProbeFailure;
    return {
      outcome: "rejected",
      check: failure(source, `${describeLinearAuth(linear)}${reason}`, ctx.workspaceDir),
    };
  }
  if (probeError) {
    return {
      outcome: "rejected",
      check: { ...row, status: "fail", ...credentialFailure(source, probeError) },
    };
  }
  const detail = linear ? `${source.name}: ${describeLinearAuth(linear)}` : source.name;
  return { outcome: "ok", check: { ...row, status: "ok", detail } };
}
