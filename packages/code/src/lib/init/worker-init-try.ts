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

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import {
  createPromptAttempts,
  parseMarkdownFrontmatter,
  updateMarkdownFrontmatterField,
} from "@devintern/task-trackers";

import { trackFunnelStep } from "../observability/analytics";
import { isAutomatedEnvironment } from "../config/env-detector";
import { Utils } from "../utils";
import { detectCheckoutBranches } from "../workspace/checkout-branches";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import { parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceEnvPath } from "../workspace/paths";
import { SAMPLE_MARKDOWN_STEM } from "./worker-init-first-task";
import { showScanWait, suggestionLines } from "./try-display";
import {
  TRY_TASK_QUERY,
  foregroundRunBlocker,
  isTryTasksDir,
  suggestTasks,
  writeTryTasks,
} from "./try-mode";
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
    if (status.success && !clean) {
      run.log(
        `\n⚠️  The checkout is still on ${branch} (not ${preRunBranch}) because it has uncommitted files.`,
      );
      run.log("   They are left as they are. To go back once you have dealt with them:");
      run.log(`   git checkout ${shellQuote(preRunBranch)}`);
    }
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

/** What one foreground try run left behind. */
interface TryForegroundResult {
  code: number;
  outcome?: RunOutcomeHint;
  /** The branch the run created, when the checkout ended up on a new one. */
  newBranch?: string;
  /** Whether that branch is on `origin`, or the run has a pull request. */
  pushed: boolean;
  compareUrl?: string;
}

/** Run the chosen task in the foreground and look at what it pushed. */
async function runTryForeground(
  run: PromptRun,
  first: TryTask,
  runForeground: NonNullable<TryDeps["runForeground"]>,
): Promise<TryForegroundResult> {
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
  // A run that stopped before creating its branch can leave the default branch checked out.
  const newBranch =
    runBranch !== preRunBranch && runBranch !== defaultBranch ? runBranch : undefined;
  const pushed =
    Boolean(result.outcome?.prUrl) ||
    (newBranch !== undefined &&
      (await Utils.gitRefExists(`refs/remotes/origin/${newBranch}`, { cwd: run.cwd })));
  const compareUrl =
    result.outcome?.prFailureCode === "github_not_configured" && newBranch
      ? await tryBranchCompareUrl(run.cwd, newBranch, defaultBranch ?? preRunBranch)
      : undefined;
  return {
    code: result.code,
    ...(result.outcome ? { outcome: result.outcome } : {}),
    ...(newBranch ? { newBranch } : {}),
    pushed,
    ...(compareUrl ? { compareUrl } : {}),
  };
}

/** The recorded status says more than the exit code: a clean exit also covers escalated runs. */
function runCompleted(result: TryForegroundResult): boolean {
  return result.outcome ? result.outcome.status === "succeeded" : result.code === 0;
}

/** The closing message of the foreground run. */
async function logTryResult(
  run: PromptRun,
  first: TryTask,
  result: TryForegroundResult,
): Promise<void> {
  const { log } = run;
  const { outcome } = result;
  if (runCompleted(result)) {
    log(
      outcome?.prUrl
        ? `\n✅ The run finished. Pull request: ${outcome.prUrl}`
        : "\n✅ The run finished; its result (pull request or branch, summary, caveats) is above.",
    );
    return;
  }
  const missingGithubClient = outcome?.prFailureCode === "github_not_configured";
  // Pushed, only the pull request is missing: that text says all there is to say.
  if (missingGithubClient && outcome.status === "failed") {
    logMissingGithubClient(log, first, result.compareUrl);
    return;
  }
  if (outcome) {
    log(`\n⚠️  The run did not complete: ${outcome.reason ?? `recorded as ${outcome.status}`}`);
    if (outcome.prUrl) log(`   Pull request: ${outcome.prUrl}`);
  } else {
    log(`\n⚠️  The run ended with exit code ${result.code}; what it did is above.`);
  }
  if (missingGithubClient) {
    logMissingGithubClient(log, first, result.compareUrl);
    return;
  }
  // The reason `notePushFailure` records for a branch that never reached origin.
  if (outcome?.reason?.startsWith("publish: push failed") && result.newBranch) {
    const onGitHub = Boolean(await originGitHubSlug(run.cwd));
    log(`   The branch stays in this checkout. Push it yourself:`);
    log(`   git push -u origin ${shellQuote(result.newBranch)}`);
    log(`   Or ${onGitHub ? "set GITHUB_TOKEN" : "fix the git credentials"} and run again:`);
  } else {
    log("   Run the task again:");
  }
  log(`   ${tryRunCommand(first)}`);
}

/**
 * A re-run of a try-mode setup that stopped before the query step reuses the
 * saved Markdown folder without the picker, so nothing recorded the choice.
 * Record it again from that folder; its tasks are written already.
 */
function restoreTrial(run: PromptRun): void {
  if (run.trial || run.trackerType !== "markdown") return;
  const tasksDir = parseEnvFile(workspaceEnvPath(run.workspaceDir)).MARKDOWN_TASKS_DIR;
  if (!tasksDir || !isTryTasksDir(run.workspaceDir, tasksDir)) return;
  run.trial = { tasksDir, tasks: [] };
}

/**
 * Try mode picks the one sensible query without asking: DevIntern wrote the
 * tasks itself with `status: todo`. Skipped with `--customize`, and when the
 * dry run fails (a broken folder gets the interactive recovery prompt).
 */
export async function applyTryQuery(run: PromptRun): Promise<boolean> {
  restoreTrial(run);
  if (!run.trial || run.deps.customize) return false;
  let count: number | undefined;
  if (run.deps.dryRunQuery) {
    try {
      count = await run.deps.dryRunQuery(TRY_TASK_QUERY);
    } catch {
      return false;
    }
    void trackFunnelStep("query_checked", { result: "passed", tracker: run.trackerType });
  }
  run.log(
    `\n3️⃣  Tasks: the worker picks up the try tasks (${TRY_TASK_QUERY}); ` +
      "change [defaults].task_query in workspace.toml later.",
  );
  if (count !== undefined) run.log(`✅ Query works: ${count} task(s) match right now.`);
  return true;
}

function taskStatus(path: string): string | undefined {
  return parseMarkdownFrontmatter(readFileSync(path, "utf8")).frontmatter.status;
}

/**
 * A run that did not complete leaves its file In Progress so the worker does
 * not loop on it. A first try that pushed nothing gets its old status back
 * instead, so the worker or a second run picks it up.
 *
 * @returns Whether the task has that status (again).
 */
function restoreTaskStatus(path: string, previous: string): boolean {
  const current = taskStatus(path);
  if (current === previous) return true;
  if (current !== "In Progress") return false;
  const updated = updateMarkdownFrontmatterField(readFileSync(path, "utf8"), "status", previous);
  if (!updated) return false;
  writeFileSync(path, updated, "utf8");
  return true;
}

/** Scan for tasks, write them to `tasksDir`, and list each with why it matters. */
async function proposeTasks(run: PromptRun, deps: TryDeps, tasksDir: string): Promise<TryTask[]> {
  const { log } = run;
  log("\n🧪 Try it on this repo first");
  const terminal = deps.terminal?.();
  const endWait = showScanWait(log, terminal);
  const found = await suggestTasks(run.cwd, deps).finally(endWait);
  if (found.source === "fallback") {
    log(`   ℹ️  No suggestions from the scan (${found.reason}); using a small docs-only sample.`);
  }
  const tasks = writeTryTasks(tasksDir, found.suggestions);
  if (found.source === "agent") {
    log(`\n   Your agent found ${tasks.length === 1 ? "1 task" : `${tasks.length} tasks`}:`);
  }
  tasks.forEach((task, index) => {
    log(`\n${suggestionLines(task, index + 1, terminal?.columns).join("\n")}`);
  });
  return tasks;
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

  const tasks = await proposeTasks(run, deps, tasksDir);
  trial.tasks = tasks;

  const first = await askFirstTask(run, tasks);
  let firstIsReadyAgain = false;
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
    const previousStatus = taskStatus(first.path);
    const result = await runTryForeground(run, first, deps.runForeground);
    await logTryResult(run, first, result);
    if (!runCompleted(result) && !result.pushed && previousStatus) {
      firstIsReadyAgain = restoreTaskStatus(first.path, previousStatus);
      if (firstIsReadyAgain) log(`   "${first.title}" is marked ${previousStatus} again.`);
    }
  }

  const others = tasks.length - 1;
  let question = "\nSet up the background worker so it keeps picking up tasks? [Y/n]: ";
  if (firstIsReadyAgain && others > 0) {
    question = `\nLet the worker do the ${tasks.length} tasks in the background? [Y/n]: `;
  } else if (others > 0) {
    question = `\nLet the worker do the other ${others} in the background? [Y/n]: `;
  }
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
