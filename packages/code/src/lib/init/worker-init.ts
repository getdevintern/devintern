/**
 * Interactive `devintern worker init`: guided unattended-worker setup.
 *
 * Writes a workspace (first import is N=1) instead of `WORKER_TASK_QUERY` in
 * `.env`, dry-runs the ready-tasks query, checks any automation license,
 * offers Sentry auto-fixes, relay pairing plus the central DevIntern App
 * (@mention events), and can install and launch a native user service
 * (systemd on Linux, launchd on macOS) — or just write its definition and
 * print the manual steps. Polling is always on; direct webhooks run as a
 * separate advanced service.
 *
 * Prompt-loop mechanics come from `@devintern/task-trackers` (shared with
 * `devintern init`); everything effectful is injectable for tests.
 */

import { randomBytes } from "crypto";

import { findProjectRoot } from "@devintern/utils";

import {
  abandonReasonFor,
  isPromptAbort,
  isPromptAbortReported,
  markPromptAbortReported,
  promptAbortReason,
} from "../cli/prompt-abort";
import { resolveWizardPrompts } from "../cli/prompt-session";
import {
  trackSetupAbandoned,
  trackWorkerInitCompleted,
  trackWorkerInitStarted,
} from "../observability/analytics";
import { waitingTasksHint } from "../observability/readiness-json";
import { beginSetupFunnel, endSetupFunnel } from "../observability/setup-funnel";
import { workspaceConfigPath } from "../workspace/paths";
import { logWorkerNextSteps } from "./worker-init-closing";
import { offerFirstTask } from "./worker-init-first-task";
import { REAL_TRACKER_HINT } from "./worker-init-try";
import { onlyPersonSteps } from "./worker-init-readiness-blockers";
import { emptyOutcome } from "./worker-init-run";
import type { PromptRun, WorkerInitDeps, WorkerInitResult } from "./worker-init-run";
import { offerSuggestions } from "./worker-init-suggestions";
import { runWorkerInitSteps } from "./worker-init-steps";

export { renderLaunchdPlist, renderSystemdUnit } from "../worker/service";
export {
  checkWorkerEntitlement,
  copyProjectSessionToWorkspace,
  workerAuthSessionPath,
  workspaceGitHubRepos,
} from "./worker-init-activation";
export type { LogFn, PromptFn } from "./worker-init-policy";
export {
  RECOMMENDED_WORKER_POLICY,
  RECOMMENDED_WORKER_SETTINGS_SUMMARY,
  askYesNo,
  configureWorkerOperatingPolicy,
  describeCustomWorkerSettings,
} from "./worker-init-policy";
export type { WorkerInitDeps, WorkerInitResult } from "./worker-init-run";
export { WORKER_INIT_STEPS } from "./worker-init-steps";
export { defaultEnsureTracker } from "./worker-init-tracker";
export { describeQueryFailure } from "./worker-init-query-failure";

/**
 * Insert or update KEY=value lines in an env file's content. Existing keys
 * are updated in place (even when commented out); new keys are appended under
 * a worker section header.
 *
 * @param content - Current `.env` content
 * @param vars - Key/value pairs to write
 */
export function upsertEnvVars(content: string, vars: Record<string, string>): string {
  const lines = content.split("\n");
  const pending = new Map(Object.entries(vars));

  const updated = lines.map((line) => {
    const match = line.match(/^\s*#?\s*([A-Z0-9_]+)=/);
    const key = match?.[1];
    if (key && pending.has(key)) {
      const value = pending.get(key)!;
      pending.delete(key);
      return `${key}=${value}`;
    }
    return line;
  });

  if (pending.size > 0) {
    if (updated.at(-1)?.trim() !== "") {
      updated.push("");
    }
    updated.push("# Worker daemon (devintern worker) — written by 'devintern worker init'");
    for (const [key, value] of pending) {
      updated.push(`${key}=${value}`);
    }
    updated.push("");
  }

  return updated.join("\n");
}

/** Generate a webhook signing secret (hex, 32 bytes). */
export function generateWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Run the guided worker setup: {@link WORKER_INIT_STEPS} with prompts as the
 * input source, then the closing summary.
 *
 * @returns ok when setup completed and the workspace was written; ready when
 *   nothing found by the closing checks keeps the worker from running
 */
export async function runWorkerInit(deps: WorkerInitDeps = {}): Promise<WorkerInitResult> {
  const cwd = deps.cwd ?? process.cwd();
  const log = deps.log ?? console.log;
  const session = await resolveWizardPrompts(deps);
  const run: PromptRun = {
    input: "prompt",
    deps,
    cwd,
    projectRoot: findProjectRoot({ startDir: cwd }),
    log,
    prompt: session.prompt,
    promptSecret: session.promptSecret,
    guard: session.guard,
    trackerType: "",
    trackerName: "",
    workspaceDir: "",
    outcome: emptyOutcome(),
  };

  // Joins the `devintern init` funnel when it opened one; otherwise this run owns it.
  const ownsFunnel = beginSetupFunnel();
  try {
    log("👷 Setting up the unattended devintern worker.");
    trackWorkerInitStarted();
    if (!(await runWorkerInitSteps(run))) return { ok: false, ready: false };
    if (run.finished) {
      trackWorkerInitCompleted({
        tracker: run.trackerType,
        relayConnect: run.outcome.relayConnect,
        serviceInstall: run.outcome.service.serviceInstall,
        githubApp: run.outcome.githubApp,
      });
      return { ok: true, ready: true };
    }

    logWorkerNextSteps(run);
    if (run.trial) log(`\nℹ️  ${REAL_TRACKER_HINT}`);
    const { outcome } = run;
    if (
      deps.firstTask &&
      !run.trial &&
      outcome.service.serviceRunning &&
      outcome.blockers.length === 0 &&
      !waitingTasksHint(outcome.queryMatches)
    ) {
      await offerFirstTask({
        trackerType: run.trackerType,
        trackerName: run.trackerName,
        workspaceDir: run.workspaceDir,
        ...(run.repoName ? { repoName: run.repoName } : {}),
        log,
        prompt: run.prompt,
        env: process.env,
        deps: deps.firstTask,
      });
    }
    trackWorkerInitCompleted({
      tracker: run.trackerType,
      relayConnect: outcome.relayConnect,
      serviceInstall: outcome.service.serviceInstall,
      githubApp: outcome.githubApp,
    });
    // After the completion event: leaving the suggestions is not an abandoned setup.
    await offerSuggestions(run);
    return {
      ok: true,
      ready: outcome.blockers.length === 0,
      signInOnly: onlyPersonSteps(outcome.blockers),
    };
  } catch (error) {
    const abandoned = abandonReasonFor(error);
    if (ownsFunnel && abandoned) await trackSetupAbandoned(abandoned);
    if (isPromptAbort(error) && run.workspaceDir) {
      log(
        `\n⏸️  Setup paused. Your answers so far are saved in ${workspaceConfigPath(run.workspaceDir)}; ` +
          "run `devintern worker init` to continue (it offers them as defaults).",
      );
      markPromptAbortReported(error);
    }
    throw error;
  } finally {
    session.close();
    if (ownsFunnel) endSetupFunnel();
  }
}

/**
 * Closing report for an aborted `devintern worker init`. The wizard marks the
 * aborts it already explained with a "Setup paused" line, so only an abort
 * raised before the wizard could report it gets the generic "setup stopped"
 * line. Kept here, next to the wizard output, so both halves are testable
 * together.
 *
 * @param error - The abort that ended setup
 * @param log - Output sink (the CLI's `console.log`)
 * @returns Process exit code (always `1`)
 */
export function reportWorkerInitAbort(error: unknown, log: (message: string) => void): number {
  if (!isPromptAbortReported(error)) {
    log(`\n❌ ${promptAbortReason(error)}; setup stopped. Re-run \`devintern worker init\`.`);
  }
  return 1;
}
