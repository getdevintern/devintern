/**
 * "Connect with Linear" in the worker wizard: the same flow as
 * `devintern worker connect linear`, run inside the tracker step so the
 * ready-tasks query can already use the connection.
 */

import { requireAuthenticatedUser, createDefaultSupabaseAuthConfig } from "@devintern/auth";
import { LinearClient, resolveLinearAuth } from "@devintern/task-trackers";
import type { LinearTeam } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import { connectRelayTarget } from "../relay/connect";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
} from "../workspace/paths";
import type { LinearWizardConnect } from "./linear-credential-prompt";
import {
  copyProjectSessionToWorkspace,
  currentUser,
  signInOnce,
  workerAuthSessionPath,
} from "./worker-init-activation";
import { askYesNo } from "./worker-init-policy";
import type { PromptRun } from "./worker-init-run";

/** The stored OAuth connection's organization; one that needs re-authorization does not count. */
function connectedOrganization(workspaceDir: string): string | null {
  const auth = resolveLinearAuth({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir });
  if (auth?.kind !== "oauth" || auth.credential.needsReauth) return null;
  return auth.credential.organizationName;
}

async function connectedTeams(workspaceDir: string): Promise<LinearTeam[]> {
  const auth = resolveLinearAuth({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir });
  return auth ? new LinearClient(auth.clientAuth).getTeams() : [];
}

/** The relay needs the DevIntern session; ask for it when there is none. */
async function ensureSignedIn(run: PromptRun, workspaceDir: string): Promise<boolean> {
  try {
    copyProjectSessionToWorkspace(run.projectRoot, workspaceDir);
  } catch {
    // Signing in below works without the project's session.
  }
  const signedIn = await currentUser(run, workspaceDir);
  if (signedIn) {
    run.user = signedIn;
    return true;
  }
  run.log("   Connecting Linear goes through the DevIntern relay, which needs your sign-in.");
  if (!(await askYesNo(run, "Sign in with GitHub now? [Y/n]: ", true))) {
    run.signInDeclined = true;
    return false;
  }
  return (await signInOnce(run, workspaceDir)) !== null;
}

/** `connect linear` against the default workspace, which may not have a config yet. */
async function connectLinear(run: PromptRun, workspaceDir: string): Promise<boolean> {
  ensureWorkspaceCodeState(workspaceDir);
  if (!(await ensureSignedIn(run, workspaceDir))) return false;
  const runConnect = run.deps.runRelayConnect ?? connectRelayTarget;
  try {
    const code = await run.guard(
      runConnect("linear", {
        workingDir: workspaceDir,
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
    return code === 0;
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    run.log(`❌ Linear connect failed: ${(error as Error).message}`);
    return false;
  }
}

/** The wizard's Linear connection for this run. */
export function linearWizardConnect(run: PromptRun): LinearWizardConnect {
  const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
  return {
    connectedOrganization: () => connectedOrganization(workspaceDir),
    ...(run.deps.noRelay ? {} : { connect: () => connectLinear(run, workspaceDir) }),
    teams: run.deps.linearTeams ?? (() => connectedTeams(workspaceDir)),
  };
}
