/**
 * The `try` step of `devintern worker init`: after "Try it on this repo first"
 * was chosen in the tracker picker, propose tasks, run the chosen one in the
 * foreground, then ask whether the worker should do the rest.
 *
 * The run is an ordinary interactive run (`devintern <task file> --create-pr`
 * with the terminal attached), so it needs no sign-in and counts under the
 * same licence rules as any interactive run. Signing in comes after, and only
 * for the unattended worker.
 */

import { existsSync, readFileSync, readdirSync, rmSync } from "fs";
import { join } from "path";

import { createPromptAttempts } from "@devintern/task-trackers";

import { trackFunnelStep } from "../observability/analytics";
import { isAutomatedEnvironment } from "../config/env-detector";
import { Utils } from "../utils";
import { detectCheckoutBranches } from "../workspace/checkout-branches";
import { parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceEnvPath } from "../workspace/paths";
import { SAMPLE_MARKDOWN_STEM } from "./worker-init-first-task";
import { foregroundRunBlocker, suggestTasks, writeTryTasks } from "./try-mode";
import type { TryDeps, TryRunResult, TryTask } from "./try-mode";
import { askYesNo } from "./worker-init-policy";
import type { FlagsRun, PromptRun } from "./worker-init-run";
import { originGitHubSlug } from "./worker-init-github-token";
import { shellQuote } from "../account/worker-pilot";

/** The command that resumes setup (keeps the answers saved so far). */
export const TRY_CONTINUE_COMMAND = "devintern worker init";

/** Said when try mode ends: a real tracker comes later. */
export const REAL_TRACKER_HINT =
  "Moving to a real tracker later: https://devintern.com/docs/code/markdown-tasks";

/** `devintern <task file> --create-pr`: run one try task yourself. */
export function tryRunCommand(task: TryTask): string {
  return `devintern ${shellQuote(task.path)} --create-pr`;
}

/** GitHub's browser page for opening a PR from a pushed branch. */
export function tryCompareUrl(slug: string, base: string, branch: string): string {
  return `https://github.com/${slug}/compare/${base}...${branch}?expand=1`;
}

/** After a try run that pushed its branch but had no GitHub client to open the PR with. */
function logMissingGithubClient(
  log: (message: string) => void,
  first: TryTask,
  compareUrl?: string,
): void {
  log("\n⚠️  The branch was pushed, but there is no GitHub token to open the pull request with.");
  if (compareUrl) {
    log("   Open the pull request in your browser:");
    log(`   ${compareUrl}`);
  }
  log(`   ${compareUrl ? "Or set" : "Set"} GITHUB_TOKEN and run again:`);
  log(`   ${tryRunCommand(first)}`);
}

/** Ask which suggestion runs first; Enter picks the first. */
async function askFirstTask(run: PromptRun, tasks: readonly TryTask[]): Promise<TryTask> {
  if (tasks.length === 1) return tasks[0]!;
  const reject = createPromptAttempts("try task choice");
  for (;;) {
    const answer = (
      await run.prompt(`\nRun which one first? [1-${tasks.length}, Enter = 1]: `)
    ).trim();
    if (answer === "") return tasks[0]!;
    const index = /^\d+$/.test(answer) ? Number(answer) : 0;
    if (index >= 1 && index <= tasks.length) return tasks[index - 1]!;
    run.log(`❌ Enter a number from 1 to ${tasks.length}, or press Enter.`);
    reject(`No valid choice; enter 1-${tasks.length}`);
  }
}

/** The workspace `.env` fills what the shell leaves unset (the agent choice, mostly). */
function applyWorkspaceEnv(): void {
  const path = workspaceEnvPath(resolveWorkspaceDir());
  if (!existsSync(path)) return;
  for (const [key, value] of Object.entries(parseEnvFile(path))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * The run leaves the checkout on the branch it created, which the workspace
 * step would otherwise offer as `default_branch`. Switch back to the branch the
 * checkout was on before when that is safe; otherwise record the run's branch
 * on the trial so the base-branch question skips it.
 */
async function leaveRunBranch(
  run: PromptRun,
  preRunBranch: string | undefined,
): Promise<{ runBranch?: string; defaultBranch?: string }> {
  const { branch, defaultBranch } = await detectCheckoutBranches(run.cwd);
  if (!branch || branch === preRunBranch || !run.trial) {
    return { runBranch: branch, defaultBranch };
  }
  if (preRunBranch) {
    const status = await Utils.executeGitCommand(["status", "--porcelain"], { cwd: run.cwd });
    const clean = status.success && status.output.trim() === "";
    if (
      clean &&
      (await Utils.executeGitCommand(["checkout", preRunBranch, "--"], { cwd: run.cwd })).success
    ) {
      // A run that stopped before creating its branch can leave the default branch checked out.
      const runBranch = branch === defaultBranch ? "" : `; the run's branch is ${branch}`;
      run.log(`   Back on ${preRunBranch}${runBranch}`);
      return { runBranch: branch, defaultBranch };
    }
  }
  run.trial.leftOn = { runBranch: branch, ...(preRunBranch ? { preRunBranch } : {}) };
  return { runBranch: branch, defaultBranch };
}

/** Compare URL for a pushed try branch, or undefined when there is no GitHub remote. */
async function tryBranchCompareUrl(
  cwd: string,
  branch: string,
  base: string | undefined,
): Promise<string | undefined> {
  const slug = await originGitHubSlug(cwd);
  return slug ? tryCompareUrl(slug, base ?? "main", branch) : undefined;
}

/** Run the chosen task in the foreground and report what it pushed/opened. */
async function runTryForeground(
  run: PromptRun,
  first: TryTask,
  runForeground: NonNullable<TryDeps["runForeground"]>,
): Promise<{ code: number; missingGithubClient: boolean; compareUrl?: string }> {
  const { branch: preRunBranch } = await detectCheckoutBranches(run.cwd);
  let result: TryRunResult;
  try {
    const raw = await runForeground({ cwd: run.cwd, taskPath: first.path });
    result = typeof raw === "number" ? { code: raw } : raw;
  } catch (error) {
    run.log(
      `⚠️  Could not start the run: ${error instanceof Error ? error.message : String(error)}`,
    );
    result = { code: 1 };
  }
  const { runBranch, defaultBranch } = await leaveRunBranch(run, preRunBranch);
  const missingGithubClient = result.outcome?.prFailureCode === "github_not_configured";
  const compareUrl =
    missingGithubClient && runBranch && runBranch !== preRunBranch
      ? await tryBranchCompareUrl(run.cwd, runBranch, defaultBranch ?? preRunBranch)
      : undefined;
  return { code: result.code, missingGithubClient, ...(compareUrl ? { compareUrl } : {}) };
}

/**
 * Propose, run one, ask about the rest. Does nothing unless the tracker step
 * recorded a try choice. Sets `run.finished` when the user keeps setup short.
 */
export async function tryStep(run: PromptRun): Promise<boolean> {
  const trial = run.trial;
  if (!trial || trial.tasks) return true;
  const deps = run.deps.tryMode ?? {};
  const { log } = run;
  applyWorkspaceEnv();
  // The folder the tracker settings actually saved (an existing value is kept).
  const tasksDir = process.env.MARKDOWN_TASKS_DIR || trial.tasksDir;
  process.env.MARKDOWN_TASKS_DIR = tasksDir;

  log("\n🧪 Try it on this repo first");
  log("   Looking for small tasks worth doing (read-only: nothing in your checkout changes)…");
  const found = await suggestTasks(run.cwd, deps);
  if (found.source === "fallback") {
    log(`   ℹ️  No suggestions from the scan (${found.reason}); using a small docs-only sample.`);
  }
  const tasks = writeTryTasks(tasksDir, found.suggestions);
  trial.tasks = tasks;
  log(`\n   ${tasks.length === 1 ? "A task" : `${tasks.length} tasks`} written to ${tasksDir}:`);
  tasks.forEach((task, index) => log(`   ${index + 1}. ${task.title}`));

  const first = await askFirstTask(run, tasks);
  const blocker = foregroundRunBlocker({
    automated: (deps.isAutomated ?? isAutomatedEnvironment)(),
    tty: (deps.isTty ?? (() => Boolean(process.stdin.isTTY && process.stdout.isTTY)))(),
  });
  if (blocker || !deps.runForeground) {
    log(`\n   Not running it here: ${blocker ?? "no runner is available"}.`);
    log(`   Run it yourself: ${tryRunCommand(first)}`);
  } else {
    log(
      `\n▶️  Running "${first.title}" now. This is a normal interactive run: no sign-in needed.\n`,
    );
    void trackFunnelStep("first_task_started", {
      result: "started",
      taskKind: "try",
      tryMode: true,
    });
    const runResult = await runTryForeground(run, first, deps.runForeground);
    if (runResult.code === 0) {
      log("\n✅ The run finished; its result (pull request or branch, summary, caveats) is above.");
    } else {
      log(`\n⚠️  The run ended with exit code ${runResult.code}; what it did is above.`);
      if (!runResult.missingGithubClient) {
        log("   If it could not push or open a pull request (for example, no GitHub token), the");
        log(
          "   branch stays in this checkout: push it yourself, or set GITHUB_TOKEN and run again:",
        );
        log(`   ${tryRunCommand(first)}`);
      }
    }
    if (runResult.missingGithubClient) {
      logMissingGithubClient(log, first, runResult.compareUrl);
    }
  }

  const others = tasks.length - 1;
  const question =
    others > 0
      ? `\nLet the worker do the other ${others} in the background? [Y/n]: `
      : "\nSet up the background worker so it keeps picking up tasks? [Y/n]: ";
  if (await askYesNo(run, question, true)) {
    log("   Setting up the worker (one sign-in for the 14-day Worker Pilot, then the service).");
    return true;
  }
  log("\n   Setup stops here; nothing else was changed. Continue any time with:");
  log(`   ${TRY_CONTINUE_COMMAND}`);
  log(`   ${REAL_TRACKER_HINT}`);
  run.finished = true;
  return true;
}

/** Task files an earlier try run left in `dir` (`try-<n>-*.md` and the docs-only sample). */
function existingTryTasks(dir: string): TryTask[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^try-\d+-.*\.md$/.test(name) || name === `${SAMPLE_MARKDOWN_STEM}.md`)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const heading = /^#\s+(.+)$/m.exec(readFileSync(path, "utf8"))?.[1]?.trim();
      return { key: name.replace(/\.md$/, ""), title: heading ?? name, path };
    });
}

/**
 * `--tracker try`: write the suggested tasks into the try folder, once. A
 * re-run keeps the tasks already there. Files this call wrote are recorded on
 * the run so a failed check can remove them. Never runs a task.
 */
export async function writeFlagsTryTasks(run: FlagsRun): Promise<void> {
  const trial = run.draft?.trial;
  if (!trial) return;
  const tasksDir = run.plan?.credentialEnv.MARKDOWN_TASKS_DIR || trial.tasksDir;
  const existing = existingTryTasks(tasksDir);
  if (existing.length > 0) {
    run.report.trial = { tasksDir, source: "existing", tasks: existing };
    run.log(`ℹ️  ${tasksDir} already has ${existing.length} try task(s); kept as they are.`);
    return;
  }
  const found = await suggestTasks(run.cwd, run.deps.tryMode ?? {});
  if (found.source === "fallback") {
    run.log(`ℹ️  No suggestions from the scan (${found.reason}); wrote the docs-only sample.`);
  }
  const tasks = writeTryTasks(tasksDir, found.suggestions);
  run.trialFiles = tasks.map((task) => task.path);
  run.report.trial = { tasksDir, source: found.source, tasks };
  for (const task of tasks) run.log(`📝 Wrote task ${task.key}: ${task.title}`);
}

/** Remove the task files a failed `--tracker try` run wrote. */
export function removeFlagsTryTasks(run: FlagsRun): void {
  for (const path of run.trialFiles ?? []) rmSync(path, { force: true });
  run.trialFiles = [];
  delete run.report.trial;
}

/** `--tracker try`: lead the next steps with running the first suggested task in this checkout. */
export function addRunFirstTask(run: FlagsRun, result: string): void {
  const first = run.report.trial?.tasks[0];
  if (!first || result === "failure") return;
  run.report.nextSteps.unshift({
    id: "run-first-task",
    message: `Run the first task now in a terminal (an interactive run, no sign-in needed): ${first.title}`,
    command: `cd ${shellQuote(run.cwd)} && devintern ${shellQuote(first.path)} --create-pr`,
  });
}
