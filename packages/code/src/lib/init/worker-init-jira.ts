/**
 * "Connect with Atlassian" in the worker wizard: the same flow as
 * `devintern worker connect jira`, run inside the tracker step so the
 * ready-tasks query can already use the connection.
 */

import { requireAuthenticatedUser, createDefaultSupabaseAuthConfig } from "@devintern/auth";
import { jiraOAuthCredentialPath, resolveJiraAuth } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import { connectRelayTarget, resolveRelayUrl } from "../relay/connect";
import { jiraOAuthAvailability } from "../relay/jira-oauth-availability";
import { parseEnvFile } from "../workspace/env";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import type { JiraWizardConnect, JiraWizardConnection } from "./jira-credential-prompt";
import type { WizardConnectResult } from "./linear-credential-prompt";
import { ensureSignedIn } from "./worker-init-linear";
import { workerAuthSessionPath } from "./worker-init-activation";
import type { PromptRun } from "./worker-init-run";

/** The OAuth connection a run without a team uses, revoked ones included. */
function storedConnection(workspaceDir: string): JiraWizardConnection | null {
  const auth = resolveJiraAuth({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir });
  if (auth?.kind !== "oauth") return null;
  const { team } = auth.scope;
  const flags = `${team ? ` --team ${team}` : ""}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  return {
    siteName: auth.credential.siteName,
    siteUrl: auth.credential.siteUrl,
    needsReauth: auth.credential.needsReauth === true,
    ...(team ? { team } : {}),
    credentialFile: jiraOAuthCredentialPath(auth.scope),
    command: `devintern worker connect jira${flags}`,
  };
}

/** `connect jira` against the default workspace, which may not have a config yet. */
async function connectJira(
  run: PromptRun,
  workspaceDir: string,
  relayUrl: string,
  site: string | undefined,
): Promise<WizardConnectResult> {
  ensureWorkspaceCodeState(workspaceDir);
  const signIn = await ensureSignedIn(run, workspaceDir, "Jira");
  if (signIn !== "signed_in") {
    if (signIn === "skipped") run.connectTrackerLater = true;
    return signIn;
  }
  const runConnect = run.deps.runRelayConnect ?? connectRelayTarget;
  try {
    const code = await run.guard(
      runConnect("jira", {
        workingDir: workspaceDir,
        relayUrl,
        jiraOAuthOnly: true,
        ...(site ? { jiraSite: site } : {}),
        // Several sites come back as a question on this terminal.
        jiraPickSite: async (sites) => {
          sites.forEach((candidate, index) =>
            run.log(`   ${index + 1}. ${candidate.name} (${candidate.url})`),
          );
          const answer = (await run.prompt(`Connect which site? [1-${sites.length}] `)).trim();
          return sites[Number(answer) - 1];
        },
        workspaceFlag: workspaceFlagFor(workspaceConfigPath(workspaceDir)),
        getAccessToken: async () => {
          const user = await requireAuthenticatedUser(
            createDefaultSupabaseAuthConfig(workerAuthSessionPath(run.projectRoot, workspaceDir)),
            "devintern worker login",
          );
          return user.accessToken;
        },
      }),
    );
    return code === 0 ? "connected" : "failed";
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    run.log(`❌ Jira connect failed: ${(error as Error).message}`);
    return "failed";
  }
}

/** The wizard's Jira connection for this run. */
export function jiraWizardConnect(run: PromptRun): JiraWizardConnect {
  const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
  const relayUrl = resolveRelayUrl({
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
    ...process.env,
  });
  return {
    connection: () => storedConnection(workspaceDir),
    ...(run.deps.noRelay
      ? {}
      : { connect: (site?: string) => connectJira(run, workspaceDir, relayUrl, site) }),
    available: () => jiraOAuthAvailability(relayUrl, { noRelay: run.deps.noRelay }),
  };
}
