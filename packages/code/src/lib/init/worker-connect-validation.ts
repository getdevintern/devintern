/** Which `devintern worker connect` flags are valid for which target, and which exclude each other. */

import { isSentryCloudUrl } from "../observability/sentry-auth";
import { WORKER_CONNECT_TARGETS } from "./worker-connect-args";
import type { ParsedConnectArgs } from "./worker-connect-args";

/** Targets with an authorization that `--no-wait` starts and `--status` checks. */
const AUTHORIZATION_TARGETS = new Set(["github", "linear", "jira", "sentry"]);

/** Targets with a relay connection that `--disconnect` removes. */
const DISCONNECT_TARGETS = new Set(["gitlab", "jira", "sentry"]);

/** Targets that have no team of their own to select. */
const TEAMLESS_TARGETS = new Set(["gitlab", "all", "status", "sentry", "datadog"]);

/** Targets that add error monitors to workspace.toml. */
const MONITOR_TARGETS = new Set(["sentry", "datadog"]);

type FlagCheck = [flag: string, isSet: (parsed: ParsedConnectArgs) => boolean];

/** Options of every error-monitor target. */
const MONITOR_FLAGS: readonly FlagCheck[] = [
  ["--query", (parsed) => parsed.query !== undefined],
  ["--env-file", (parsed) => parsed.envFile !== undefined],
  ["--yes", (parsed) => parsed.yes],
  ["--non-interactive", (parsed) => parsed.nonInteractive],
];

const SENTRY_ONLY_FLAGS: readonly FlagCheck[] = [
  ["--org", (parsed) => parsed.organization !== undefined],
  ["--project", (parsed) => parsed.projects.length > 0],
  ["--sentry-url", (parsed) => parsed.sentryUrl !== undefined],
  ["--token", (parsed) => parsed.token],
  ["--claim", (parsed) => parsed.claim !== undefined],
];

const SELF_HOSTED_URL_FLAG = "--sentry-url (self-hosted Sentry uses auth tokens)";

/** What `connect sentry --disconnect` cannot be combined with; `--takeover` is refused for every target. */
const SENTRY_DISCONNECT_CONFLICTS: readonly FlagCheck[] = [
  ["--no-wait", (parsed) => parsed.noWait],
  ["--status", (parsed) => parsed.status],
  ["--claim", (parsed) => parsed.claim !== undefined],
  ["--token", (parsed) => parsed.token],
  ["--env-file", (parsed) => parsed.envFile !== undefined],
  ["--project", (parsed) => parsed.projects.length > 0],
  ["--repo", (parsed) => parsed.repo !== undefined],
  ["--query", (parsed) => parsed.query !== undefined],
  ["--yes", (parsed) => parsed.yes],
  [SELF_HOSTED_URL_FLAG, (parsed) => !isSentryCloudUrl(parsed.sentryUrl)],
];

/** The OAuth flags of a tracker target, which exclude each other. */
function oauthFlagConflict(parsed: ParsedConnectArgs, credentialFlag: string, set: boolean) {
  const oauthFlags = [
    parsed.noWait && "--no-wait",
    parsed.status && "--status",
    parsed.complete !== undefined && "--complete",
  ].filter(Boolean);
  if (set && oauthFlags.length > 0)
    return `${credentialFlag} and ${oauthFlags[0]} cannot be combined.`;
  if (parsed.complete !== undefined && oauthFlags.length > 1) {
    return `--complete and ${oauthFlags[0]} cannot be combined.`;
  }
  return undefined;
}

/** Flags of the Linear and Jira targets, which exclude each other. */
function validateOAuthTrackerArgs(parsed: ParsedConnectArgs): string | undefined {
  const { target } = parsed;
  if (target !== "linear" && parsed.apiKey) {
    return "--api-key is only valid for the Linear connect target.";
  }
  if (target !== "jira" && parsed.apiToken) {
    return "--api-token is only valid for the Jira connect target.";
  }
  if (target !== "jira" && target !== "datadog" && parsed.site !== undefined) {
    return "--site is only valid for the Jira and Datadog connect targets.";
  }
  if (target !== "linear" && target !== "jira" && parsed.complete !== undefined) {
    return "--complete is only valid for the Linear and Jira connect targets.";
  }
  if (target === "linear") return oauthFlagConflict(parsed, "--api-key", parsed.apiKey);
  if (target !== "jira") return undefined;
  if (parsed.disconnect) {
    const other = [
      parsed.noWait && "--no-wait",
      parsed.status && "--status",
      parsed.complete !== undefined && "--complete",
      parsed.apiToken && "--api-token",
    ].find(Boolean);
    return other ? `--disconnect and ${other} cannot be combined.` : undefined;
  }
  return oauthFlagConflict(parsed, "--api-token", parsed.apiToken);
}

/** The integration flags of `connect sentry` exclude the auth-token ones. */
function validateSentryArgs(parsed: ParsedConnectArgs): string | undefined {
  if (parsed.target !== "sentry") return undefined;
  if (parsed.disconnect) {
    const other = SENTRY_DISCONNECT_CONFLICTS.find(([, isSet]) => isSet(parsed));
    return other ? `--disconnect and ${other[0]} cannot be combined.` : undefined;
  }
  const steps = [
    parsed.claim !== undefined && "--claim",
    parsed.noWait && "--no-wait",
    parsed.status && "--status",
  ].filter(Boolean);
  const flag = steps[0] || (parsed.takeover && "--takeover");
  if (!flag) return undefined;
  if (steps.length > 1) return `${steps[0]} and ${steps[1]} cannot be combined.`;
  const tokenFlag = parsed.token
    ? "--token"
    : parsed.envFile !== undefined
      ? "--env-file"
      : !isSentryCloudUrl(parsed.sentryUrl) && SELF_HOSTED_URL_FLAG;
  return tokenFlag ? `${flag} and ${tokenFlag} cannot be combined.` : undefined;
}

/** Flags of the GitHub sign-in. */
function validateGitHubArgs(parsed: ParsedConnectArgs): string | undefined {
  const flag = (parsed.pat && "--pat") || (parsed.reauthorize && "--reauthorize");
  if (!flag) return undefined;
  if (parsed.target !== "github") return `${flag} is only valid for the GitHub connect target.`;
  if (parsed.pat && parsed.reauthorize) return "--pat and --reauthorize cannot be combined.";
  if (parsed.reauthorize && parsed.status) return "--reauthorize and --status cannot be combined.";
  return undefined;
}

/** Flags that belong to other targets than the selected one. */
function validateTargetScope(parsed: ParsedConnectArgs): string | undefined {
  const { target } = parsed;
  if (parsed.team && TEAMLESS_TARGETS.has(target)) {
    return "--team is only valid for the GitHub and tracker connect targets.";
  }
  if (parsed.repo && !MONITOR_TARGETS.has(target)) {
    return "--repo is only valid for Sentry and Datadog connect.";
  }
  if (parsed.disconnect && !DISCONNECT_TARGETS.has(target)) {
    return "--disconnect is only valid for the GitLab, Jira and Sentry connect targets.";
  }
  if (target !== "sentry") {
    const sentryOnly = SENTRY_ONLY_FLAGS.find(([, isSet]) => isSet(parsed));
    if (sentryOnly) return `${sentryOnly[0]} is only valid for the Sentry connect target.`;
  }
  if (target !== "datadog" && parsed.services.length > 0) {
    return "--service is only valid for the Datadog connect target.";
  }
  if (!MONITOR_TARGETS.has(target)) {
    const monitorOnly = MONITOR_FLAGS.find(([, isSet]) => isSet(parsed));
    if (monitorOnly) {
      return `${monitorOnly[0]} is only valid for the Sentry and Datadog connect targets.`;
    }
  }
  if (parsed.noWait && target !== "all" && !AUTHORIZATION_TARGETS.has(target)) {
    return "--no-wait is only valid for the GitHub, Linear, Jira and Sentry connect targets.";
  }
  return undefined;
}

/** `--status` needs a target with an authorization to check. */
function validateStatusScope(parsed: ParsedConnectArgs): string | undefined {
  if (!parsed.status || AUTHORIZATION_TARGETS.has(parsed.target)) return undefined;
  return "--status is only valid for the GitHub, Linear, Jira and Sentry connect targets.";
}

/** Flag combinations that are invalid whatever the target. */
function validateSharedFlags(parsed: ParsedConnectArgs): string | undefined {
  if (parsed.takeover && (parsed.target === "status" || parsed.target === "datadog")) {
    return "--takeover is only valid for relay connect targets (github, gitlab, trackers, sentry).";
  }
  if (parsed.takeover && parsed.disconnect) {
    return "--takeover and --disconnect cannot be combined.";
  }
  if (parsed.noWait && parsed.status) {
    return "--no-wait and --status cannot be combined: --no-wait starts a pairing, --status checks it.";
  }
  return undefined;
}

/**
 * Validate the parsed flags; returns an error message or undefined when valid.
 * The order of the checks decides which error is reported when several apply.
 */
export function validateConnectArgs(parsed: ParsedConnectArgs): string | undefined {
  if (!WORKER_CONNECT_TARGETS.has(parsed.target)) {
    return (
      `Unsupported connect target '${parsed.target}'. ` +
      "Available: github, gitlab, linear, asana, trello, azure-devops, jira, sentry, datadog, status."
    );
  }
  return (
    validateGitHubArgs(parsed) ??
    validateTargetScope(parsed) ??
    validateSentryArgs(parsed) ??
    validateStatusScope(parsed) ??
    validateOAuthTrackerArgs(parsed) ??
    validateSharedFlags(parsed)
  );
}
