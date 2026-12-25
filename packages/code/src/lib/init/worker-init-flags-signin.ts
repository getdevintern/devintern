/**
 * Flags-mode `--sign-in`: start the pending DevIntern sign-in when the run
 * needs the session. A check's `_authorize` next step (such as
 * `github_authorize`) needs it even with a paid LICENSE_KEY.
 */

import { startPendingLogin } from "@devintern/auth";
import type { ResolvedLogin, StartedPendingLogin } from "@devintern/auth";

import { pendingSignInSummary } from "../account/cli";
import { signInCommand, workerLoginCommandFor } from "../account/worker-pilot";
import { needsDevInternSession } from "../observability/person-step";
import { workspaceCodeStateDir, workspaceConfigPath } from "../workspace/paths";
import { workspaceSignedIn } from "./worker-init-activation";
import { errorMessage } from "./worker-init-fs";
import type { FlagsRun } from "./worker-init-run";

/** Whether a check's next step is an `_authorize` step that needs a DevIntern session. */
function needsDevInternSessionForAuthorize(run: FlagsRun): boolean {
  return [...(run.checkSteps?.values() ?? [])].some((step) => needsDevInternSession(step.id));
}

/**
 * Start a `--sign-in` when the run needs the DevIntern session: the
 * entitlement check is the `action` row that asks for it, or a check's next
 * step is an `_authorize` step.
 */
export async function flagsSignInStep(run: FlagsRun): Promise<void> {
  if (!run.args.signIn) return;
  // An error becomes the readiness step's failed entitlement row.
  const entitlement = await run.entitlement?.catch(() => undefined);
  const authorize = needsDevInternSessionForAuthorize(run);
  if (!authorize && (entitlement?.valid === true || entitlement?.signInRequired !== true)) {
    run.log(
      entitlement?.valid === true
        ? "ℹ️  --sign-in: not needed, this workspace already has an entitlement."
        : "ℹ️  --sign-in: not started; signing in would not fix the entitlement check above.",
    );
    return;
  }
  // A paid LICENSE_KEY satisfies the entitlement, but an `_authorize` step
  // still needs the DevIntern session. An existing session needs no login.
  if (
    authorize &&
    entitlement?.valid === true &&
    (await (run.deps.signedIn ?? workspaceSignedIn)(run.workspaceDir))
  ) {
    run.log("ℹ️  --sign-in: not needed, this workspace is already signed in.");
    return;
  }
  const loginCommand = workerLoginCommandFor(workspaceConfigPath(run.workspaceDir), run.deps.home);
  try {
    const started = await (run.deps.startSignIn ?? defaultStartSignIn)(
      run.workspaceDir,
      run.args.signIn,
    );
    // The completing `worker login` pairs the relay unless told otherwise.
    const signIn = pendingSignInSummary(started, loginCommand, { noRelay: run.args.noRelay });
    run.report.signIn = signIn;
  } catch (error) {
    run.signInCheck = {
      name: "sign-in",
      label: "Sign-in",
      status: "fail",
      message: `Could not start the sign-in: ${errorMessage(error)}`,
      hint: `Retry with \`${signInCommand(loginCommand)} --no-wait --json\``,
    };
  }
}

/** Start a `--no-wait` sign-in for the workspace session. */
async function defaultStartSignIn(
  workspaceDir: string,
  resolved: ResolvedLogin,
): Promise<StartedPendingLogin> {
  const { loadSupabaseConfig } = await import("../cli/bootstrap");
  return startPendingLogin(loadSupabaseConfig(workspaceCodeStateDir(workspaceDir)), resolved);
}
