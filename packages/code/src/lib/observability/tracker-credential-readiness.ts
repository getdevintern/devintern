/**
 * The "Tracker credentials" row of `worker doctor`: required variables, the
 * Linear credential kind, and one authenticated probe per polled source.
 */

import {
  defaultProbe,
  LinearClient,
  linearOAuthCredentialPath,
  LinearReauthRequiredError,
  LinearTokenError,
  resolveLinearAuth,
  withoutOAuthSatisfiedKeys,
} from "@devintern/task-trackers";
import type { LinearAuth } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import {
  LINEAR_OAUTH_UNAVAILABLE,
  linearOAuthAvailability,
} from "../relay/linear-oauth-availability";
import { isJiraCloudSite } from "../relay/jira-fallback";
import { jiraOAuthAvailability } from "../relay/jira-oauth-availability";
import { isAuthUnreachable } from "../relay/oauth-relay-common";
import { resolveRelayUrl } from "../relay/state";
import { resolveJiraAuthForApi } from "../trackers/jira/auth";
import { resolveLinearAuthForApi } from "../trackers/linear/auth";
import { trackerRequiredEnv } from "../trackers/manager";
import { workspaceConfigPath } from "../workspace/paths";
import { githubTrackerCredentialRow } from "./github-credential-check";
import { credentialFailure } from "./github-token-readiness";
import {
  describeLinearAuth,
  linearAuthorizeStep,
  linearReauthorizeStep,
} from "./linear-credential-check";
import {
  jiraNeedsReauth,
  jiraNotConnected,
  jiraOAuthRow,
  probeJiraOAuth,
} from "./jira-credential-check";
import { withTimeout } from "./polled-sources";
import type { PolledSource } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";
import { githubTokenEnv, resolveGitHubAuthForApi } from "../code-host/github/auth";

type Env = Record<string, string | undefined>;

/** Error message without a stack trace. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cheap authenticated call; a Linear OAuth connection may refresh its token. */
async function probeTrackerCredentials(tracker: string, env: Env): Promise<void> {
  const linear = tracker === "linear" ? resolveLinearAuthForApi(env) : null;
  if (linear?.kind === "oauth") {
    await new LinearClient(linear.clientAuth).getTeams();
    return;
  }
  const jira = tracker === "jira" ? resolveJiraAuthForApi(env) : null;
  if (jira?.kind === "oauth") {
    await probeJiraOAuth(jira);
    return;
  }
  const github = tracker === "github" ? resolveGitHubAuthForApi(env) : null;
  if (github?.kind === "oauth") {
    // `githubTokenEnv` swallows a failed refresh; an outage has to reach the row.
    await github.getToken().catch((error: unknown) => {
      if (isAuthUnreachable(error)) throw error;
    });
  }
  const probeEnv = tracker === "github" ? await githubTokenEnv(env) : env;
  await defaultProbe(
    tracker,
    Object.fromEntries(Object.entries(probeEnv).filter((e): e is [string, string] => !!e[1])),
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

/** The failed row for a dead OAuth connection that cannot be renewed on this relay. */
function linearOAuthUnrenewable(
  source: PolledSource,
  detail: string,
  credentialFile: string,
): ReadinessCheck {
  return {
    id: "credentials",
    label: "Tracker credentials",
    status: "fail",
    detail: `${source.name}: ${detail}`,
    hint:
      `${LINEAR_OAUTH_UNAVAILABLE}. To use an API key instead, delete ${credentialFile} ` +
      `and set LINEAR_API_KEY in ${source.credentialLocation}`,
  };
}

/** Whether a probe error means Linear refused the authorization itself. */
function isLinearAuthRejection(error: unknown): boolean {
  return (
    error instanceof LinearReauthRequiredError ||
    /Linear API error \(401\)|AUTHENTICATION_ERROR/.test(errorMessage(error))
  );
}

/**
 * Whether the probe failed before it reached Linear: the relay-backed refresh
 * had no DevIntern session or relay pairing, or the relay refused the session.
 * Signing in fixes that; running the doctor again does not.
 */
function isLinearRelayLoginFailure(error: unknown): boolean {
  return (
    error instanceof LinearTokenError &&
    (error.code === "relay_unavailable" || error.status === 401)
  );
}

/** The failed row when the token refresh needs a DevIntern sign-in and relay pairing. */
function linearRelaySignInRequired(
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
    hint:
      "Sign in with `devintern worker login` and check the relay pairing " +
      `(\`devintern worker connect\`), then run \`${command}\` again`,
    nextStep: {
      id: "linear-relay-login",
      message:
        `${source.name}: the Linear token refresh needs a DevIntern sign-in and a relay ` +
        "connection. Run `devintern worker login` (`devintern worker connect` pairs the relay), " +
        "then run the check again",
      command,
    },
  };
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

/** The failed row when the sign-in server could not be reached for a token refresh. */
function signInServerUnreachable(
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
    hint: `Check this machine's network connection, then run \`${command}\` again`,
    nextStep: {
      id: "retry-credentials",
      message: `${source.name}: the DevIntern sign-in server is unreachable. Run the check again later`,
      command,
    },
  };
}

/** What the relay questions need from the doctor run. */
interface RelayContext {
  workspaceDir: string;
  offline: boolean;
  noRelay?: boolean;
  processEnv?: Env;
}

/** `--offline` cannot ask the relay, so it keeps offering sign-in. */
async function linearSignInUnavailable(source: PolledSource, ctx: RelayContext): Promise<boolean> {
  if (ctx.noRelay) return true;
  if (ctx.offline) return false;
  // A team's env has no shell values; the shell wins, as in `worker connect`.
  const relayUrl = resolveRelayUrl({
    WORKER_RELAY_URL: ctx.processEnv?.WORKER_RELAY_URL || source.env.WORKER_RELAY_URL,
  });
  return !(await linearOAuthAvailability(relayUrl));
}

/**
 * Whether Jira sign-in is not an option for this source: a non-Cloud site,
 * or a relay without it.
 */
async function jiraSignInUnavailable(source: PolledSource, ctx: RelayContext): Promise<boolean> {
  const site = source.env.JIRA_BASE_URL?.trim();
  if (site && !isJiraCloudSite(site)) return true;
  // `--offline` cannot ask the relay, and missing token variables stay a failure there.
  if (ctx.noRelay || ctx.offline) return true;
  const relayUrl = resolveRelayUrl({
    WORKER_RELAY_URL: ctx.processEnv?.WORKER_RELAY_URL || source.env.WORKER_RELAY_URL,
  });
  return !(await jiraOAuthAvailability(relayUrl));
}

/** The failed row for an OAuth connection that is revoked or whose probe failed. */
async function linearOAuthRejection(
  source: PolledSource,
  linear: Extract<LinearAuth, { kind: "oauth" }>,
  probe: { probeError?: string; authRejected: boolean; relayLoginRequired: boolean },
  ctx: RelayContext,
): Promise<ReadinessCheck> {
  const { needsReauth } = linear.credential;
  const reason = probe.probeError && !needsReauth ? `: ${probe.probeError}` : "";
  const detail = `${describeLinearAuth(linear)}${reason}`;
  if (probe.relayLoginRequired) {
    return linearRelaySignInRequired(source, detail, ctx.workspaceDir);
  }
  if (!needsReauth && !probe.authRejected) {
    return linearProbeFailure(source, detail, ctx.workspaceDir);
  }
  return (await linearSignInUnavailable(source, ctx))
    ? linearOAuthUnrenewable(source, detail, linearOAuthCredentialPath(linear.scope))
    : linearOAuthFailure(source, detail, ctx.workspaceDir);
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

/** What the authenticated probe found; empty when it passed or did not run. */
interface ProbeResult {
  probeError?: string;
  probeFailure?: unknown;
  authRejected: boolean;
  relayLoginRequired: boolean;
}

/**
 * Run the source's credential probe, unless offline or a stored connection is
 * already known to need re-authorization (a probe could not succeed).
 */
async function runCredentialProbe(
  source: PolledSource,
  ctx: {
    offline: boolean;
    timeoutMs: number;
    deps: { probeCredentials?: (tracker: string, env: Env) => Promise<void> };
  },
  linearBefore: LinearAuth | null,
): Promise<ProbeResult> {
  const revoked =
    (linearBefore?.kind === "oauth" && linearBefore.credential.needsReauth) ||
    jiraNeedsReauth(source);
  if (ctx.offline || revoked) return { authRejected: false, relayLoginRequired: false };
  try {
    await withTimeout(
      (ctx.deps.probeCredentials ?? probeTrackerCredentials)(source.tracker, source.env),
      ctx.timeoutMs,
      "credential check",
    );
    return { authRejected: false, relayLoginRequired: false };
  } catch (error) {
    return {
      probeError: errorMessage(error),
      probeFailure: error,
      authRejected: isLinearAuthRejection(error),
      relayLoginRequired: isLinearRelayLoginFailure(error),
    };
  }
}

/**
 * The row of a source whose credential is an OAuth sign-in a person still has
 * to make (or, for GitHub, make again).
 *
 * @returns Null when the usual credential checks apply
 */
async function signInRow(
  source: PolledSource,
  ctx: RelayContext & {
    deps: { githubOAuthSupport?: (relayUrl: string) => Promise<"yes" | "no" | "unknown"> };
  },
  missing: readonly string[],
): Promise<{ check: ReadinessCheck; outcome: "unconnected" | "rejected" } | null> {
  if (
    source.tracker === "linear" &&
    missing.includes("LINEAR_API_KEY") &&
    !(await linearSignInUnavailable(source, ctx))
  ) {
    return { outcome: "unconnected", check: linearNotConnected(source, ctx.workspaceDir) };
  }
  // Only a source with no token at all waits for a person: a half-set token is a mistake.
  if (
    source.tracker === "jira" &&
    missing.length > 0 &&
    !source.env.JIRA_EMAIL &&
    !source.env.JIRA_API_TOKEN &&
    !(await jiraSignInUnavailable(source, ctx))
  ) {
    return { outcome: "unconnected", check: jiraNotConnected(source, ctx.workspaceDir) };
  }
  return githubTrackerCredentialRow(
    source,
    {
      ...ctx,
      processEnv: ctx.processEnv ?? process.env,
      githubOAuthSupport: ctx.deps.githubOAuthSupport,
    },
    missing,
  );
}

/** One source's "Tracker credentials" row. */
export async function credentialCheck(
  source: PolledSource,
  ctx: RelayContext & {
    timeoutMs: number;
    deps: {
      probeCredentials?: (tracker: string, env: Env) => Promise<void>;
      githubOAuthSupport?: (relayUrl: string) => Promise<"yes" | "no" | "unknown">;
    };
  },
): Promise<{ check: ReadinessCheck; outcome: "ok" | "unconnected" | "missing" | "rejected" }> {
  const row = { id: "credentials", label: "Tracker credentials" } as const;
  const missing = withoutOAuthSatisfiedKeys(
    source.tracker,
    trackerRequiredEnv(source.tracker).filter((key) => !source.env[key]),
    source.env,
  );
  const waiting = await signInRow(source, ctx, missing);
  if (waiting) return waiting;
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
  const { probeError, probeFailure, authRejected, relayLoginRequired } = await runCredentialProbe(
    source,
    ctx,
    linearAuth(),
  );
  if (probeError && isAuthUnreachable(probeFailure)) {
    return {
      outcome: "rejected",
      check: signInServerUnreachable(source, probeError, ctx.workspaceDir),
    };
  }
  const jira = jiraOAuthRow(source, ctx.workspaceDir, {
    error: probeError === undefined ? undefined : probeFailure,
  });
  if (jira) return { outcome: jira.ok ? "ok" : "rejected", check: jira.check };
  // Re-read: the probe may have refreshed the token or found it revoked.
  const linear = linearAuth();
  if (linear?.kind === "oauth" && (linear.credential.needsReauth || probeError)) {
    const check = await linearOAuthRejection(
      source,
      linear,
      { probeError, authRejected, relayLoginRequired },
      ctx,
    );
    return { outcome: "rejected", check };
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
