/**
 * `devintern worker connect jira --disconnect`: tell the relay to drop the
 * site's route, then delete the stored credential and any unfinished
 * authorization. The relay call comes first, so a failure leaves the credential
 * in place for a retry.
 */

import { rmSync } from "fs";

import {
  getJiraAccessToken,
  jiraOAuthCredentialPath,
  loadJiraOAuthCredential,
} from "@devintern/task-trackers";

import { failureOutcome } from "./connect-worker";
import type { ConnectOutcome } from "./connect-worker";
import {
  clearPendingJiraAuthorization,
  jiraConnectCommand,
  jiraRelayDeps,
  loadPendingJiraAuthorization,
} from "./jira-oauth";
import type { JiraOAuthOptions } from "./jira-oauth";
import { createRelayJiraRefresh } from "./jira-oauth-token";
import { deleteJiraWebhook } from "./jira-webhook";
import {
  connectRequest,
  loadRelayState,
  refreshWorkerOwned,
  relayResponseError,
  saveRelayState,
  workerFields,
} from "./state";
import type { RelayRegistration } from "./state";

/** Forget the Jira source in this workspace's relay state. */
function forgetJiraSource(options: JiraOAuthOptions, registrations?: RelayRegistration[]): void {
  const state = loadRelayState(options.workingDir);
  if (!state) return;
  const base = {
    ...state,
    ...(registrations ? { registrations } : {}),
    sources: (state.sources ?? []).filter(
      (entry) => !(entry.source === "jira" && (entry.team ?? "") === (options.team ?? "")),
    ),
  };
  let next = refreshWorkerOwned(base, registrations);
  if (next.worker) {
    const owned = (next.worker.owned ?? []).filter(
      (ref) =>
        !(ref.kind === "source" && ref.key === "jira" && (ref.team ?? "") === (options.team ?? "")),
    );
    if (owned.length !== (next.worker.owned ?? []).length) {
      next = { ...next, worker: { ...next.worker, owned } };
    }
  }
  saveRelayState(next, options.workingDir);
}

/**
 * Disconnect Jira OAuth for this workspace (or team).
 *
 * @returns Process exit code
 */
export async function disconnectJira(
  accessToken: string,
  deps: Pick<
    JiraOAuthOptions,
    "workingDir" | "team" | "relayUrl" | "fetchImpl" | "workspaceFlag"
  > & {
    onOutcome?: (outcome: ConnectOutcome) => void;
  },
): Promise<number> {
  const options: JiraOAuthOptions = { ...deps, accessToken };
  const scope = { workspaceDir: options.workingDir, team: options.team };
  try {
    const credential = loadJiraOAuthCredential(scope);
    const pending = loadPendingJiraAuthorization(options.workingDir, options.team);
    if (!credential && !pending) {
      console.log("ℹ️  No Jira OAuth connection to remove for this workspace.");
      deps.onOutcome?.({ kind: "disconnected", target: "jira" });
      return 0;
    }
    let registrations: RelayRegistration[] | undefined;
    let webhookWarning: string | null = null;
    if (credential) {
      // Delete the webhook while the credential still works; the relay drops the route next.
      webhookWarning = await deleteJiraWebhook({
        scope,
        fetchImpl: options.fetchImpl,
        getAccessToken: () =>
          getJiraAccessToken({
            ...scope,
            refreshTokens: createRelayJiraRefresh({
              accessToken: options.accessToken,
              relayUrl: options.relayUrl,
              fetchImpl: options.fetchImpl,
            }),
          }),
      }).catch((error: Error) => error.message);
      const relayDeps = jiraRelayDeps(options);
      const response = await connectRequest(
        options.accessToken,
        {
          action: "disconnect-jira-app",
          cloudId: credential.cloudId,
          team: options.team,
          ...workerFields(relayDeps),
        },
        relayDeps,
      );
      // 404: the route is already gone, which is what was asked for.
      if (!response.ok && response.status !== 404) throw await relayResponseError(response);
      const data = response.ok
        ? ((await response.json().catch(() => null)) as { registrations?: unknown } | null)
        : null;
      if (Array.isArray(data?.registrations)) {
        registrations = data.registrations as RelayRegistration[];
      }
      rmSync(jiraOAuthCredentialPath(scope), { force: true });
    }
    if (pending) clearPendingJiraAuthorization(options.workingDir, pending);
    forgetJiraSource(options, registrations);
    console.log(
      `✅ Disconnected Jira${credential ? ` (${credential.siteName})` : ""}; the stored credential was deleted.`,
    );
    if (credential?.webhook) {
      console.log(
        webhookWarning
          ? `⚠️  The Jira webhook could not be deleted (${webhookWarning}); Atlassian removes it when it expires${
              credential.webhook.expiresAt
                ? ` (${new Date(credential.webhook.expiresAt).toISOString()})`
                : ""
            }.`
          : "   Deleted the Jira webhook.",
      );
    }
    console.log(
      "   Revoke DevIntern in Atlassian too: https://id.atlassian.com/manage-profile/apps",
    );
    console.log(`   Connect again with \`${jiraConnectCommand(options)}\`.`);
    deps.onOutcome?.({ kind: "disconnected", target: "jira" });
    return 0;
  } catch (error) {
    console.error(`❌ Jira disconnect failed: ${(error as Error).message}`);
    deps.onOutcome?.(failureOutcome("jira", error));
    return 1;
  }
}
