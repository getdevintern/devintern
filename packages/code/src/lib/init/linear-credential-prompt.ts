/**
 * The questions `worker init` asks about Linear: "Connect with Linear" or a
 * pasted API key, and the default team key. The connect itself is injected
 * (`worker-init-linear.ts`), so `wizard.ts` can use these without an import
 * cycle.
 */

import { createPromptAttempts, promptSteps } from "@devintern/task-trackers";
import type { LinearTeam, LogFn, PromptFn } from "@devintern/task-trackers";

import { trackFunnelStep } from "../observability/analytics";
import { LINEAR_OAUTH_UNAVAILABLE } from "../relay/linear-oauth-availability";
import { TRACKER_SETUP } from "./scaffold";
import { askYesNo } from "./worker-init-policy";

/** A stored OAuth connection, which wins over a pasted API key even when revoked. */
export interface LinearWizardConnection {
  organization: string;
  /** Linear rejected the stored authorization. */
  needsReauth: boolean;
  /** Set when it belongs to one `[[teams]]` entry. */
  team?: string;
  credentialFile: string;
  /** The `worker connect linear` command that authorizes it again. */
  command: string;
}

/**
 * How a browser connection started by the wizard ended: `skipped` means the
 * DevIntern sign-in it needs was skipped or declined, `failed` is an error or a
 * refused approval.
 */
export type WizardConnectResult = "connected" | "skipped" | "failed";

/** What the wizard needs to offer and use a Linear OAuth connection. */
export interface LinearWizardConnect {
  /** The OAuth connection the workspace already has. */
  connection: () => LinearWizardConnection | null;
  /** Run `connect linear` and wait for the approval; absent with `--no-relay`. */
  connect?: () => Promise<WizardConnectResult>;
  /** Whether the relay offers Linear sign-in; only asked when `connect` is set. */
  available: () => Promise<boolean>;
  /** Teams of the connected organization. */
  teams: () => Promise<LinearTeam[]>;
}

/**
 * Ask how to connect Linear, and run the OAuth flow when chosen. A connect
 * that fails asks again, so an API key stays one answer away; a skipped sign-in
 * leaves the connection for after setup.
 *
 * @returns `oauth` when the workspace has a connection (a revoked one too,
 *   since a key would not be used), `later` when the sign-in was skipped, else
 *   `api-key`
 */
export async function chooseLinearCredential(
  linear: LinearWizardConnect,
  prompt: PromptFn,
  log: LogFn,
): Promise<"oauth" | "api-key" | "later"> {
  const connection = linear.connection();
  if (connection) {
    const { organization, needsReauth } = connection;
    if (!needsReauth) {
      log(`   Using the Linear OAuth connection (organization ${organization}).`);
    } else {
      log(`⚠️  The Linear connection (organization ${organization}) expired or was revoked.`);
      await reauthorizeLinear(linear, connection, { prompt, log });
    }
    return "oauth";
  }
  if (!linear.connect) {
    log("   --no-relay: connecting with Linear uses the relay, so paste an API key instead.");
    return "api-key";
  }
  const apiKeyOnly = () => {
    log(`   ${LINEAR_OAUTH_UNAVAILABLE}, so paste an API key instead.`);
    return "api-key" as const;
  };
  if (!(await linear.available())) return apiKeyOnly();
  const reject = createPromptAttempts("Linear connection");
  for (;;) {
    log("\nHow should DevIntern connect to Linear?");
    log("   1. Connect with Linear (recommended, a workspace admin approves)");
    log("   2. Paste an API key");
    const answer = (await prompt("Enter 1 or 2 [1]: ")).trim();
    if (answer === "2") return "api-key";
    if (answer !== "" && answer !== "1") {
      log(`❌ Invalid choice: '${answer}'. Enter 1 or 2.`);
      reject();
      continue;
    }
    const result = await linear.connect();
    // The tokens can be saved even when the relay registration after them failed.
    if (result === "connected" || linear.connection()?.needsReauth === false) {
      void trackFunnelStep("credentials_checked", { result: "passed", tracker: "linear" });
      return "oauth";
    }
    if (result === "skipped") {
      void trackFunnelStep("credentials_checked", { result: "skipped", tracker: "linear" });
      log("   Linear is not connected yet; connect it after setup.");
      return "later";
    }
    void trackFunnelStep("credentials_checked", { result: "failed", tracker: "linear" });
    // The relay can still refuse the start after saying it has OAuth.
    if (!(await linear.available())) return apiKeyOnly();
    log("   Linear is not connected yet.");
    reject("Linear did not connect; run `devintern worker init` again, or paste an API key");
  }
}

/**
 * Authorize a stored connection again, or say how to. A team's connection and
 * `--no-relay` only get the instructions: the wizard's connect is
 * workspace-wide and goes through the relay.
 */
export async function reauthorizeLinear(
  linear: LinearWizardConnect,
  connection: LinearWizardConnection,
  io: { prompt: PromptFn; log: LogFn },
): Promise<void> {
  let unavailable = linear.connect !== undefined && !(await linear.available());
  if (
    !unavailable &&
    linear.connect &&
    !connection.team &&
    (await askYesNo(io, "Authorize Linear again? [Y/n]: ", true))
  ) {
    if ((await linear.connect()) === "connected") return;
    unavailable = !(await linear.available());
  }
  io.log(
    unavailable
      ? `   ${LINEAR_OAUTH_UNAVAILABLE}.`
      : `   Authorize it again with \`${connection.command}\` (uses the DevIntern relay).`,
  );
  io.log("   An API key is not used while this connection is saved. To use a key instead,");
  io.log(`   delete ${connection.credentialFile} and run \`devintern worker init\` again.`);
}

/**
 * The default team key without an API key: taken from the connected organization
 * when it has one team, else asked (with the keys listed once connected).
 */
export async function askLinearTeamKey(
  linear: LinearWizardConnect,
  io: { prompt: PromptFn; log: LogFn },
  values: Record<string, string>,
): Promise<void> {
  let teams: LinearTeam[] = [];
  try {
    teams = await linear.teams();
  } catch (error) {
    io.log(`⚠️  Could not list the Linear teams: ${(error as Error).message}`);
  }
  if (teams.length === 1) {
    values.LINEAR_DEFAULT_TEAM_KEY = teams[0]!.key;
    io.log(`   Default Linear team key: ${teams[0]!.key} (${teams[0]!.name})`);
    return;
  }
  if (teams.length > 1) {
    io.log(`   Teams: ${teams.map((team) => `${team.key} (${team.name})`).join(", ")}`);
  }
  const steps = TRACKER_SETUP.linear!.filter((step) => step.key === "LINEAR_DEFAULT_TEAM_KEY");
  await promptSteps(steps, io.prompt, io.log, values);
}
