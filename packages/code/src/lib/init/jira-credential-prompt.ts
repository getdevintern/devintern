/**
 * The questions `worker init` asks about Jira: "Connect with Atlassian" or an
 * API token. The site URL comes first because it decides: Jira Cloud
 * (`*.atlassian.net`) on a relay with Jira sign-in offers both; a relay without
 * sign-in, `--no-relay`, or a non-Cloud URL (unsupported) goes straight to the
 * API token. The connect itself is injected (`worker-init-jira.ts`), so
 * `wizard.ts` can use these without an import cycle.
 */

import { createPromptAttempts, promptSteps } from "@devintern/task-trackers";
import type { LogFn, PromptFn } from "@devintern/task-trackers";

import { isJiraCloudSite } from "../relay/jira-fallback";
import { JIRA_OAUTH_UNAVAILABLE } from "../relay/jira-oauth-availability";
import { trackFunnelStep } from "../observability/analytics";
import type { WizardConnectResult } from "./linear-credential-prompt";
import type { EnvPromptStep } from "./scaffold";
import { askYesNo } from "./worker-init-policy";

/** A stored OAuth connection, which wins over a pasted API token even when revoked. */
export interface JiraWizardConnection {
  siteName: string;
  siteUrl: string;
  /** Jira rejected the stored authorization. */
  needsReauth: boolean;
  /** Set when it belongs to one `[[teams]]` entry. */
  team?: string;
  credentialFile: string;
  /** The `worker connect jira` command that authorizes it again. */
  command: string;
}

/** What the wizard needs to offer and use a Jira OAuth connection. */
export interface JiraWizardConnect {
  /** The OAuth connection the workspace already has. */
  connection: () => JiraWizardConnection | null;
  /** Run `connect jira` for `site` and wait for the approval; absent with `--no-relay`. */
  connect?: (site?: string) => Promise<WizardConnectResult>;
  /** Whether the relay offers Jira sign-in; only asked when `connect` is set. */
  available: () => Promise<boolean>;
}

/**
 * Ask how to connect Jira, and run the OAuth flow when chosen. A connect that
 * fails asks again, so an API token stays one answer away; a skipped sign-in
 * leaves the connection for after setup.
 *
 * @param site - The Jira URL the person gave; empty when unknown
 * @returns `oauth` when the workspace has a connection (a revoked one too,
 *   since a token would not be used), `later` when the sign-in was skipped,
 *   else `api-token`
 */
export async function chooseJiraCredential(
  jira: JiraWizardConnect,
  io: { prompt: PromptFn; log: LogFn },
  site: string,
): Promise<"oauth" | "api-token" | "later"> {
  const { prompt, log } = io;
  const connection = jira.connection();
  if (connection) {
    if (!connection.needsReauth) {
      log(`   Using the Jira OAuth connection (${connection.siteName}, ${connection.siteUrl}).`);
    } else {
      log(`⚠️  The Jira connection (${connection.siteName}) expired or was revoked.`);
      await reauthorizeJira(jira, connection, io);
    }
    return "oauth";
  }
  if (site && !isJiraCloudSite(site)) {
    log(
      "   Only Jira Cloud (*.atlassian.net) works; Jira Data Center and Server are not supported.",
    );
    return "api-token";
  }
  if (!jira.connect) {
    log("   --no-relay: connecting with Atlassian uses the relay, so use an API token instead.");
    return "api-token";
  }
  const tokenOnly = () => {
    log(`   ${JIRA_OAUTH_UNAVAILABLE}, so use an API token instead.`);
    return "api-token" as const;
  };
  if (!(await jira.available())) return tokenOnly();
  const reject = createPromptAttempts("Jira connection");
  for (;;) {
    log("\nHow should DevIntern connect to Jira?");
    log("   1. Connect with Atlassian (recommended; comments and status changes will appear as");
    log("      the Atlassian account that approves)");
    log("   2. Use an API token");
    const answer = (await prompt("Enter 1 or 2 [1]: ")).trim();
    if (answer === "2") return "api-token";
    if (answer !== "" && answer !== "1") {
      log(`❌ Invalid choice: '${answer}'. Enter 1 or 2.`);
      reject();
      continue;
    }
    const result = await jira.connect(site || undefined);
    // The tokens can be saved even when the relay registration after them failed.
    if (result === "connected" || jira.connection()?.needsReauth === false) {
      void trackFunnelStep("credentials_checked", { result: "passed", tracker: "jira" });
      return "oauth";
    }
    if (result === "skipped") {
      void trackFunnelStep("credentials_checked", { result: "skipped", tracker: "jira" });
      log("   Jira is not connected yet; connect it after setup.");
      return "later";
    }
    void trackFunnelStep("credentials_checked", { result: "failed", tracker: "jira" });
    // The relay can still refuse the start after saying it has OAuth.
    if (!(await jira.available())) return tokenOnly();
    log("   Jira is not connected yet.");
    reject("Jira did not connect; run `devintern worker init` again, or use an API token");
  }
}

/**
 * Authorize a stored connection again, or say how to. A team's connection and
 * `--no-relay` only get the instructions: the wizard's connect is
 * workspace-wide and goes through the relay.
 */
export async function reauthorizeJira(
  jira: JiraWizardConnect,
  connection: JiraWizardConnection,
  io: { prompt: PromptFn; log: LogFn },
): Promise<void> {
  let unavailable = jira.connect !== undefined && !(await jira.available());
  if (
    !unavailable &&
    jira.connect &&
    !connection.team &&
    (await askYesNo(io, "Authorize Jira again? [Y/n]: ", true))
  ) {
    if ((await jira.connect(connection.siteUrl)) === "connected") return;
    unavailable = !(await jira.available());
  }
  io.log(
    unavailable
      ? `   ${JIRA_OAUTH_UNAVAILABLE}.`
      : `   Authorize it again with \`${connection.command}\` (uses the DevIntern relay).`,
  );
  io.log("   An API token is not used while this connection is saved. To use a token instead,");
  io.log(`   delete ${connection.credentialFile} and run \`devintern worker init\` again.`);
}

/**
 * The Jira part of the credential step: ask the site URL (it decides whether
 * OAuth can be offered), then the way to connect. With OAuth the site comes from the
 * authorization, so no URL, email or token is saved; only the default project
 * key is asked. When the connection is left for later the URL is kept, so the
 * next run can offer it.
 *
 * @param values - Receives the answers. `JIRA_BASE_URL` already set is the Enter
 *   default; it stays set unless OAuth is connected
 * @returns true when OAuth is connected or left for later and nothing else needs asking; false
 *   when the remaining API-token questions should be asked
 */
export async function askJiraCredential(
  jira: JiraWizardConnect,
  io: { prompt: PromptFn; promptSecret: PromptFn; log: LogFn },
  steps: EnvPromptStep[],
  values: Record<string, string>,
): Promise<boolean> {
  const { prompt, promptSecret, log } = io;
  // A stored connection already knows its site.
  if (!jira.connection()) {
    await promptSteps(
      steps
        .filter((step) => step.key === "JIRA_BASE_URL")
        .map((step) =>
          values.JIRA_BASE_URL
            ? { ...step, defaultValue: values.JIRA_BASE_URL, defaultInBrackets: true }
            : step,
        ),
      prompt,
      log,
      values,
      promptSecret,
    );
  }
  const choice = await chooseJiraCredential(jira, io, values.JIRA_BASE_URL ?? "");
  if (choice === "api-token") return false;
  if (choice === "oauth") delete values.JIRA_BASE_URL;
  await promptSteps(
    steps.filter((step) => step.key === "JIRA_DEFAULT_PROJECT_KEY"),
    prompt,
    log,
    values,
    promptSecret,
  );
  return true;
}
