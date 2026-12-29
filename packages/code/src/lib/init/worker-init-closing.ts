/**
 * What the `devintern worker init` wizard says at the end: the readiness
 * block, then the closing summary. While a person still has steps to do, the
 * passed checks and those steps' rows are folded, so each step is said once,
 * in the numbered list; failed and warning checks are always shown in full.
 */

import {
  WORKER_PILOT_OFFER,
  workspaceEnvPrefixFor,
  workspaceFlagFor,
} from "../account/worker-pilot";
import { GITHUB_APP_INSTALL_URL } from "../code-host/github/app-setup";
import { renderReadinessReport } from "../observability/readiness";
import type { ReadinessCheck } from "../observability/readiness";
import { waitingTasksHint } from "../observability/readiness-json";
import { publicReposOnlyMessage } from "../worker/repo-access";
import { SERVICE_RESTART_COMMAND, dashboardUrlFor } from "../worker/service-report";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { workspaceHasGitHubAccess } from "./worker-init-github-app";
import { sampleTaskAddCommand } from "./worker-init-first-task";
import { onlyPersonSteps } from "./worker-init-readiness-blockers";
import type { PromptRun } from "./worker-init-run";

/** The lines under the readiness header. */
export function wizardReadinessLines(checks: ReadinessCheck[], workspaceDir: string): string[] {
  if (!checks.some((check) => check.status === "action")) {
    return renderReadinessReport(checks).lines;
  }
  const passed = checks.filter((check) => check.status === "ok").length;
  const problems = checks.filter((check) => check.status === "warn" || check.status === "fail");
  const flag = workspaceFlagFor(workspaceConfigPath(workspaceDir));
  return [
    `${passed} of ${checks.length} checks passed. Details: \`devintern worker doctor${flag}\``,
    ...renderReadinessReport(problems).lines,
  ];
}

/** Closing guidance when the central GitHub App events were skipped. */
function logGitHubAppClosing(ctx: PromptRun): void {
  const { relayConnected, githubApp, blockers } = ctx.outcome;
  if (githubApp !== "skipped") return;
  if (relayConnected) {
    ctx.log("\n⚠️  Central GitHub App events are not enabled:");
    ctx.log("   @mentions on PRs this worker did not create will not fire.");
    if (ctx.githubAppPrivateCheckout) {
      ctx.log(`   ${publicReposOnlyMessage(ctx.githubAppPrivateCheckout)}`);
    } else if (ctx.githubAppMissing && ctx.githubAppMissing.length > 0) {
      ctx.log(`   The App installation did not grant: ${ctx.githubAppMissing.join(", ")}.`);
      ctx.log(
        "   Add them to the App installation, then run `devintern worker connect github` again.",
      );
    } else if (ctx.githubAppUrl && ctx.githubAppWait === "skipped") {
      ctx.log(
        `   Approve the App at ${ctx.githubAppUrl}, then run \`devintern worker connect github --status\`.`,
      );
    } else {
      ctx.log(
        `   Run \`devintern worker connect github\` to print the App install address and wait for it, ` +
          `or install ${GITHUB_APP_INSTALL_URL} on your repositories.`,
      );
    }
    return;
  }
  // The numbered steps already cover the sign-in and GitHub access, and
  // --no-relay explained its own App in the sign-in step.
  if (blockers.some((blocker) => blocker.action)) return;
  ctx.log("\nℹ️  Running without relay or a custom GitHub App:");
  if (workspaceHasGitHubAccess(ctx.workspaceDir)) {
    ctx.log("   GitHub access still handles task PRs and review polling on the worker's own PRs.");
  } else {
    ctx.log(
      "   No GitHub access is configured yet: branches push, but pull requests cannot be opened.",
    );
    ctx.log(
      `   Add it with \`devintern worker connect github\`, or set GITHUB_TOKEN in ${workspaceEnvPath(ctx.workspaceDir)}.`,
    );
  }
  ctx.log("   See the advanced GitHub integration guide if this installation must stay offline.");
}

/** The last numbered step once nothing but the person's steps is left. */
function startStep(ctx: PromptRun): string {
  const { service } = ctx.outcome;
  const env = workspaceEnvPrefixFor(ctx.workspaceDir);
  if (service.serviceRunning || service.serviceInstalled || service.serviceInstall === "existing") {
    return `Restart the worker: \`${env}${SERVICE_RESTART_COMMAND}\``;
  }
  if (service.serviceInstall === "unavailable" || service.serviceInstall === "skipped") {
    const flag = workspaceFlagFor(workspaceConfigPath(ctx.workspaceDir));
    return `Start the worker: \`devintern worker${flag}\` (inside tmux or screen to keep it running)`;
  }
  return `Start the worker as a background service: \`${env}devintern worker service install\``;
}

/** Nothing failed: each step for the person once, in the order they can run. */
function logPersonSteps(ctx: PromptRun): void {
  const { blockers } = ctx.outcome;
  const signIn = blockers.some((blocker) => blocker.signIn);
  ctx.log(
    signIn && blockers.length === 1
      ? `\n👉 Worker setup saved. One step left: sign in to begin your ${WORKER_PILOT_OFFER}.`
      : "\n👉 Worker setup saved. Left for you before the worker can start:",
  );
  [...blockers.map((blocker) => blocker.text), startStep(ctx)].forEach((text, index) =>
    ctx.log(`   ${index + 1}. ${text}`),
  );
  if (signIn) {
    ctx.log(
      `   Have a license? Set LICENSE_KEY in ${workspaceEnvPath(ctx.workspaceDir)} instead of signing in.`,
    );
  }
}

/** Something failed: what to fix, then how to check again. */
function logFailedSteps(ctx: PromptRun): void {
  const { blockers, service } = ctx.outcome;
  ctx.log("\n⚠️  Worker setup saved, but the worker is not ready yet. Next steps:");
  blockers.forEach((blocker, index) => ctx.log(`   ${index + 1}. ${blocker.text}`));
  ctx.log(
    `   ${blockers.length + 1}. Check again with \`devintern worker doctor\`, then ` +
      (service.serviceRunning || service.serviceInstalled
        ? `restart the service: ${SERVICE_RESTART_COMMAND}`
        : service.serviceInstall === "unavailable"
          ? "run the worker in a terminal with `devintern worker` (inside tmux or screen to keep it running)."
          : "install the background service with `devintern worker service install` (or run `devintern worker` in a terminal)."),
  );
}

function logReady(ctx: PromptRun): void {
  const { service, queryMatches } = ctx.outcome;
  const { serviceRunning } = service;
  ctx.log("\n🎉 Worker setup complete — the worker is ready.");
  ctx.log("\n📝 Next steps:");
  if (serviceRunning) {
    ctx.log("   1. The worker is already running as your user service.");
  } else {
    ctx.log("   1. Run `devintern worker`.");
  }
  ctx.log(
    `   2. Open ${dashboardUrlFor(ctx.workspaceDir) ?? "the dashboard"} to see worker status and runs.`,
  );
  ctx.log("   3. Tasks matching your query use managed clones — your checkout is left alone.");
  const waiting = waitingTasksHint(queryMatches, { running: serviceRunning });
  if (waiting) {
    ctx.log(`   4. ${waiting}`);
  } else if (!serviceRunning) {
    ctx.log(
      `   4. Once it runs, try a sample task: ${sampleTaskAddCommand(ctx.workspaceDir, ctx.repoName)}`,
    );
  }
}

/** Print the closing summary and the GitHub App / relay guidance. */
export function logWorkerNextSteps(ctx: PromptRun): void {
  const { blockers, service } = ctx.outcome;
  if (onlyPersonSteps(blockers)) {
    logPersonSteps(ctx);
  } else if (blockers.length > 0) {
    logFailedSteps(ctx);
  } else if (service.serviceInstalled === true && !service.serviceRunning) {
    ctx.log(
      "\n⚠️  Worker setup saved, but the service has not confirmed a running worker (see above).",
    );
    ctx.log("   Check it with `devintern worker service status`; after a fix:");
    ctx.log(`   ${SERVICE_RESTART_COMMAND}`);
  } else {
    logReady(ctx);
  }
  logGitHubAppClosing(ctx);
}
