/**
 * "Connect with Linear" in the worker wizard: the same flow as
 * `devintern worker connect linear`, run inside the tracker step so the
 * ready-tasks query can already use the connection.
 */

import { requireAuthenticatedUser, createDefaultSupabaseAuthConfig } from "@devintern/auth";
import {
  LinearClient,
  linearOAuthCredentialPath,
  resolveLinearAuth,
} from "@devintern/task-trackers";
import type { LinearTeam } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import { connectRelayTarget, resolveRelayUrl } from "../relay/connect";
import { linearOAuthAvailability } from "../relay/linear-oauth-availability";
import { resolveLinearAuthForApi } from "../trackers/linear/auth";
import { parseEnvFile } from "../workspace/env";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import type {
  LinearWizardConnect,
  LinearWizardConnection,
  WizardConnectResult,
} from "./linear-credential-prompt";
import {
  copyProjectSessionToWorkspace,
  currentUser,
  signInOnce,
  workerAuthSessionPath,
} from "./worker-init-activation";
import type { SignInResult } from "./worker-init-activation";
import { askYesNo } from "./worker-init-policy";
import type { PromptRun } from "./worker-init-run";

/** The OAuth connection a run without a team uses, revoked ones included. */
function storedConnection(workspaceDir: string): LinearWizardConnection | null {
  const auth = resolveLinearAuth({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir });
  if (auth?.kind !== "oauth") return null;
  const { team } = auth.scope;
  const flags = `${team ? ` --team ${team}` : ""}${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  return {
    organization: auth.credential.organizationName,
    needsReauth: auth.credential.needsReauth === true,
    ...(team ? { team } : {}),
    credentialFile: linearOAuthCredentialPath(auth.scope),
    command: `devintern worker connect linear${flags}`,
  };
}

async function connectedTeams(workspaceDir: string): Promise<LinearTeam[]> {
  const auth = resolveLinearAuthForApi({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir });
  return auth ? new LinearClient(auth.clientAuth).getTeams() : [];
}

/**
 * The relay needs the DevIntern session; ask for it when there is none. A
 * sign-in already skipped in this run is not asked for again.
 */
export async function ensureSignedIn(
  run: PromptRun,
  workspaceDir: string,
  tracker = "Linear",
  options: { alreadyAsked?: boolean } = {},
): Promise<SignInResult> {
  try {
    copyProjectSessionToWorkspace(run.projectRoot, workspaceDir);
  } catch {
    // Signing in below works without the project's session.
  }
  const signedIn = await currentUser(run, workspaceDir);
  if (signedIn) {
    run.user = signedIn;
    return "signed_in";
  }
  if (run.signInSkipped) return "skipped";
  run.log(`   Connecting ${tracker} goes through the DevIntern relay, which needs your sign-in.`);
  // `alreadyAsked`: the caller's own question (a chosen "Sign in") was the consent.
  if (!options.alreadyAsked && !(await askYesNo(run, "Sign in with GitHub now? [Y/n]: ", true))) {
    run.signInDeclined = true;
    run.signInSkipped = true;
    return "skipped";
  }
  return signInOnce(run, workspaceDir);
}

/** `connect linear` against the default workspace, which may not have a config yet. */
async function connectLinear(
  run: PromptRun,
  workspaceDir: string,
  relayUrl: string,
): Promise<WizardConnectResult> {
  ensureWorkspaceCodeState(workspaceDir);
  const signIn = await ensureSignedIn(run, workspaceDir);
  if (signIn !== "signed_in") {
    if (signIn === "skipped") run.connectTrackerLater = true;
    return signIn;
  }
  const runConnect = run.deps.runRelayConnect ?? connectRelayTarget;
  try {
    const code = await run.guard(
      runConnect("linear", {
        workingDir: workspaceDir,
        relayUrl,
        linearOAuthOnly: true,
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
    run.log(`❌ Linear connect failed: ${(error as Error).message}`);
    return "failed";
  }
}

/** The wizard's Linear connection for this run. */
export function linearWizardConnect(run: PromptRun): LinearWizardConnect {
  const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
  const relayUrl = resolveRelayUrl({
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
    ...process.env,
  });
  return {
    connection: () => storedConnection(workspaceDir),
    ...(run.deps.noRelay ? {} : { connect: () => connectLinear(run, workspaceDir, relayUrl) }),
    available: () => linearOAuthAvailability(relayUrl, { noRelay: run.deps.noRelay }),
    teams: run.deps.linearTeams ?? (() => connectedTeams(workspaceDir)),
  };
}
