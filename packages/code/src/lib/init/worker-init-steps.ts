/**
 * The one step engine behind `devintern worker init`. Both input sources run
 * the same ordered {@link WORKER_INIT_STEPS}: the interactive wizard
 * (`prompt`, `runWorkerInit`) and `--non-interactive` (`flags`,
 * `runNonInteractiveWorkerInit`). Each step is defined once; where the two
 * differ is how it gets its input (a prompt, or flags and the environment)
 * and where its outcome goes (wizard text, or the JSON report).
 *
 * Writes differ on purpose. The wizard saves each answer as it is given, so a
 * stopped wizard keeps them as the next run's defaults. Flags mode validates
 * every input first, then the save step writes workspace.toml and `.env`
 * atomically under the workspace lock, and a failed input check restores them.
 */

import { join } from "path";

import { condenseMessage, createPromptAttempts, defaultProbe } from "@devintern/task-trackers";

import { shellQuote, workspaceEnvPrefixFor } from "../account/worker-pilot";

import { trackFunnelStep, trackWorkerInitFailed } from "../observability/analytics";
import { hasReachedFunnelStep } from "../observability/setup-funnel";
import { asStartupChecks } from "../observability/readiness";
import type { ReadinessCheck } from "../observability/readiness";
import { toReportCheck, queryMatchCount } from "../observability/readiness-json";
import { collectWorkerDoctorChecks } from "../observability/worker-readiness";
import type { WorkerDoctorDeps } from "../observability/worker-readiness";
import {
  DEVINTERN_LABEL,
  TRACKER_CAPABILITIES,
  defaultQueryZeroMatchHint,
  defaultTaskQuery,
  isDefaultTaskQuery,
  supportsLabelCreation,
  supportsPolling,
  trackersSupportingPolling,
} from "../trackers/capabilities";
import { loadWorkspaceConfig } from "../workspace/config";
import {
  ensureWorkspaceAndAddRepo,
  writeWorkerOperatingPolicy,
  writeWorkspaceDefaults,
} from "../workspace/init";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import {
  copyProjectSessionToWorkspace,
  currentUser,
  licenseStep,
  relayStep,
  serviceStep,
  workerSignInCommand,
} from "./worker-init-activation";
import { githubAppStep } from "./worker-init-github-app";
import { wizardReadinessLines } from "./worker-init-closing";
import { flagsSignInStep } from "./worker-init-flags-signin";
import { readGitHubCliToken } from "./github-cli-token";
import { pickReadyAgent } from "./worker-init-agent";
import { flagsCredentialCheck, usesStoredAuth } from "./worker-init-credential-probe";
import { recordRepoDefaultBranch } from "./worker-init-branch";
import { errorMessage } from "./worker-init-fs";
import { jiraWizardConnect } from "./worker-init-jira";
import { linearWizardConnect } from "./worker-init-linear";
import { githubWizardConnect } from "./worker-init-github-signin";
import { githubTokenStep } from "./worker-init-github-token";
import { missingGitHubCredentialCheck } from "./worker-init-noninteractive-github";
import { readinessBlockers, withSessionSignIn } from "./worker-init-readiness-blockers";
import { hostStep, withoutRepeatedHostFailures } from "./worker-init-host";
import { defaultDevinternLabelOps, labelEnv, labelPlan } from "./worker-init-label";
import { ensurePlannedTasksDir, missingTasksDirFromError } from "./markdown-tasks-dir";
import { describeQueryFailure, githubCredentialRow } from "./worker-init-query-failure";
import {
  createQueryCorrectionAttempts,
  queryLabelsCheck,
  reviewQueryLabels,
} from "./worker-init-query-labels";
import {
  applyPlan,
  planChangesNothing,
  renderPlannedConfig,
} from "./worker-init-noninteractive-apply";
import { planQuery, planWorkspace } from "./worker-init-noninteractive-plan";
import type { PlanFailure } from "./worker-init-noninteractive-plan";
import type { InitCheck, NonInteractiveInitArgs } from "./worker-init-noninteractive-types";
import {
  RECOMMENDED_WORKER_POLICY,
  RECOMMENDED_WORKER_SETTINGS_SUMMARY,
  askYesNo,
  configureWorkerOperatingPolicy,
  describeCustomWorkerSettings,
} from "./worker-init-policy";
import { DEFAULT_PROBE_TIMEOUT_MS, secretValues, withTimeout } from "./worker-init-run";
import type { FlagsRun, PromptRun, ReadinessBlocker, SetupRun } from "./worker-init-run";
import { runWizardSentrySetup } from "./worker-init-sentry";
import { tryRepoName, tryTasksDir, TRY_TASK_QUERY } from "./try-mode";
import { planTracker } from "./worker-init-noninteractive-tracker";
import { applyTryQuery, tryStep, writeFlagsTryTasks } from "./worker-init-try";
import {
  askBackToTracker,
  defaultEnsureTracker,
  noteTrackerRepo,
  reconfigureTracker,
  trackerDisplayName,
} from "./worker-init-tracker";

/** The wizard that asks each worker setting one by one. */
const CUSTOMIZE_COMMAND = "devintern worker init --customize";

/**
 * What a step returns: true to continue, false to stop setup (the step has
 * said why), or `{ back }` to run again from an earlier step (wizard only).
 */
export type StepResult = boolean | { back: string };

/** One setup step. */
export interface WorkerInitStep {
  id: string;
  run: (run: SetupRun) => Promise<StepResult>;
}

/** Every `worker init` step, in order, for both input sources. */
export const WORKER_INIT_STEPS: readonly WorkerInitStep[] = [
  { id: "host", run: hostStep },
  { id: "tracker", run: trackerStep },
  { id: "try", run: tryStepFor },
  { id: "workspace", run: workspaceStep },
  { id: "github-token", run: githubTokenStep },
  { id: "query", run: queryStep },
  { id: "settings", run: settingsStep },
  { id: "save", run: saveStep },
  { id: "license", run: licenseStep },
  { id: "relay", run: relayStep },
  { id: "github-app", run: githubAppStep },
  { id: "readiness", run: readinessStep },
  { id: "service", run: serviceStep },
];

/**
 * Run {@link WORKER_INIT_STEPS} in order; false when a step stopped setup.
 * A step that goes back re-runs every step from the one it names, which
 * learns it is being revisited from `run.revisit`.
 */
export async function runWorkerInitSteps(
  run: SetupRun,
  steps: readonly WorkerInitStep[] = WORKER_INIT_STEPS,
): Promise<boolean> {
  for (let index = 0; index < steps.length;) {
    const result = await steps[index]!.run(run);
    if (result === false) return false;
    if (run.input === "prompt" && run.finished) return true;
    if (result === true) {
      index++;
      continue;
    }
    const target = steps.findIndex((step) => step.id === result.back);
    if (target < 0 || target >= index || run.input !== "prompt") {
      throw new Error(`worker init step "${steps[index]!.id}" cannot go back to "${result.back}"`);
    }
    run.revisit = result.back;
    index = target;
  }
  return true;
}

/** The picker's try option: its tasks folder, and the run state recorded when it is chosen. */
function tryModeOffer(run: PromptRun): { folder: string; onChosen: () => void } {
  const folder = tryTasksDir(resolveWorkspaceDir(), tryRepoName(run.projectRoot));
  return {
    folder,
    onChosen: () => {
      run.trial = { tasksDir: folder };
    },
  };
}

/** "Try it on this repo first": wizard only; flags mode writes its tasks after the checks. */
async function tryStepFor(run: SetupRun): Promise<boolean> {
  return run.input === "prompt" ? tryStep(run) : true;
}

/** Stop a flags run with a validation failure; a wrong-language query gets its fix. */
function failFlags(run: FlagsRun, failure: PlanFailure): false {
  const rerun = initRerunCommand(run.args, rerunContext(run, run.draft?.envFilePath));
  const nextSteps = failure.missing?.includes("MARKDOWN_TASKS_DIR")
    ? [
        {
          id: "retry",
          message:
            "Set MARKDOWN_TASKS_DIR to the folder for the Markdown task files (it is created if " +
            "missing), or run this inside a checkout with --repo-from-cwd to default it to ./tasks",
          command: `MARKDOWN_TASKS_DIR=$PWD/tasks ${rerun}`,
        },
      ]
    : failure.code === "invalid_query"
      ? [
          {
            id: "fix-query",
            message: "Re-run setup with a query in the tracker's own search syntax",
            command: initRerunCommand(run.args, rerunContext(run, run.draft?.envFilePath), {
              taskQuery: "<query>",
            }),
          },
        ]
      : [];
  Object.assign(run.report, {
    tracker: failure.tracker ?? null,
    taskQuery: run.args.taskQuery?.trim() || null,
    error: failure.error,
    code: failure.code,
    ...(failure.missing ? { missing: failure.missing } : {}),
    nextSteps,
  });
  return false;
}

/**
 * This command again, runnable as written: absolute `--env-file`, `cd` into
 * the checkout for `--repo-from-cwd`, `DEVINTERN_WORKSPACE_DIR` for a
 * non-default workspace, and `--yes --json`.
 */
export function initRerunCommand(
  args: NonInteractiveInitArgs,
  ctx: { cwd: string; workspaceDir: string; envFilePath?: string; home?: string },
  overrides: { taskQuery?: string; envFile?: string } = {},
): string {
  const parts = [
    `${workspaceEnvPrefixFor(ctx.workspaceDir, ctx.home)}devintern worker init --non-interactive`,
  ];
  if (args.tracker) parts.push(`--tracker ${shellQuote(args.tracker)}`);
  const taskQuery = overrides.taskQuery ?? args.taskQuery;
  if (taskQuery) {
    parts.push(`--task-query ${shellQuote(taskQuery)}`);
  }
  if (args.repoFromCwd) parts.push("--repo-from-cwd");
  if (args.createLabel) parts.push("--create-label");
  const envFile = overrides.envFile ?? ctx.envFilePath;
  if (envFile) parts.push(`--env-file ${envFile.startsWith("<") ? envFile : shellQuote(envFile)}`);
  if (args.signIn) {
    parts.push(
      `--sign-in ${shellQuote(args.signIn.method === "email" ? (args.signIn.email ?? "email") : args.signIn.method)}`,
    );
  }
  if (args.start) parts.push("--start");
  if (args.noRelay) parts.push("--no-relay");
  parts.push("--yes --json");
  const command = parts.join(" ");
  return args.repoFromCwd ? `cd ${shellQuote(ctx.cwd)} && ${command}` : command;
}

/** Context for {@link initRerunCommand}: this command again, runnable as written. */
function rerunContext(run: FlagsRun, envFilePath?: string) {
  return { cwd: run.cwd, workspaceDir: run.workspaceDir, envFilePath, home: run.deps.home };
}

/**
 * Tracker and its credentials. The wizard reuses the tracker config from
 * `devintern init` (or runs that subset); flags mode checks `--tracker` and
 * reads `--env-file`.
 */
async function trackerStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") {
    const planned = planTracker(run.args, run.cwd, {
      workspaceDir: run.workspaceDir,
      processEnv: run.processEnv,
    });
    if (!planned.ok) return failFlags(run, planned);
    run.draft = planned.draft;
    // Try mode picks up its own files: nothing for the user to write.
    if (planned.draft.trial) run.args.taskQuery ||= TRY_TASK_QUERY;
    return true;
  }
  if (run.revisit === "tracker") {
    run.revisit = undefined;
    run.log("\n1️⃣  Tracker configuration (again)");
    if (!(await reconfigureTracker(run))) {
      run.log("❌ Tracker setup did not finish. Re-run `devintern worker init`.");
      trackWorkerInitFailed("tracker_setup_incomplete");
      return false;
    }
    await noteTrackerRepo(run);
    return true;
  }
  run.log("\n1️⃣  Tracker configuration");
  const trackerType = run.deps.ensureTracker
    ? await run.deps.ensureTracker({
        cwd: run.cwd,
        prompt: run.prompt,
        promptSecret: run.promptSecret,
        log: run.log,
      })
    : await defaultEnsureTracker(run.cwd, run.prompt, run.promptSecret, run.log, {
        ...(run.deps.githubCliToken ? { githubCliToken: run.deps.githubCliToken } : {}),
        ...(run.deps.tryMode ? { tryMode: tryModeOffer(run) } : {}),
        linear: linearWizardConnect(run),
        jira: jiraWizardConnect(run),
        ...(run.deps.githubSignIn ? { github: githubWizardConnect(run) } : {}),
        customize: run.deps.customize,
      });
  if (!trackerType) {
    run.log("❌ Tracker setup did not finish. Re-run `devintern worker init`.");
    trackWorkerInitFailed("tracker_setup_incomplete");
    return false;
  }
  if (!supportsPolling(trackerType)) {
    run.log(`❌ Tracker '${trackerType}' does not support worker polling.`);
    run.log(`   Pollable trackers: ${trackersSupportingPolling().join(", ")}`);
    trackWorkerInitFailed("tracker_not_pollable");
    return false;
  }
  // The picker reports its own choice; a tracker taken from saved config skips it.
  if (!hasReachedFunnelStep("tracker_chosen")) {
    void trackFunnelStep("tracker_chosen", {
      result: "passed",
      tracker: trackerType,
      tryMode: Boolean(run.trial),
      reusedConfig: true,
    });
  }
  run.trackerType = trackerType;
  run.trackerName = trackerDisplayName(trackerType);
  run.queryExample = TRACKER_CAPABILITIES[trackerType]?.queryExample;
  run.log(`   Using ${run.trackerName}.`);
  await noteTrackerRepo(run);
  return true;
}

/**
 * Workspace and this repository. The wizard writes the workspace (importing
 * this repo) and guards the one-tracker invariant; flags mode reads the
 * existing workspace.toml and resolves `--repo-from-cwd`.
 */
async function workspaceStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") {
    const failure = await planWorkspace(run.args, run.draft!, run);
    return failure ? failFlags(run, failure) : true;
  }
  run.log("\n2️⃣  Workspace (one daemon; this repo first)");
  const bootstrap =
    run.deps.bootstrapWorkspace ??
    (async (opts) => {
      const result = await ensureWorkspaceAndAddRepo(opts.cwd, opts.log);
      if (!result.ok) {
        return { error: result.error };
      }
      return {
        workspaceDir: result.workspaceDir,
        created: result.created,
        repoName: result.repoName,
      };
    });
  const workspace = await bootstrap({ cwd: run.cwd, log: run.log });
  if ("error" in workspace) {
    run.log(`❌ ${workspace.error}`);
    trackWorkerInitFailed("workspace_error");
    return false;
  }
  const { trackerType } = run;
  if (workspace.created === false) {
    const existing = loadWorkspaceConfig(workspaceConfigPath(workspace.workspaceDir));
    if (existing.defaults.tracker !== trackerType) {
      // A workspace an interrupted `worker init` left behind (no query, no
      // teams) polls no tracker yet, so switching it changes nothing that runs.
      if (existing.defaults.taskQuery || existing.teams.length > 0) {
        run.log(
          `❌ This workspace uses ${existing.defaults.tracker}, but this repo is configured for ${trackerType}.`,
        );
        run.log("   One worker workspace has one active tracker; keep its defaults unchanged.");
        trackWorkerInitFailed("workspace_tracker_mismatch");
        return false;
      }
      // An earlier `worker init` stopped before the query step: nothing
      // polls the old tracker yet, so finish that setup instead of refusing.
      run.log(
        `ℹ️  Finishing an earlier setup that stopped before the query step: tracker ${existing.defaults.tracker} → ${trackerType}.`,
      );
    }
  }
  // Record the tracker now, not with the query: setup stopped at the query
  // prompt must not leave the template's default tracker behind.
  writeWorkspaceDefaults(workspace.workspaceDir, { tracker: trackerType });
  run.workspaceDir = workspace.workspaceDir;
  run.repoName = workspace.repoName;

  if (workspace.repoName) {
    await recordRepoDefaultBranch(run, workspace.workspaceDir, workspace.repoName);
  }

  ensureWorkspaceCodeState(run.workspaceDir);
  try {
    if (copyProjectSessionToWorkspace(run.projectRoot, run.workspaceDir)) {
      run.log("🔑 Reused this project's sign-in for the worker workspace.");
    }
  } catch (error) {
    run.log(`⚠️  Could not copy the project sign-in: ${(error as Error).message}`);
    run.log("   Run `devintern worker login` to sign in for the workspace.");
  }
  return true;
}

/**
 * Ready-tasks query. The wizard prompts (a re-run offers the saved query as
 * the Enter default), validates it with a live dry run, and writes it; flags
 * mode takes `--task-query` and completes the plan with the credentials.
 */
async function queryStep(run: SetupRun): Promise<StepResult> {
  if (run.input === "flags") {
    // Read `gh` with the run's environment (tests pin PATH here); an injected
    // reader keeps a test hermetic when the developer host is signed in.
    const processEnv = run.deps.processEnv ?? process.env;
    const githubCliToken =
      run.deps.githubCliToken ?? (() => readGitHubCliToken({ env: processEnv }));
    const planned = await planQuery(run.args, run.draft!, run, {
      probe: run.deps.probe ?? defaultProbe,
      githubCliToken,
      ...(run.deps.probeTimeoutMs ? { probeTimeoutMs: run.deps.probeTimeoutMs } : {}),
      ...(run.deps.githubOAuthSupport ? { githubOAuthSupport: run.deps.githubOAuthSupport } : {}),
    });
    if (!planned.ok) return failFlags(run, planned);
    run.plan = planned.plan;
    // A warning, not a note: notes are left out of the `--json` report.
    if (planned.plan.replacedQueryWarning) {
      run.report.warnings.push(planned.plan.replacedQueryWarning);
    }
    if (planned.plan.githubSignInPreferred) {
      run.report.warnings.push(
        "Found a GitHub CLI (`gh`) token and did not save it, because Sign in with GitHub comes " +
          "first. To use a token instead, set GITHUB_TOKEN or re-run with --no-relay.",
      );
    }
    if (planned.plan.githubTokenProbeFailed) {
      const reason = planned.plan.githubTokenAuthRejected
        ? "was rejected"
        : "could not be verified";
      const detail = planned.plan.githubTokenFailure ? ` (${planned.plan.githubTokenFailure})` : "";
      run.report.warnings.push(
        `The GitHub CLI token ${reason}${detail}, so it was not saved; use a token with ` +
          "repository access or pass one with --env-file.",
      );
    }
    return true;
  }
  const { workspaceDir } = run;
  const currentQuery = loadWorkspaceConfig(workspaceConfigPath(workspaceDir)).defaults.taskQuery;
  if (!currentQuery && (await applyTryQuery(run))) {
    writeWorkspaceDefaults(workspaceDir, { tracker: run.trackerType, taskQuery: TRY_TASK_QUERY });
    run.log(`💾 Wrote [defaults].task_query to ${join(workspaceDir, "workspace.toml")}`);
    return true;
  }
  const { query, back } = await promptReadyQuery(run, currentQuery);
  // Saved before going back too: the revisited query prompt offers it as the default.
  writeWorkspaceDefaults(workspaceDir, { tracker: run.trackerType, taskQuery: query });
  run.log(`💾 Wrote [defaults].task_query to ${join(workspaceDir, "workspace.toml")}`);
  return back ? { back: "tracker" } : true;
}

/**
 * What to do after the ready-tasks dry run failed: go `back` to the tracker
 * step (credentials or repository access), `keep` the query (a missing
 * markdown folder, or the user declined to edit), or `edit` it.
 */
async function handleDryRunFailure(
  run: PromptRun,
  message: string,
): Promise<"back" | "keep" | "edit"> {
  const missingDir = missingTasksDirFromError(message);
  if (missingDir) {
    // The folder is missing, not the query: editing the query cannot help.
    run.log(`❌ The markdown tasks folder ${missingDir} does not exist.`);
    run.log(
      `   Keeping the query. Create the folder (mkdir -p ${missingDir}) or set MARKDOWN_TASKS_DIR ` +
        "to an existing one, then check with `devintern worker doctor`.",
    );
    return "keep";
  }
  const failure = describeQueryFailure(message, process.env.GITHUB_REPO);
  if (failure.access) {
    // Not the query's fault: editing it cannot help, the tracker settings can.
    run.log(`❌ ${failure.text}`);
    if (await askBackToTracker(run)) return "back";
    const envPath = workspaceEnvPath(run.workspaceDir || resolveWorkspaceDir());
    const fix =
      run.trackerType === "linear"
        ? "Fix the Linear connection"
        : run.trackerType === "jira"
          ? `Fix the Jira connection or the credentials in ${envPath}`
          : `Fix the token or GITHUB_REPO in ${envPath}`;
    run.log(`   Keeping the query. ${fix}, then check with \`devintern worker doctor\`.`);
    return "keep";
  }
  run.log(`❌ Query failed against ${run.trackerName}: ${failure.text}`);
  if (!(await askYesNo(run, "Edit the query and try again? [Y/n]: ", true))) {
    run.log("   Keeping the query as entered; fix it later in workspace.toml.");
    return "keep";
  }
  return "edit";
}

/** What the ready-tasks prompt says about its Enter default. */
function logReadyQueryIntro(
  run: PromptRun,
  query: {
    currentQuery: string | undefined;
    fallback: string | undefined;
    exampleDefault?: string;
  },
): void {
  const { currentQuery, fallback, exampleDefault } = query;
  if (currentQuery) {
    run.log("   The query uses the same language as 'devintern --query' for your tracker.");
    run.log("   Press Enter to keep the current query.");
  } else if (exampleDefault) {
    run.log(
      `   Press Enter to use ${exampleDefault}, or type your own query (the same language as 'devintern --query').`,
    );
  } else if (fallback) {
    run.log(
      `   Press Enter to pick up open tickets labeled ${DEVINTERN_LABEL}, or type your own query`,
    );
    run.log("   (the same language as 'devintern --query' for your tracker).");
  } else {
    run.log("   The query uses the same language as 'devintern --query' for your tracker.");
    if (run.queryExample) run.log(`   Example: ${run.queryExample}`);
  }
}

/**
 * Prompt for the ready-tasks query until one is entered (and, with a dry run,
 * works). `back` when the dry run failed on credentials or repository access
 * and the user chose to fix them in the tracker step.
 */
async function promptReadyQuery(
  run: PromptRun,
  currentQuery: string | undefined,
): Promise<{ query: string; back?: boolean }> {
  run.log("\n3️⃣  Which tasks should the worker pick up?");
  // A re-run keeps the saved query as the Enter default; a new workspace uses the default.
  const exampleDefault = TRACKER_CAPABILITIES[run.trackerType]?.enterQuery;
  const fallback = currentQuery || defaultTaskQuery(run.trackerType) || exampleDefault;
  logReadyQueryIntro(run, { currentQuery, fallback, exampleDefault });

  let query = "";
  // Empty answers are input errors; chosen fixes get a larger, separate budget.
  const rejectQuery = createPromptAttempts("ready-tasks query");
  const correctQuery = createQueryCorrectionAttempts();
  for (;;) {
    query =
      (
        await run.prompt(fallback ? `Ready-tasks query [${fallback}]: ` : "Ready-tasks query: ")
      ).trim() ||
      fallback ||
      "";
    if (!query) {
      run.log("❌ A query is required — it defines what 'ready for the agent' means.");
      rejectQuery();
      continue;
    }
    if (run.connectTrackerLater) {
      // Nothing can run the query or look up its labels before the connection.
      void trackFunnelStep("query_checked", { result: "skipped", tracker: run.trackerType });
      run.log(
        `   Not checked yet: \`devintern worker doctor\` checks the query once ${run.trackerName} is connected.`,
      );
      break;
    }
    // Offer the devintern label only once the query works; the default query's is handled.
    const handled = isDefaultTaskQuery(run.trackerType, query) ? [DEVINTERN_LABEL] : [];
    if (run.deps.dryRunQuery) {
      // Only the dry run may fail as a query error; the label prompts and
      // `correctQuery()` below surface their own bounded-attempt errors.
      let count: number;
      try {
        count = await run.deps.dryRunQuery(query);
        void trackFunnelStep("query_checked", { result: "passed", tracker: run.trackerType });
      } catch (error) {
        void trackFunnelStep("query_checked", { result: "failed", tracker: run.trackerType });
        const next = await handleDryRunFailure(run, (error as Error).message);
        if (next === "back") return { query, back: true };
        if (next === "keep") break;
        correctQuery();
        continue;
      }
      run.log(`✅ Query works: ${count} task(s) match right now.`);
      if (count === 0) {
        const labelHint = defaultQueryZeroMatchHint(run.trackerType, query);
        run.log(
          labelHint
            ? `   ${labelHint}.`
            : "   (0 matches is fine if nothing is ready yet — the worker will poll.)",
        );
      }
    }
    await offerDevinternLabel(run, query);
    if ((await reviewQueryLabels(run, query, labelEnv(run, process.env), handled)) === "fix") {
      correctQuery();
      continue;
    }
    break;
  }
  return { query };
}

/**
 * With the default query, a tracker that can create labels and lacks the
 * devintern label: ask before creating it (never silently). A failed lookup
 * or creation only warns; the query still works once a ticket is labeled.
 */
async function offerDevinternLabel(run: PromptRun, query: string): Promise<void> {
  const { trackerType, trackerName } = run;
  if (!isDefaultTaskQuery(trackerType, query) || !supportsLabelCreation(trackerType)) return;
  const ops = run.deps.devinternLabelOps?.(trackerType, labelEnv(run, process.env));
  if (!ops) return;
  try {
    if (await ops.exists()) return;
  } catch (error) {
    run.log(`⚠️  Could not check for the ${DEVINTERN_LABEL} label: ${errorMessage(error)}`);
    return;
  }
  run.log(`   ${trackerName} has no ${DEVINTERN_LABEL} label yet.`);
  if (
    !(await askYesNo(run, `Create the ${DEVINTERN_LABEL} label in ${trackerName}? [Y/n]: `, true))
  ) {
    run.log(`   Not created. Create it in ${trackerName} before labeling tickets.`);
    return;
  }
  try {
    await ops.create();
    run.log(`🏷️  Created the ${DEVINTERN_LABEL} label in ${trackerName}.`);
  } catch (error) {
    run.log(`⚠️  Could not create the ${DEVINTERN_LABEL} label: ${errorMessage(error)}`);
    run.log(`   Create it in ${trackerName} (the token may lack permission to manage labels).`);
  }
}

/**
 * Worker settings. Both sources write the recommended settings explicitly
 * instead of relying on defaults for a workspace without custom settings
 * (flags mode: a new workspace), and keep custom settings as they are, without
 * a question. The wizard's `--customize` asks each setting (CI repair,
 * conflicts, active hours) and offers Sentry instead.
 */
async function settingsStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") {
    run.plan!.writeRecommendedPolicy = run.plan!.configSnapshot === null;
    return true;
  }
  const { workspaceDir } = run;
  run.log("\n4️⃣  Worker settings");
  if (!run.deps.customize) {
    const custom = describeCustomWorkerSettings(
      loadWorkspaceConfig(workspaceConfigPath(workspaceDir)),
    );
    if (custom) {
      run.log(
        `   Kept the current worker settings (${custom}); change them in workspace.toml or with \`${CUSTOMIZE_COMMAND}\`.`,
      );
    } else {
      writeWorkerOperatingPolicy(workspaceDir, { ...RECOMMENDED_WORKER_POLICY, activeWindows: [] });
      run.log(
        `💾 Wrote the recommended worker settings to workspace.toml (${RECOMMENDED_WORKER_SETTINGS_SUMMARY}); change them there or with \`${CUSTOMIZE_COMMAND}\`.`,
      );
    }
    return true;
  }

  run.log("   Choose when new tasks run and how the worker maintains its pull requests.");
  await (run.deps.configureOperatingPolicy ?? configureWorkerOperatingPolicy)({
    workspaceDir,
    prompt: run.prompt,
    log: run.log,
  });

  // Optional production-error source. Tracker tasks remain the worker's
  // primary input; this adds a repo-pinned Sentry project alongside them.
  run.log("\n   Sentry auto-fixes (optional)");
  run.log("   Watch recurring production errors and run fixes through the normal PR pipeline.");
  if (
    await askYesNo(
      run,
      "Watch a Sentry project and create fixes for recurring errors? [y/N]: ",
      false,
    )
  ) {
    await runWizardSentrySetup(run);
  } else {
    run.log("   Sentry auto-fixes skipped; add [[error_monitors]] to workspace.toml later.");
  }
  return true;
}

/**
 * Flags mode writes the validated plan in one atomic save (an existing
 * workspace with other settings needs `--yes`). The wizard has already saved
 * each answer in its own step.
 */
async function saveStep(run: SetupRun): Promise<boolean> {
  if (run.input === "prompt") return true;
  const { args, report, workspaceDir, log } = run;
  const plan = run.plan!;
  run.secrets = secretValues(plan.credentialEnv);
  report.tracker = plan.tracker;
  report.taskQuery = plan.taskQuery;
  for (const note of plan.notes) log(note);

  const unchanged = planChangesNothing(plan, workspaceDir);
  if (plan.configSnapshot !== null && !args.yes && !unchanged) {
    Object.assign(report, {
      code: "workspace_exists",
      error:
        `${workspaceConfigPath(workspaceDir)} already exists with other settings; nothing was ` +
        "changed. Pass --yes to update its tracker, task_query, and repository entries (all " +
        "other settings are kept).",
      nextSteps: [
        {
          id: "update",
          message: "Update the existing workspace with these flags (other settings are kept)",
          command: initRerunCommand(args, rerunContext(run, plan.envFilePath)),
        },
      ],
    });
    return false;
  }

  if (unchanged) {
    report.repo = renderPlannedConfig(plan, plan.configSnapshot).repo;
    log("ℹ️  The workspace already has this setup; nothing to write.");
  } else {
    const applied = applyPlan(plan, workspaceDir);
    if (!applied.ok) {
      Object.assign(report, { error: applied.error, code: applied.code });
      return false;
    }
    run.writes = applied.writes;
    report.filesWritten = applied.filesWritten;
    report.repo = applied.repo;
    for (const file of applied.filesWritten) log(`💾 Wrote ${file}`);
    if (applied.seededProject) log(`   Seeded routing rule: project = ${applied.seededProject}`);
  }
  // Report the token only once the workspace `.env` holds it: a run that
  // refuses to update an existing workspace must not claim a token was saved.
  if (plan.tokenSource) report.tokenSource = plan.tokenSource;
  // Before the readiness checks, so the query check finds the folder.
  run.createdDirs = ensurePlannedTasksDir(plan, report.warnings);
  await writeFlagsTryTasks(run);
  pickReadyAgent(run);
  report.changed = run.writes.length > 0;
  noteRepo(run);
  return true;
}

/** Log the repository entry, and warn when the checkout's branch is not the one PRs target. */
function noteRepo(run: FlagsRun): void {
  const { report, log } = run;
  const repo = report.repo;
  if (!repo) return;
  log(
    repo.added
      ? `✅ Registered ${repo.remote} as "${repo.name}"`
      : `ℹ️  ${repo.remote} is already registered as "${repo.name}"`,
  );
  const { branch, defaultBranch } = repo;
  if (repo.added && branch && defaultBranch && branch !== defaultBranch) {
    report.warnings.push(
      `The checkout is on ${branch}, but tasks start from and pull requests target ` +
        `${defaultBranch} (recorded as default_branch). To base tasks and pull requests on ` +
        `${branch} instead, add "--pr-target-branch ${branch}" to [defaults].worker_task_args ` +
        "in workspace.toml.",
    );
  }
}

/**
 * Readiness: the same checks as `devintern worker doctor`, before the service
 * step, so setup never installs a worker that will refuse to start. The
 * wizard prints them and derives its blockers; flags mode adds the tracker
 * credential probe and puts every check in the report.
 */
async function readinessStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") {
    run.report.checks = await runFlagsChecks(run);
    await flagsSignInStep(run);
    if (run.agentCheck) run.report.checks.push(run.agentCheck);
    if (run.signInCheck) run.report.checks.push(run.signInCheck);
    return true;
  }
  let checks: ReadinessCheck[] | undefined;
  if (run.deps.collectReadiness) {
    run.log("\n📋 Readiness (the same checks as `devintern worker doctor`):");
    try {
      checks = asStartupChecks(await run.deps.collectReadiness(run.workspaceDir));
      const shown = withoutRepeatedHostFailures(checks, run.host);
      for (const line of wizardReadinessLines(shown, run.workspaceDir)) run.log(`   ${line}`);
    } catch (error) {
      run.log(`   ⚠️  Could not run the checks: ${(error as Error).message}`);
      run.log("   Run `devintern worker doctor` to check readiness.");
      checks = undefined;
    }
  }
  run.outcome.queryMatches = queryMatchCount(checks ?? []);
  const signIn = workerSignInCommand(run.workspaceDir, { noRelay: run.deps.noRelay });
  const blockers = readinessBlockers(checks, run.outcome.licenseFailure, {
    signIn,
    envPath: workspaceEnvPath(run.workspaceDir),
  }).map((blocker) => installAgentBlocker(blocker, checks, run));
  const signedOut =
    blockers.some((blocker) => blocker.needsSession) &&
    !(run.user ?? (await currentUser(run, run.workspaceDir)));
  run.outcome.blockers = signedOut ? withSessionSignIn(blockers, signIn) : blockers;
  return true;
}

/** The agent-CLI blocker names the install command the host step found. */
function installAgentBlocker(
  blocker: ReadinessBlocker,
  checks: ReadinessCheck[] | undefined,
  run: PromptRun,
): ReadinessBlocker {
  const install = run.host?.checks.installAgent;
  const harness = checks?.find((check) => check.id === "harness" && check.status === "fail");
  if (!install || !harness || !blocker.text.startsWith(`${harness.label}:`)) return blocker;
  const how = install.url ? `see ${install.url}` : `run ${install.command}`;
  return { ...blocker, text: `${harness.label}: install the agent CLI (${how})` };
}

/** Remember the next step an `action` check carries: report rows do not hold it. */
function keepCheckStep(run: FlagsRun, row: InitCheck, check: ReadinessCheck): void {
  if (check.status !== "action" || !check.nextStep) return;
  (run.checkSteps ??= new Map()).set(row, check.nextStep);
}

/**
 * Add setup's extra GitHub credential row, upgrading a same-named doctor row
 * (for example the optional warning when the sign-in is now required) so the
 * report never has two `github-credential` checks.
 */
function mergeGitHubCredentialCheck(
  readiness: ReadinessCheck[],
  check: ReadinessCheck | null,
): void {
  if (!check) return;
  const existing = readiness.findIndex((row) => row.id === check.id);
  if (existing >= 0) readiness[existing] = check;
  else readiness.push(check);
}

/** Flags mode: credential probe plus every `worker doctor` check, as report rows. */
async function runFlagsChecks(run: FlagsRun): Promise<InitCheck[]> {
  const { deps, workspaceDir } = run;
  const plan = run.plan!;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const auth = await flagsCredentialCheck(plan, deps.probe ?? defaultProbe, timeoutMs);
  const authFailed = auth.status === "fail";
  // The credential probe above already ran; do not repeat it inside doctor.
  const doctorDeps: WorkerDoctorDeps = {
    ...(usesStoredAuth(plan) ? {} : { probeCredentials: async () => {} }),
    ...(deps.githubOAuthSupport ? { githubOAuthSupport: deps.githubOAuthSupport } : {}),
    ...deps.doctor,
  };
  // The license step already checked the entitlement; report its verdict.
  const entitlement = run.entitlement;
  if (entitlement) doctorDeps.checkEntitlement = () => entitlement;
  if (authFailed) {
    // The query cannot pass with rejected credentials; skip the API call.
    doctorDeps.dryRunQuery = () => Promise.reject(new Error("skipped"));
  }
  const readiness = asStartupChecks(
    await collectWorkerDoctorChecks(
      { workspacePath: workspaceConfigPath(workspaceDir), noRelay: run.args.noRelay },
      { processEnv: deps.processEnv ?? process.env, probeTimeoutMs: timeoutMs, ...doctorDeps },
    ),
  );

  const githubCredential = missingGitHubCredentialCheck(
    run,
    readiness,
    initRerunCommand(run.args, rerunContext(run, plan.envFilePath), {
      envFile: plan.envFilePath ?? "<path>",
    }),
  );
  mergeGitHubCredentialCheck(readiness, githubCredential);
  run.outcome.queryMatches = queryMatchCount(readiness);
  const checks: InitCheck[] = [auth];
  const label = authFailed ? undefined : await labelCheck(run, timeoutMs);
  if (label) checks.push(label);
  let labelsChecked = false;
  for (const check of readiness) {
    const mapped = toReportCheck(check);
    if (check.id === "query" && authFailed) {
      checks.push({
        ...mapped,
        status: "skipped",
        message: "not run: the tracker rejected the credentials",
        hint: undefined,
      });
      continue;
    }
    // The entitlement row has the same verdict as `worker doctor`: `action`
    // when nobody is signed in yet, `fail` for anything else.
    checks.push(mapped);
    keepCheckStep(run, mapped, check);
    // A dry run that ran (0 matches warns); once, for the workspace query.
    if (
      check.id === "query" &&
      (check.status === "ok" || check.status === "warn") &&
      !labelsChecked
    ) {
      labelsChecked = true;
      // The label row above already covers the devintern label.
      const labels = await queryLabelsCheck(labelPlan(run), {
        labelOps: run.deps.devinternLabelOps ?? defaultDevinternLabelOps,
        timeoutMs,
        skip: label ? [DEVINTERN_LABEL] : [],
      });
      if (labels) checks.push(labels);
    }
  }
  // A CLI token whose probe failed is never written. For the GitHub tracker
  // that token is required, so the run fails with `fix-credentials`; for a
  // non-GitHub tracker it is only the optional PR token, so a warning keeps an
  // otherwise valid tracker setup alive. A distinct name keeps this row apart
  // from the tracker `credentials` row above.
  if (plan.githubTokenProbeFailed) {
    const prefix = plan.githubTokenAuthRejected
      ? "GitHub CLI token rejected"
      : "GitHub CLI token could not be verified";
    const failure = plan.githubTokenFailure;
    const github = failure ? githubCredentialRow(failure, plan.credentialEnv.GITHUB_REPO) : null;
    checks.push({
      name: "github-token",
      label: "GitHub credential probe",
      status: plan.tracker === "github" ? "fail" : "warn",
      message: failure ? `${prefix}: ${github?.message ?? failure}` : prefix,
      hint:
        github?.hint ??
        "Use a GITHUB_TOKEN that can open pull requests, or pass one with --env-file",
    });
  }
  return checks;
}

/**
 * Flags mode: the `devintern` label the default query selects. Checked when
 * the default query is in use or `--create-label` was given, and created
 * only with `--create-label`. A missing or uncreatable label warns: the
 * query still works, it just matches nothing until a ticket is labeled.
 *
 * @returns The report row, or undefined when there is nothing to check
 */
async function labelCheck(run: FlagsRun, timeoutMs: number): Promise<InitCheck | undefined> {
  const plan = run.plan!;
  const { createLabel } = run.args;
  if (!createLabel && !plan.taskQueryDefaulted) return undefined;
  const base = { name: "label", label: `${DEVINTERN_LABEL} label` } as const;
  const name = trackerDisplayName(plan.tracker);
  if (!supportsLabelCreation(plan.tracker)) {
    // Jira and Azure DevOps create a label (tag) the first time it is used.
    return createLabel
      ? {
          ...base,
          status: "skipped",
          message: `${name}: setup cannot create labels here; adding ${DEVINTERN_LABEL} to a ticket creates it`,
        }
      : undefined;
  }
  const ops = (run.deps.devinternLabelOps ?? defaultDevinternLabelOps)(
    plan.tracker,
    labelEnv(run, plan.credentialEnv),
  );
  if (!ops) return undefined;
  try {
    if (await withTimeout(ops.exists(), timeoutMs, `${name} label lookup`)) {
      return { ...base, status: "pass", message: `${name} has the ${DEVINTERN_LABEL} label` };
    }
    if (!createLabel) {
      return {
        ...base,
        status: "warn",
        message: `${name} has no ${DEVINTERN_LABEL} label yet, so the default query matches nothing`,
        hint: `Re-run with --create-label to create it, or create the ${DEVINTERN_LABEL} label in ${name}`,
      };
    }
    await withTimeout(ops.create(), timeoutMs, `${name} label creation`);
    run.report.labelCreated = true;
    run.log(`🏷️  Created the ${DEVINTERN_LABEL} label in ${name}`);
    return { ...base, status: "pass", message: `Created the ${DEVINTERN_LABEL} label in ${name}` };
  } catch (error) {
    return {
      ...base,
      status: "warn",
      message: `${name}: could not ${createLabel ? "create" : "look up"} the ${DEVINTERN_LABEL} label: ${condenseMessage(errorMessage(error))}`,
      hint: `Create the ${DEVINTERN_LABEL} label in ${name} (the token may lack permission to manage labels)`,
    };
  }
}
