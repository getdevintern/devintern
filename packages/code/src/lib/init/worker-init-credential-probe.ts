/** The flags-mode "Tracker credential probe" row of `worker init --non-interactive`. */

import { trackerRequiredEnv } from "../trackers/manager";
import { errorMessage } from "./worker-init-fs";
import type { Plan } from "./worker-init-noninteractive-plan";
import type { InitCheck, NonInteractiveInitDeps } from "./worker-init-noninteractive-types";
import { githubCredentialRow } from "./worker-init-query-failure";
import { withTimeout } from "./worker-init-run";
import { trackerDisplayName } from "./worker-init-tracker";

/** Linear without an API key, or Jira or GitHub without a token: an OAuth connection, or none yet. */
export function usesStoredAuth(plan: Plan): boolean {
  if (plan.tracker === "github") return !plan.credentialEnv.GITHUB_TOKEN;
  if (plan.tracker === "jira") {
    return !plan.credentialEnv.JIRA_API_TOKEN && !plan.credentialEnv.JIRA_EMAIL;
  }
  return plan.tracker === "linear" && !plan.credentialEnv.LINEAR_API_KEY;
}

const STORED_AUTH_MESSAGES: Record<string, string> = {
  github: "no GITHUB_TOKEN: the Tracker credentials check covers the GitHub sign-in",
  jira: "no JIRA_API_TOKEN: the Tracker credentials check covers the Jira connection",
  linear: "no LINEAR_API_KEY: the Tracker credentials check covers the Linear connection",
};

/** Probe the tracker credentials the way the wizard does. */
export async function flagsCredentialCheck(
  plan: Plan,
  probe: NonNullable<NonInteractiveInitDeps["probe"]>,
  timeoutMs: number,
): Promise<InitCheck> {
  const name = trackerDisplayName(plan.tracker);
  const keys = trackerRequiredEnv(plan.tracker);
  const base = { name: "tracker-auth", label: "Tracker credential probe" } as const;
  if (usesStoredAuth(plan)) {
    return {
      ...base,
      status: "skipped",
      message: STORED_AUTH_MESSAGES[plan.tracker] ?? "",
    };
  }
  if (plan.tracker === "markdown") {
    return { ...base, status: "skipped", message: "markdown tracker: no credentials to check" };
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(plan.credentialEnv)) if (value) env[key] = value;
  try {
    await withTimeout(probe(plan.tracker, env), timeoutMs, `${name} credential check`);
    // Only name variables the probe actually exercised: without GITHUB_REPO
    // the GitHub check covers the token alone.
    const verified = keys.filter((key) => env[key] || key !== "GITHUB_REPO");
    return { ...base, status: "pass", message: `${name} accepted ${verified.join(", ")}` };
  } catch (error) {
    const message = errorMessage(error);
    // An invalid token or one that cannot see the repository: the wizard's wording.
    const github = plan.tracker === "github" ? githubCredentialRow(message, env.GITHUB_REPO) : null;
    if (github)
      return { ...base, status: "fail", ...github, message: `${name}: ${github.message}` };
    // The HTTP status a tracker error names, for the credential-probe message.
    const status = /\b(401|403)\b/.exec(message)?.[1];
    return {
      ...base,
      status: "fail",
      message: status
        ? `${name} rejected the credentials (HTTP ${status}): ${message}`
        : `${name} credential check failed: ${message}`,
      hint: `Check ${keys.join(", ")} in the environment or --env-file`,
    };
  }
}
