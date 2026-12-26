#!/usr/bin/env node

// oxlint-disable-next-line import/no-unassigned-import -- must run before any other module reads process.env.
import "./lib/cli/hide-autoloaded-env";
import { isTrialRun } from "./lib/automation/trial-env";
import { dirname } from "path";
import { fileURLToPath } from "url";
import { checkLicense } from "@devintern/license-check";
import { requireEligibleCheckout } from "./lib/cli/public-checkout";
import { setLicenseScope } from "./lib/config/license-scope";
import { resolveHarness, resolveExecutablePathStrict } from "@devintern/agent-harness";
import type { ResolvedHarness } from "@devintern/agent-harness";
import { isMarkdownFilePath } from "@devintern/task-trackers";
import { captureError, flushErrorTracking } from "@devintern/utils";
import { setSandboxOverride } from "./lib/agent/sandbox";
import { beginShutdown, isShuttingDown, isSignalHandlingClaimed } from "./lib/cli/shutdown-state";
import { initSentryOnce } from "./lib/observability/sentry-init";
import { flushAnalytics, isAnonymousIdNewlyCreated, track } from "./lib/observability/analytics";
import type { AnalyticsPropValue } from "./lib/observability/analytics";
import { resolveAutoReviewIterations } from "./lib/review/auto-review-config";
import { TaskFormatter } from "./lib/task/formatter";
import { ensureTrackerEnvConfigured } from "./lib/init/first-run";
import { TaskTrackerManager } from "./lib/trackers/manager";
import type { TaskTrackerClient } from "./lib/trackers/client";
import { JiraTaskTrackerClient } from "./lib/trackers/jira/jira-task-tracker-client";
import {
  supportsEstimate,
  supportsQuery,
  trackersSupportingEstimate,
  trackersSupportingQuery,
} from "./lib/trackers/capabilities";
import { acquireRunLocks } from "./lib/cli/run-locks";
import { applyManualWorkspaceRun, findWorkspaceRepoForCheckout } from "./lib/workspace/manual-run";
import { moveLegacyCheckoutState } from "./lib/workspace/migrate-checkout";
import { bootstrapCheckoutEnv, exposeProjectEnv } from "./lib/cli/checkout-env";
import { Utils } from "./lib/utils";
import { isAutomatedEnvironment } from "./lib/config/env-detector";
import {
  VERSION,
  checkForCliUpdate,
  enforceLicenseOrExit,
  findEnvFileArg,
  getLoadedEnvPath,
  loadEnvironment,
  loadSupabaseConfig,
  migrateLegacyConfigDir,
  setEnvironmentEntryDir,
} from "./lib/cli/bootstrap";
import { isSubcommandCommand, createProgram } from "./lib/cli/program";
import type { ProgramOptions } from "./lib/cli/program";
import { hasHelpArg } from "./lib/cli/help";
import { mistypedCommandMessage } from "./lib/cli/mistyped-command";
import { validateEnvironment } from "./lib/config/validate-environment";
import { isWorkerTaskProcess, runContext } from "./lib/cli/context";
import { AUTOMATION_ACCESS_EXIT_CODE } from "./lib/worker/usage-limit-protocol";
import { runEstimationBatch, resolveRunTargets, runTaskBatch } from "./lib/cli/run";
import { processSingleTask } from "./lib/task/pipeline";
import { reportProcessingFailure } from "./lib/task/processing-failure";
import { markRunCleanStop, getActiveRunContext } from "./lib/state/run-recorder";
import { runInitCommand } from "./lib/init/cli";
import { runWorkerCli } from "./lib/worker/cli";
import { runDashboardCommand, runDoctorCommand } from "./lib/observability/cli";
import { runWebhookCommand } from "./lib/code-host/cli";
import {
  runAddressReviewCommand,
  runAutoMergeCommand,
  runResolveConflictsCommand,
} from "./lib/review/cli";
import { runLoginCommand, runLogoutCommand, runWhoamiCommand } from "./lib/account/cli";
import { runSandboxCommand } from "./lib/agent/cli";
import { runAutomationsCommand } from "./lib/automation/cli";
import { runReportCommand } from "./lib/report/cli";
import { claimStateWrites } from "./lib/state/state-write-guard";

// Get the directory of this script at runtime (works in both ESM and bundled environments)
const __filename_resolved = fileURLToPath(import.meta.url);
const __dirname_resolved = dirname(__filename_resolved);
setEnvironmentEntryDir(__dirname_resolved);

// Bun loaded the working directory's `.env` files before this ran, and the
// first import above hid them. Only runs that read the project `.env` get them back.
await exposeProjectEnv(process.argv);

const KNOWN_SANDBOX_PROVIDERS = new Set(["none", "auto", "native", "nono", "docker", "container"]);

/** Allowlisted, non-identifying props for the `cli_run` analytics event. */
function buildCliRunProps(tracker: string): Record<string, AnalyticsPropValue | undefined> {
  const sandboxProvider = options.sandbox ?? process.env.AGENT_SANDBOX;
  return {
    cli_version: VERSION,
    os: process.platform,
    arch: process.arch,
    ci: isAutomatedEnvironment(),
    tracker,
    run_mode: options.estimate ? "estimate" : options.query ? "query" : "tasks",
    task_count: options.query ? undefined : taskKeys.length,
    create_pr: options.createPr === true,
    auto_review: options.autoReview === true,
    estimate: options.estimate === true,
    sandbox: KNOWN_SANDBOX_PROVIDERS.has(sandboxProvider ?? "") ? sandboxProvider : undefined,
  };
}

// Sentry error tracking — uses the baked-in DevIntern DSN unless SENTRY_DISABLED=1.
// Shared entry-point init (worker/webhook standalone reuse this too); call sites
// pass the release so standalone entries stay attributed to the CLI version.

// This process is a real command: it may write to the live state database.
claimStateWrites();

// `devintern mcp` speaks JSON-RPC on stdout, so it starts before the legacy
// migration and the update check below, which can print. It never returns.
if (process.argv[2] === "mcp") {
  const { runMcpCommand } = await import("./lib/mcp/cli");
  await runMcpCommand(process.argv.slice(3));
}

// Migrate legacy config directory on startup
migrateLegacyConfigDir();
moveLegacyCheckoutState();

// Check npm for a newer global install before any real work. Local/monorepo
// runs and --help/--version/--no-update are no-ops inside maybeOfferCliUpdate.
await checkForCliUpdate();

// Check if running subcommands before parsing
// This needs to happen early to avoid Commander treating them as task keys
if (process.argv[2] === "init") {
  await runInitCommand();
} else if (process.argv[2] === "worker") {
  // Handle worker command - long-running workspace daemon.
  await runWorkerCli(process.argv.slice(3));
} else if (process.argv[2] === "workspace") {
  if (hasHelpArg(process.argv.slice(3))) {
    console.log("Usage: devintern worker <command>");
    console.log("");
    console.log("Workspace setup and management live under `devintern worker`.");
    console.log("Run `devintern worker --help` for available commands.");
    process.exit(0);
  }
  console.error("❌ Unknown command: workspace");
  console.error("   Workspace setup and management live under `devintern worker`.");
  console.error("   Run `devintern worker --help` for available commands.");
  process.exit(1);
} else if (process.argv[2] === "dashboard") {
  await runDashboardCommand(process.argv.slice(3));
} else if (process.argv[2] === "webhook") {
  await runWebhookCommand(process.argv.slice(3));
} else if (process.argv[2] === "address-review") {
  await runAddressReviewCommand(process.argv.slice(3));
} else if (process.argv[2] === "resolve-conflicts") {
  await runResolveConflictsCommand(process.argv.slice(3));
} else if (process.argv[2] === "auto-merge") {
  await runAutoMergeCommand(process.argv.slice(3));
} else if (process.argv[2] === "login") {
  await runLoginCommand(process.argv);
} else if (process.argv[2] === "logout") {
  await runLogoutCommand();
} else if (process.argv[2] === "sandbox") {
  await runSandboxCommand();
} else if (process.argv[2] === "automations") {
  await runAutomationsCommand(process.argv.slice(3));
} else if (process.argv[2] === "doctor") {
  await runDoctorCommand();
} else if (process.argv[2] === "report") {
  await runReportCommand(process.argv.slice(3));
} else if (process.argv[2] === "whoami") {
  await runWhoamiCommand();
} else {
  // Load environment variables early (before CLI parsing). Peek `--env-file`
  // from argv so an explicit file is the only `.env` source: loading the
  // implicit project `.env` first would leave its values in place for every
  // key the explicit file omits (for example, a project-controlled
  // JIRA_BASE_URL paired with the user's real token).
  // A checkout of a registered workspace repo takes its env, state, and
  // prompts from the workspace; its own `.devintern-code/.env` is skipped.
  // First run of this release in a legacy checkout: move its settings first.
  runContext.manualWorkspace = await bootstrapCheckoutEnv({
    envFile: findEnvFileArg(process.argv),
    migrate: true,
  });
}

/**
 * Resolve the configured agent harness and normalize its executable path.
 *
 * @param providedPath - Optional CLI path override from flags
 */
function resolveAgentHarness(providedPath?: string): ResolvedHarness {
  const harness = resolveHarness({ cliPath: providedPath });
  harness.path = resolveExecutablePathStrict(harness.path, harness.harness.displayName);
  return harness;
}

// Configure CLI
const program = createProgram();

// Only parse with Commander if we're not running a subcommand
const isSubcommand = isSubcommandCommand(process.argv[2]);
if (!isSubcommand) {
  program.parse();
}

const options = isSubcommand ? ({} as ProgramOptions) : program.opts<ProgramOptions>();
const taskKeys = isSubcommand ? [] : program.args;

runContext.options = options;
// A trial writes nothing to the tracker, whatever flags it was started with.
if (isTrialRun()) options.skipComments = true;

if (options.sandbox) {
  setSandboxOverride(options.sandbox);
}

// Map deprecated options to their canonical equivalents
if (options.jql && !options.query) {
  process.stderr.write("⚠️  --jql is deprecated, use --query instead\n");
  options.query = options.jql;
}
if (options.skipJiraComments && !options.skipComments) {
  process.stderr.write("⚠️  --skip-jira-comments is deprecated, use --skip-comments instead\n");
  options.skipComments = true;
}

// Reload environment variables if custom env file was specified
if (options.envFile) {
  loadEnvironment(options.envFile);
} else if (options.verbose) {
  const envPath = getLoadedEnvPath();
  if (envPath) {
    console.log(`📁 Loaded environment from: ${envPath}`);
  } else {
    console.log("⚠️  No .env file found in standard locations");
    console.log("   Searched upward from current directory, then home and package directories.");
  }
}

// `devintern connect sentry` (a forgotten `worker`) would otherwise pull the
// repository and look both words up in the tracker. Checked after the env is
// loaded (the tracker decides what a key looks like) and before anything else.
if (!isSubcommand && !options.query) {
  const hint = mistypedCommandMessage(taskKeys, process.env.TASK_TRACKER || "jira");
  if (hint) {
    for (const line of hint) console.error(line);
    process.exit(1);
  }
}

// Resolve the unified auto-review iteration cap up front so an invalid
// --auto-review-iterations value or AUTO_REVIEW_ITERATIONS env var fails fast
// with a clear error instead of starting agent runs the loop would then
// abort. When auto-review is off the cap is unused and the env var is ignored.
runContext.autoReviewIterationCap = (() => {
  if (options.autoReviewIterations === undefined && !options.autoReview) {
    return undefined;
  }
  try {
    return resolveAutoReviewIterations(options.autoReviewIterations);
  } catch (error) {
    console.error(`❌ ${(error as Error).message}`);
    process.exit(1);
  }
})();

// Resolve the final agent harness for the task-processing path only. The
// subcommands above have already finished (or resolve their own harness when
// they need one); resolving here too would turn a successful `auto-merge
// --no-review` or `whoami` into exit 1 on a machine without the agent CLI.
// A missing or invalid agent CLI is a setup problem, not a crash: print the
// resolver's message without a stack trace.
if (!isSubcommand) {
  const resolvedAgent = (() => {
    try {
      return resolveAgentHarness(options.agentPath || options.claudePath);
    } catch (error) {
      console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
      console.error("   Run `devintern doctor` to check your setup.");
      process.exit(1);
    }
  })();
  runContext.resolvedAgent = resolvedAgent;
  if (options.verbose) {
    console.log(`🤖 ${resolvedAgent.harness.displayName} resolved to: ${resolvedAgent.path}`);
  }
}

/** CLI entry: parse args, acquire lock, and process task key(s) or JQL results. */
async function main(): Promise<void> {
  try {
    initSentryOnce(`code@${VERSION}`);

    // Checkout lock plus per-ticket locks shared with the worker.
    runContext.lockManager = acquireRunLocks(taskKeys, runContext.manualWorkspace);

    // Check for flags that require specific tracker support before env validation
    const activeTrackerType = (process.env.TASK_TRACKER || "jira").toLowerCase();
    if (options.query && !supportsQuery(activeTrackerType)) {
      console.error(
        `❌ Error: --query is not supported for the '${activeTrackerType}' task tracker. ` +
          `Trackers with query support: ${trackersSupportingQuery().join(", ")}.`,
      );
      process.exit(1);
    }
    if (options.estimate && !supportsEstimate(activeTrackerType)) {
      console.error(
        `❌ Error: --estimate is not supported for the '${activeTrackerType}' task tracker. ` +
          `Trackers with estimation support: ${trackersSupportingEstimate().join(", ")}.`,
      );
      process.exit(1);
    }

    // Anonymous usage analytics (PostHog). Fire-and-forget; never blocks or
    // fails the run. Opt out via DEVINTERN_TELEMETRY_DISABLED=1 or
    // analytics.enabled: false in ~/.devintern/settings.json.
    if (!isWorkerTaskProcess()) {
      const firstTelemetryRun = isAnonymousIdNewlyCreated();
      void track("cli_run", buildCliRunProps(activeTrackerType));
      if (firstTelemetryRun && !isAutomatedEnvironment()) {
        console.log(
          "ℹ️  devintern collects anonymous usage stats (never task content, code, or credentials)." +
            "\n   Disable with DEVINTERN_TELEMETRY_DISABLED=1 — see https://devintern.com/privacy/",
        );
      }
    }

    // Validate environment — skip when every argument is a local markdown file path
    // (those tasks need no PM credentials). With missing credentials in an
    // interactive terminal, offer the setup wizard inline before failing.
    const needsTrackerEnv = options.query || taskKeys.some((k) => !isMarkdownFilePath(k));
    if (needsTrackerEnv) {
      const firstRun = await ensureTrackerEnvConfigured({
        automated: isAutomatedEnvironment(),
        reloadEnv: async () => {
          // The wizard may have just registered this checkout in the workspace.
          runContext.manualWorkspace ??= await findWorkspaceRepoForCheckout();
          if (runContext.manualWorkspace) {
            applyManualWorkspaceRun(runContext.manualWorkspace, {
              runtimeOnly: Boolean(options.envFile),
            });
          }
          loadEnvironment(options.envFile, {
            skipProjectEnv: Boolean(runContext.manualWorkspace),
          });
        },
      });
      if (firstRun === "failed") {
        await validateEnvironment();
      }
    }

    // License check — interactive use is free under FSL; only unattended
    // execution (systemd, cron, CI) requires an automation license.
    if (isAutomatedEnvironment()) {
      const supabaseConfig = loadSupabaseConfig();
      const licenseResult = await checkLicense({
        productKey: "devintern/code",
        supabaseConfig,
        requireAutomation: true,
        allowTrial: process.env.DEVINTERN_WORKER_TRIAL === "1",
        allowPublicRepos: true,
      });
      if (licenseResult.trialAvailable) {
        licenseResult.valid = false;
        licenseResult.message = "Start `devintern worker` once to activate the free Worker Pilot.";
      }
      await requireEligibleCheckout(licenseResult);
      await enforceLicenseOrExit(licenseResult, AUTOMATION_ACCESS_EXIT_CODE);
      setLicenseScope(licenseResult.scope);
    }

    // Pull latest changes from remote (unless git is disabled)
    if (options.git) {
      const prTargetBranchSource = program.getOptionValueSource("prTargetBranch");
      options.prTargetBranchExplicit = prTargetBranchSource !== "default";
      options.requestedPrTargetBranch = options.prTargetBranchExplicit
        ? options.prTargetBranch
        : undefined;
      if (prTargetBranchSource === "default") {
        options.prTargetBranch = await Utils.getMainBranchName();
        console.log(`   Default branch detected as '${options.prTargetBranch}'`);
      } else {
        const requestedBranch = options.prTargetBranch;
        options.prTargetBranch = await Utils.resolveDefaultBranch(requestedBranch);
        if (options.prTargetBranch !== requestedBranch) {
          console.log(
            `⚠️  Target branch '${requestedBranch}' not found on remote, falling back to '${options.prTargetBranch}'`,
          );
        }
      }

      console.log("\n📥 Pulling latest changes from remote...");
      const pullResult = await Utils.pullLatestChanges(options.prTargetBranch, {
        verbose: options.verbose,
        startFromRemote: isWorkerTaskProcess(),
      });

      if (pullResult.success) {
        console.log(`✅ ${pullResult.message}`);
      } else {
        // Don't fail the entire workflow if pull fails - just warn the user
        console.log(`⚠️  ${pullResult.message}`);
        console.log("   Continuing without pulling latest changes...");
        console.log("   You may want to pull manually before processing tasks.\n");
      }
    }

    const tasksToProcess = await resolveRunTargets(taskKeys, activeTrackerType);
    if (!tasksToProcess) return;

    // Estimation mode: separate code path
    if (options.estimate) {
      await runEstimationBatch({ activeTrackerType, tasksToProcess });
      return;
    }

    // Process tasks sequentially
    await runTaskBatch({
      activeTrackerType,
      tasksToProcess,
      runTask: processSingleTask,
    });
  } catch (error) {
    const err = error as Error;
    console.error(`❌ Error: ${err.message}`);
    if (options.verbose && err.stack) {
      console.error(err.stack);
    }
    // Setup/query failures that reach here were not captured by the per-task
    // handlers (lock, tracker query, license, ...).
    captureError(error, { stage: "main" });
    // Release lock before exiting on error
    if (runContext.lockManager) {
      runContext.lockManager.release();
    }
    await flushAnalytics();
    await flushErrorTracking();
    process.exit(1);
  }
}

// Handle uncaught errors
process.on("unhandledRejection", (error: Error) => {
  console.error("❌ Unhandled error:", error.message);
  if (options.verbose && error.stack) {
    console.error(error.stack);
  }
  captureError(error);
  // Release lock before exiting
  if (runContext.lockManager) {
    runContext.lockManager.release();
  }
  void Promise.all([flushErrorTracking(), flushAnalytics()]).finally(() => process.exit(1));
});

// Handle process termination signals
async function gracefulShutdown(signal: "SIGINT" | "SIGTERM", exitCode: number): Promise<void> {
  // The worker daemon runs its own graceful shutdown and exits 0 when it
  // finishes; exiting here first would skip it (and fail the service unit).
  if (isSignalHandlingClaimed()) return;
  if (isShuttingDown()) return;
  beginShutdown();
  console.log(`\n\n⚠️  Received ${signal}, cleaning up...`);
  // If a task is mid-flight, tell the tracker it was interrupted instead of
  // leaving it silently in "In Progress" with no PR and no feedback.
  const context = runContext.activeTaskContext;
  if (context) {
    // Pin the run being interrupted now: shutdown feedback below may outlive
    // this run (and, in batch mode, a later one), so marking "whatever is
    // active afterwards" could mislabel the wrong run.
    const interruptedRunId = getActiveRunContext()?.id;
    // Bound the feedback attempt so tracker I/O can never stall shutdown.
    const shutdownTimer = setTimeout(() => process.exit(exitCode), 15_000);
    try {
      const handled = await reportProcessingFailure(
        context.taskKey,
        `Processing was interrupted (${signal}) before a pull request could be created`,
      );
      // Durably record that this run's interruption feedback was handled, on
      // the run row itself. Orphan recovery trusts this positive marker, so a
      // tracker hiccup here (handled = false) leaves the run unmarked and the
      // next start reports the failure instead of stranding the ticket.
      if (handled && interruptedRunId !== undefined) {
        markRunCleanStop(interruptedRunId);
      }
    } catch {
      /* best-effort: never block shutdown on tracker I/O */
    }
    clearTimeout(shutdownTimer);
  }
  if (runContext.lockManager) {
    runContext.lockManager.release();
  }
  // Bounded; pending crash/handled-error and queued analytics events get a
  // chance to send before the process is torn down.
  await flushAnalytics();
  await flushErrorTracking();
  process.exit(exitCode);
}

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT", 130); // Standard exit code for SIGINT
});

process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM", 143); // Standard exit code for SIGTERM
});

// Handle uncaught exceptions
process.on("uncaughtException", (error: Error) => {
  console.error("❌ Uncaught exception:", error.message);
  if (error.stack) {
    console.error(error.stack);
  }
  captureError(error);
  // Release lock before exiting
  if (runContext.lockManager) {
    runContext.lockManager.release();
  }
  void Promise.all([flushErrorTracking(), flushAnalytics()]).finally(() => process.exit(1));
});

// Run the main function (only if not running a subcommand)
if (require.main === module && !isSubcommand) {
  main();
}

export {
  main,
  JiraTaskTrackerClient,
  JiraTaskTrackerClient as JiraClient,
  TaskFormatter,
  TaskTrackerManager,
};
export type { TaskTrackerClient };
